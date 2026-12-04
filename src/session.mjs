// 会话凭据的读写与续期决策。
//
// 存哪儿：宿主把「API Key + 会话令牌」登录表单的输入整个塞进 metadata
// （网关 script/host/provider.mjs:126 的兜底分支），所以续期结果也写回 metadata，
// 保持和登录时同一个形状；如果账号是宿主用 authorize 存成顶层字段的，就写顶层。
//
// 谁能写：网关脚本宿主把 client.auth.set 交给插件（loader.mjs:28），
// 它落到 accounts.mjs:68 setAuth → rpc("store.update")，是带 `expect` 指纹的
// 比较并交换（bootstrap.rs:164 plugin_update_secret）。冲突时 updated:false，
// 说明另一个刷新先落了盘，这时重读一年再决定，而不是硬写。

import { REFRESH_LEAD_MS, SessionAuthError, jwtExpiry, refreshSession } from "./refresh.mjs";

const REFRESH_KEYS = ["refreshValue", "refresh", "refreshToken", "sessionRefresh"];

function pick(source, keys) {
  if (!source || typeof source !== "object") return "";
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

/**
 * 从账号 secret 里读出会话凭据。
 *
 * 两种落库形状都要认：
 *   网关兜底形状 { type, key, metadata: { key, sessionToken, refreshValue } }
 *   宿主 authorize/refresh 合并形状 { type, access, refresh, expires, … }
 * 顶层优先：宿主合并写的是顶层，那是最新的一次；纯 metadata 形状没有顶层键，自然落到 metadata。
 */
export function readSession(auth, env = process.env) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : undefined;
  const access =
    pick(auth, ["sessionToken", "session_token", "access"]) ||
    pick(metadata, ["sessionToken", "session_token"]) ||
    (typeof env.CROWLLM_SESSION_TOKEN === "string" ? env.CROWLLM_SESSION_TOKEN : "");
  const refresh =
    pick(auth, REFRESH_KEYS) ||
    pick(metadata, REFRESH_KEYS) ||
    (typeof env.CROWLLM_REFRESH_TOKEN === "string" ? env.CROWLLM_REFRESH_TOKEN : "");
  // 宿主 oauth 形状把到期时间放在顶层 expires（accounts.mjs 的 publicAccount 也读它）。
  const stored = Number(auth?.sessionExpires ?? metadata?.sessionExpires ?? auth?.expires);
  const expires =
    (Number.isFinite(stored) && stored > 0 ? stored : undefined) ?? jwtExpiry(access);
  return { access, refresh, expires };
}

/**
 * 把续期结果合并回完整 secret。只动会话相关的键，key/metadata 其余字段原样保留。
 *
 * 两处都写同一个值：宿主可能把增量凭据 merge 到顶层（accounts.mjs:100），
 * 那时若 metadata 里还留着上一轮的旧值，下次读就会拿到一枚已经作废的 refresh 值。
 */
export function withSession(auth, next) {
  const base = auth && typeof auth === "object" ? { ...auth } : {};
  const patch = { sessionToken: next.access, ...(next.expires ? { sessionExpires: next.expires } : {}) };
  if (next.refresh) patch.refreshValue = next.refresh;

  const hasMetadata = !!base.metadata && typeof base.metadata === "object";
  if (hasMetadata) base.metadata = { ...base.metadata, ...patch };

  // 顶层只在本来就有同名字段时同步，不给纯 metadata 形状凭空加键。
  const sync = (key, value) => {
    if (value !== undefined && Object.hasOwn(base, key)) base[key] = value;
  };
  sync("sessionToken", next.access);
  sync("sessionExpires", next.expires);
  sync("refresh", next.refresh);
  sync("refreshValue", next.refresh);
  // 宿主 refresh() 合并出来的 oauth 形状是 { access, refresh, expires }。这几个键不同步，
  // readSession 的「顶层优先」就会把旧 access 读回来，再拿它去请求、再吃一次 401。
  sync("access", next.access);
  sync("expires", next.expires);

  if (!hasMetadata && !Object.hasOwn(base, "access")) {
    base.sessionToken = next.access;
    if (next.expires) base.sessionExpires = next.expires;
    if (next.refresh) base.refreshValue = next.refresh;
  }
  return base;
}

async function persist(client, providerId, secret) {
  if (!client?.auth?.set) return { saved: false, reason: "宿主未提供 client.auth.set" };
  try {
    const result = await client.auth.set({ path: { id: providerId }, body: secret });
    // client.auth.set 底层是比较并交换；更新冲突可能通过 updated:false 返回，
    // 而不是 reject。不能把这种结果当成凭据已经成功落库。
    if (result?.updated === false || result?.success === false) {
      return { saved: false, reason: "宿主拒绝写入（账号凭据更新冲突或操作失败）" };
    }
    return { saved: true };
  } catch (e) {
    return { saved: false, reason: e?.message ?? String(e) };
  }
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 保证拿到一枚可用的 access token。
 *
 * 什么时候续期：
 *   - 没有 access：必须换；
 *   - access 的 exp 落在 REFRESH_LEAD_MS 之内（或压根读不出 exp）；
 *   - force（调用方刚被 401 打过）。
 * 有 refresh 值但 access 仍宽裕时不换 —— 旧值换一次就作废，能不用就不浪费。
 *
 * 返回 { access, refresh, expires, secret, rotated, revoked, error, persisted }；
 * 绝不抛：调用方要按「还能不能读」自行决定怎么报给宿主。
 */
export async function ensureSession(auth, options = {}) {
  const {
    client,
    providerId,
    signal,
    force = false,
    now = Date.now,
    retryDelayMs = 400,
    refreshOptions = {},
  } = options;

  const current = readSession(auth);
  const nowMs = typeof now === "function" ? now() : now;
  const nearExpiry =
    !current.access ||
    current.expires === undefined ||
    current.expires - nowMs <= REFRESH_LEAD_MS;

  if (!force && !nearExpiry) {
    return { ...current, secret: auth, rotated: false };
  }

  if (!current.refresh) {
    return {
      ...current,
      secret: auth,
      rotated: false,
      error: current.access
        ? "会话令牌没有配套的 new_api_refresh 值，无法自动续期"
        : "没有可用的会话令牌，也没有 new_api_refresh 值",
    };
  }

  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      const result = await refreshSession(current.refresh, { ...refreshOptions, signal, now });
      const next = {
        access: result.access,
        refresh: result.refresh ?? current.refresh,
        expires: result.expires,
      };
      const secret = withSession(auth, next);
      const saved = await persist(client, providerId, secret);
      const persistenceError = saved.saved
        ? undefined
        : `续期成功，但新的会话凭据未能确认写回账号（${saved.reason}）；下一次请求可能仍读取旧凭据`;
      return {
        ...next,
        secret,
        rotated: result.rotated === true,
        persisted: saved,
        ...(persistenceError ? { error: persistenceError } : {}),
      };
    } catch (e) {
      if (signal?.aborted) throw signal.reason ?? e;
      const retryable = e instanceof SessionAuthError && e.retryable;
      if (retryable && attempt < 2) {
        await sleep(retryDelayMs);
        continue;
      }
      // 吊销但手上那枚 access 还没过期：读数是能读的，把吊销当 warning 报，
      // 不把整条链路判死。
      const usable = !!current.access && current.expires !== undefined && current.expires > nowMs;
      return {
        ...current,
        secret: auth,
        rotated: false,
        revoked: e?.revoked === true,
        error: e?.message ?? String(e),
        usable,
      };
    }
  }
}
