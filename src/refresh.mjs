// 控制台会话续期：用一个 new_api_refresh 值换一枚新的 access token。
//
// 协议来自 new-api 服务端（crowllm/src-ref/auth_session.go、auth_token.go）与 2026-12-03
// 07:00 的 HAR 实测，两者一致：
//   POST /api/user/auth/refresh
//   Cookie: new_api_refresh=<sid>.<secret>（Path=/api/user/auth，HttpOnly）
//   X-Auth-Session: <sid>       —— 服务端 RefreshLoginSession(raw, expectedSID, …) 用它挡错配
//   200 { success:true, data:{ access_token, access_expires_at, session:{ sid, … }, user:{…} } }
//   同时 Set-Cookie: new_api_refresh=<sid>.<下一个 secret>
//
// 轮转是一次性的：服务端 RotateUserSessionRefresh 换掉哈希，旧值再用会被判为重放并吊销整条会话
// （auth_session.go:266 之后 ErrUserSessionRefreshReuse → ErrLoginSessionRevoked）。所以这里做两件事：
//   1. 同一个 refresh 值并发只花一次（single-flight）；
//   2. 刚换到的结果在重放窗口内复用，不拿已经花掉的旧值再请求一次。
//
// 本模块顶层零副作用：不发请求、不起定时器。

import { CROWLLM_BASE } from "./http.mjs";

export const REFRESH_URL = `${CROWLLM_BASE}/api/user/auth/refresh`;
export const REFRESH_COOKIE = "new_api_refresh";

// 服务端 RefreshReplayWindow = 30s（auth_session.go:23）：这之内的重复提交会被当成同一次刷新放行，
// 超过就会被判重放。我们按同一个窗口缓存结果。
export const REPLAY_WINDOW_MS = 30_000;

// 服务端 AccessTokenTTL = 15m（auth_token.go:20）。提前 5 分钟续期，留出一次失败重试的余量。
export const REFRESH_LEAD_MS = 5 * 60_000;

// 这些码说明「这次没换成，但不是凭据的错」，可以重试一次。
const RETRYABLE_CODES = new Set(["AUTH_REFRESH_RACE", "AUTH_SESSION_MISMATCH"]);

export class SessionAuthError extends Error {
  constructor(message, { code, status, revoked = false, retryable = false } = {}) {
    super(message);
    this.name = "SessionAuthError";
    if (code) this.code = code;
    if (status) this.status = status;
    this.revoked = revoked;
    this.retryable = retryable;
  }
}

// 允许用户直接贴三样东西里的任意一样：裸值、`new_api_refresh=…` 单条、整条 Cookie 头
// （浏览器 DevTools 复制出来的那种，常带 cf_clearance）。
export function parseSessionValue(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;

  const pairs = [];
  for (const chunk of text.split(";")) {
    const part = chunk.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value) continue;
    pairs.push([name, value]);
  }

  let token;
  const others = [];
  for (const [name, value] of pairs) {
    if (name === REFRESH_COOKIE && token === undefined) token = value;
    else others.push([name, value]);
  }
  // 没有 `名字=` 形状的一段，就当成裸值本身。
  if (token === undefined && pairs.length === 0 && !text.includes("=")) token = text;
  // 服务端 splitRefreshToken 收的是 <sid>.<secret>：没有点号的东西一定不是它，别拿去浪费一次吊销。
  if (!token || !token.includes(".")) return null;

  // 服务端 splitRefreshToken 要求 <sid>.<secret> 且 sid 是 uuid（auth_session.go:436-443）。
  const dot = token.indexOf(".");
  const sid = dot > 0 ? token.slice(0, dot) : "";
  const usable = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid);

  return {
    token,
    sid: usable ? sid : "",
    // 原样带上用户给的其余 cookie（cf_clearance 之类）；不带也不影响服务端鉴权。
    cookies: [[REFRESH_COOKIE, token], ...others].map(([name, value]) => `${name}=${value}`).join("; "),
  };
}

// 只读 JWT 载荷里的 exp，用来判断「临近过期」；不验签，也不信任其它字段。
export function jwtExpiry(token) {
  if (typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = Number(payload?.exp);
    if (!Number.isFinite(exp) || exp <= 0) return undefined;
    return exp < 1e12 ? Math.round(exp * 1000) : Math.round(exp);
  } catch {
    return undefined;
  }
}

