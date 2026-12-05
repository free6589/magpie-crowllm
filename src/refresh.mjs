// 控制台会话续期：用一个 new_api_refresh 值换一枚新的 access token。
//
// 协议（new-api 服务端 src-ref/auth_session.go 与 2026-12-03 07:00 的 HAR 实测一致）：
//   POST /api/user/auth/refresh，无请求体
//   Cookie: new_api_refresh=<sid>.<secret>；X-Auth-Session: <sid>（对不上即 409 AUTH_SESSION_MISMATCH）
//   200 { success:true, data:{ access_token, access_expires_at,
//                             session:{ sid, expires_at }, user:{…} } }
//   同一响应的 Set-Cookie 给出下一个 refresh 值（sid 不变、secret 换掉），响应体里没有。
//
// 三个时限（src-ref/auth_token.go:20-23）：
//   AccessTokenTTL=15m       access token 寿命，续期提前量 REFRESH_LEAD_MS 由它推；
//   LoginSessionTTL=30d      整条登录会话（refresh 值）的寿命，过期只能重新登录；
//   RefreshReplayWindow=30s  服务端给「旧值」的宽限窗口。
//
// 旧值超窗重放会整族吊销，这是本地单飞与结果复用的来由，不是性能优化：
// 窗口内重放服务端回 409 AUTH_REFRESH_RACE（可重试）；超过窗口就写 deny fence、把会话行置为
// revoked（reason=refresh_reuse，src-ref/user_session.go:531-557），控制器再翻成
// 401 AUTH_SESSION_REVOKED（auth_session.go:276-277、476）。一次重复提交的代价是整条会话。
// 所以这里做两件事：同一个 refresh 值并发只花一次（single-flight）；刚换到的结果在同一个 30s
// 窗口内复用，不再拿已经花掉的旧值请求一次。
//
// 续期请求开始后不再由某一个调用者的 AbortSignal 单独取消：这会让该调用者取消时
// 连带中断同账号的其他等待者，而且服务端可能已经轮转令牌、客户端却收不到新 Cookie。
// 已经开始的轮转必须读完响应并交给 ensureSession 写回；尚未开始时仍尊重预先触发的取消。

import { CROWLLM_BASE } from "./http.mjs";

export const REFRESH_URL = `${CROWLLM_BASE}/api/user/auth/refresh`;
export const REFRESH_COOKIE = "new_api_refresh";
export const REPLAY_WINDOW_MS = 30_000;
export const REFRESH_LEAD_MS = 5 * 60_000;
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
  if (token === undefined && pairs.length === 0 && !text.includes("=")) token = text;
  if (!token || !token.includes(".")) return null;
  const dot = token.indexOf(".");
  const sid = dot > 0 ? token.slice(0, dot) : "";
  const usable = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid);
  return {
    token,
    sid: usable ? sid : "",
    cookies: [[REFRESH_COOKIE, token], ...others].map(([name, value]) => `${name}=${value}`).join("; "),
  };
}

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

const DEFAULT_UA =
  process.env.CROWLLM_REFRESH_UA ||
  "Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0";

export async function refreshSession(value, options = {}) {
  const parsed = typeof value === "string" ? parseSessionValue(value) : value;
  if (!parsed?.token) {
    throw new SessionAuthError("缺少可用的 new_api_refresh 值", { code: "REFRESH_MISSING" });
  }
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error("请求已取消");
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

  // 不把首个调用者的 signal 交给共享请求。否则首个等待者取消会中止所有等待者，
  // 且有机会在服务端已轮转 refresh 后丢失响应。请求开始后需完成并交给上层写回凭据。
  const requestOptions = { ...options, signal: undefined };
  const work = (async () => {
    const result = await performRefresh(parsed, requestOptions);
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

export function resetRefreshState() {
  flights.clear();
  replay.clear();
}

async function performRefresh(parsed, options) {
  const {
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
  let res;
  let text;
  try {
    res = await fetchImpl(REFRESH_URL, { method: "POST", headers, signal: ctrl.signal });
    text = await res.text();
  } catch (e) {
    throw new SessionAuthError(`续期请求失败：${e?.message ?? e}`, {
      code: "REFRESH_NETWORK",
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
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
  // 两种到期分开返回：expires 是 access token 的（15 分钟），sessionExpires 是整条登录会话的
  // （LoginSessionTTL=30d，来自 data.session.expires_at，src-ref/auth_session.go:45）。
  // 后者过期只能重新登录，不能靠续期救回来，所以必须单独带出去。
  const expires = toMillis(data.access_expires_at) ?? jwtExpiry(access);
  const sessionExpires = toMillis(data.session?.expires_at);
  const sid = typeof data.session?.sid === "string" ? data.session.sid : parsed.sid;

  return {
    access,
    refresh: refresh ?? parsed.token,
    rotated: refresh !== undefined && refresh !== parsed.token,
    sid,
    expires,
    sessionExpires,
    user: data.user && typeof data.user === "object" ? data.user : undefined,
  };
}