// 老运行时（或中间层）会把多条 Set-Cookie 压成一行，按「, 名字=」切，避免切坏 Expires 里的逗号。
function setCookies(res) {
  const getSetCookie = res?.headers?.getSetCookie;
  if (typeof getSetCookie === "function") {
    const list = getSetCookie.call(res.headers);
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const raw = res?.headers?.get?.("set-cookie");
  if (!raw) return [];
  return String(raw).split(/,(?=\s*[A-Za-z0-9_-]+=)/);
}

function rotatedRefresh(res) {
  for (const line of setCookies(res)) {
    const text = String(line).trim();
    const prefix = `${REFRESH_COOKIE}=`;
    if (!text.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const rest = text.slice(prefix.length);
    const end = rest.indexOf(";");
    const value = (end >= 0 ? rest.slice(0, end) : rest).trim();
    if (value) return value;
  }
  return undefined;
}

function toMillis(value) {
  const n = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

// 与用户实际使用的浏览器一致（Zen 1.25b 报的是 Firefox 161 UA）。上游会话行把
// user_agent 记在 refresh 时的指纹里，换一个 UA 会与登录态不一致。
const DEFAULT_UA =
  process.env.CROWLLM_REFRESH_UA ||
  "Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0";

/**
 * 用一份 refresh 值换 access token。
 *
 * 并发保护的范围：模块进程内，按 refresh 值本体为键。同一个值进来的并发调用共用一个请求、
 * 共享同一份结果；成功了的结果在 REPLAY_WINDOW_MS 内复用，不会把已花掉的值再送一次。
 * 跨进程（宿主为同一账号起了两个脚本宿主）靠服务端自己的重放窗口 + 轮转哈希兜底：
 * 后到的那个会拿到 AUTH_REFRESH_RACE（30s 内）或 AUTH_SESSION_REVOKED（过了窗口），
 * 前者可重试，后者必须重新登录 —— 两种都由本模块如实分类，不静默吞掉。
 */
export async function refreshSession(value, options = {}) {
  const parsed = typeof value === "string" ? parseSessionValue(value) : value;
  if (!parsed?.token) {
    throw new SessionAuthError("缺少可用的 new_api_refresh 值", { code: "REFRESH_MISSING" });
  }

  const key = parsed.token;
  const now = typeof options.now === "function" ? options.now() : (options.now ?? Date.now());

  const replayed = replay.get(key);
  if (replayed && now - replayed.at < REPLAY_WINDOW_MS) {
    return { ...replayed.result, replayed: true };
  }
  if (replayed) replay.delete(key);

  const running = flights.get(key);
  if (running) return running;

  const work = (async () => {
    const result = await performRefresh(parsed, options);
    replay.set(key, { at: typeof options.now === "function" ? options.now() : Date.now(), result });
    if (replay.size > 32) replay.delete(replay.keys().next().value);
    return result;
  })();

  flights.set(key, work);
  try {
    return await work;
  } finally {
    flights.delete(key);
  }
}

const flights = new Map();
const replay = new Map();

// 测试用：清掉进程内的单飞与重放缓存。
export function resetRefreshState() {
  flights.clear();
  replay.clear();
}

async function performRefresh(parsed, options) {
  const {
    signal,
    timeoutMs = 15000,
    fetchImpl = globalThis.fetch,
    userAgent = DEFAULT_UA,
    headers: extraHeaders,
  } = options;

  const headers = {
    accept: "application/json, text/plain, */*",
    "accept-language": "en",
    "cache-control": "no-store",
    pragma: "no-cache",
    cookie: parsed.cookies,
    origin: CROWLLM_BASE,
    referer: `${CROWLLM_BASE}/membership`,
    "user-agent": userAgent,
    ...extraHeaders,
  };
  if (parsed.sid) headers["x-auth-session"] = parsed.sid;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`续期请求超时（${timeoutMs}ms）`)), timeoutMs);
  const relay = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw signal.reason ?? new Error("请求已取消");
    }
    signal.addEventListener("abort", relay, { once: true });
  }

  let res;
  let text;
  try {
    res = await fetchImpl(REFRESH_URL, { method: "POST", headers, signal: ctrl.signal });
    text = await res.text();
  } catch (e) {
    if (signal?.aborted) throw signal.reason ?? e;
    throw new SessionAuthError(`续期请求失败：${e?.message ?? e}`, { code: "REFRESH_NETWORK", retryable: true });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", relay);
  }

  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }

  if (!res.ok || body?.success === false) {
    const code =
      (typeof body?.code === "string" && body.code) ||
      (res.status === 401 ? "AUTH_UNAUTHORIZED" : `HTTP_${res.status}`);
    const detail = body?.message || body?.error?.message || text.slice(0, 200) || res.statusText;
    // AUTH_SESSION_REVOKED = 会话被吊销/重放/安全策略变更（auth_session.go:476）。
    const revoked = code === "AUTH_SESSION_REVOKED";
    const retryable = RETRYABLE_CODES.has(code) || res.status >= 500 || res.status === 429;
    throw new SessionAuthError(`会话续期被拒（${code}）：${detail}`, {
      code,
      status: res.status,
      revoked,
      retryable,
    });
  }

  const data = body?.data ?? {};
  const access = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!access) {
    throw new SessionAuthError(`续期响应里没有 access_token（HTTP ${res.status}）`, {
      code: "REFRESH_BAD_RESPONSE",
    });
  }

  const refresh = rotatedRefresh(res);
  const expires = toMillis(data.access_expires_at) ?? jwtExpiry(access);
  const sid = typeof data.session?.sid === "string" ? data.session.sid : parsed.sid;

  return {
    access,
    // 没有 Set-Cookie 轮转时保留原值：服务端在个别兼容路径上不发新 cookie。
    refresh: refresh ?? parsed.token,
    rotated: refresh !== undefined && refresh !== parsed.token,
    sid,
    expires,
    user: data.user && typeof data.user === "object" ? data.user : undefined,
  };
}
