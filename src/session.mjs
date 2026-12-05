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
//
// 写不进去怎么办：refresh 值是一次性的，轮转成功后旧值在服务端立刻作废。写回失败意味着
// 账号里还留着那枚旧值，下一次读数把它重新交上去就会被判 AUTH_SESSION_REVOKED、吊销会话。
// 所以进程内留一份轮转记忆（见下方 rotations），读到旧值时换成新凭据再决定要不要续期。

import { REFRESH_LEAD_MS, SessionAuthError, jwtExpiry, refreshSession } from "./refresh.mjs";

const REFRESH_KEYS = ["refreshValue", "refresh", "refreshToken", "sessionRefresh"];

// 轮转记忆：refresh 值是一次性的，服务端换过一次就作废。
//
// 写回账号失败时（宿主 CAS 冲突、凭据库一时不可用、调用方根本没给 client），账号里留着的
// 还是那枚已经花掉的旧值。refresh.mjs 的重放缓存只在 30 秒内兜底；过了窗口再拿旧值去换，
// 服务端只会判 AUTH_SESSION_REVOKED，顺手把整条会话吊销 —— 明明轮转是成功的，用户却被踢下线。
//
// 所以在进程内记住「旧值 → 轮转结果」。下一次 ensureSession 从账号里读到旧值时，先用最新的
// 凭据把它替掉，绝不把已经花掉的值递回服务端。容量 32 条，先进先出淘汰：
// 一个进程里同时活跃的账号远少于这个数，被淘汰说明那枚旧值早就不该再用，退回原来的行为即可。
export const ROTATION_MEMORY_LIMIT = 32;
const rotations = new Map();

/** 只给测试用：清空轮转记忆，免得用例之间互相影响（与 resetRefreshState 同理）。 */
export function resetRotationMemory() {
  rotations.clear();
}

function rememberRotation(previous, next, persisted) {
  // 服务端没换值（响应里没有 Set-Cookie）不算轮转：旧值仍然有效，没必要记。
  if (!previous || !next.refresh || next.refresh === previous) return;
  for (const entry of rotations.values()) {
    // 链条补写回：A→B 之后又从 B 轮转出 C，A 的旧条目也得指到 C，
    // 否则读到 A 的人会拿到已经作废的 B。
    if (entry.refresh === previous) Object.assign(entry, next, { persisted });
  }
  rotations.delete(previous);
  rotations.set(previous, { ...next, persisted });
  while (rotations.size > ROTATION_MEMORY_LIMIT) {
    rotations.delete(rotations.keys().next().value);
  }
}

function recallRotation(refresh) {
  if (!refresh) return undefined;
  return rotations.get(refresh);
}

/**
 * 用轮转结果替换账号里读到的旧凭据。
 *
 * refresh 无条件换成轮转后的那枚（旧的已经作废）；access/expires 只在轮转结果不比账号里
 * 那份旧时才覆盖 —— 账号里可能已经被别的路径写进了更新的令牌，不能倒回旧的一枚。
 */
function mergeRemembered(current, entry) {
  const fresher =
    entry.expires !== undefined && (current.expires === undefined || entry.expires >= current.expires);
  const sessionExpires = entry.sessionExpires ?? current.sessionExpires;
  return {
    access: current.access && !fresher ? current.access : entry.access,
    refresh: entry.refresh,
    expires: fresher ? entry.expires : current.expires,
    ...(sessionExpires !== undefined ? { sessionExpires } : {}),
  };
}

/** 把落库里的时间字段统一成毫秒；空、非数、非正一律当「没写」。 */
function millis(value) {
  const n = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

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
 *
 * 返回 { access, refresh, expires, sessionExpires? }：expires 是 access 到期，顶层 expires 不是它。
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
  // 两种到期分开放，别互相冒充：
  //   expires —— access token 的到期（15 分钟）。优先读令牌自身的 exp；令牌不是 JWT 时退回落库的
  //     sessionExpires，那个键（含 metadata 里的）一直存的就是 access 到期。
  //   sessionExpires —— 整条登录会话的到期（30 天），只认顶层 expires，见下方 withSession。
  // 顶层 expires 曾经被当 access 到期读，结果是拿 30 天的会话寿命去判断 15 分钟的令牌：
  // 临近过期永远不成立，续期永远不触发，最后 401。
  const storedAccess = millis(auth?.sessionExpires) ?? millis(metadata?.sessionExpires);
  const expires = jwtExpiry(access) ?? storedAccess;
  const sessionExpires = millis(auth?.expires);
  return {
    access,
    refresh,
    expires,
    ...(sessionExpires !== undefined ? { sessionExpires } : {}),
  };
}

/**
 * 把续期结果合并回完整 secret。只动会话相关的键，key/metadata 其余字段原样保留。
 *
 * 令牌与会话相关的字段两处都写：宿主可能把增量凭据 merge 到顶层（accounts.mjs:100），
 * 那时若 metadata 里还留着上一轮的旧值，下次读就会拿到一枚已经作废的 refresh 值。
 * 但两种到期写在不同层：access 到期 → metadata.sessionExpires，会话到期 → 顶层 expires。
 */
export function withSession(auth, next) {
  const base = auth && typeof auth === "object" ? { ...auth } : {};
  const patch = { sessionToken: next.access, ...(next.expires ? { sessionExpires: next.expires } : {}) };
  if (next.refresh) patch.refreshValue = next.refresh;
  // 展示用的到期时刻必须叫 expiresAt。宿主 account_store/plugin_public.rs 的 EXPIRY_KEYS
  // 只认 accessTokenExpiresAt / expiresAt / tokenExpiresAt / expiresAtMs / tokenExpireAt /
  // expires_at / expiration —— 不认 expires。写 expires 只会存进 pluginSecret，公开视图里
  // 一个到期字段都派生不出来，账号页「有效期」就一直是「—」。这里两个都写：
  //   expiresAt —— 给宿主派生公开到期字段（账号页显示）；
  //   expires  —— accounts.mjs:73 的保活逻辑读的是它。
  // 值都是**登录会话到期**，不是 access 到期：凭据（refresh 值）的寿命是 30 天的登录会话，
  // access token 只是它派生出来的 15 分钟票据，那个留 metadata.sessionExpires。
  // 服务端没报会话到期时**不写**，绝不拿 access 到期顶替 —— 账号页会显示「15 分钟后过期」，
  // 而插件其实会自动续期、根本不需要重新登录。留空比撒谎好。

  const hasMetadata = !!base.metadata && typeof base.metadata === "object";
  if (hasMetadata) base.metadata = { ...base.metadata, ...patch };

  // 其余顶层字段只在本来就有同名字段时同步，不给纯 metadata 形状凭空加键。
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
  // 这两个是例外：兜底形状（纯 metadata）本来没有它们，也要照样写出来，
  // 否则会话到期永远没地方落（expiresAt 不写 → 账号页有效期永远是「—」）。
  if (next.sessionExpires !== undefined) {
    base.expiresAt = next.sessionExpires;
    base.expires = next.sessionExpires;
  }

  if (!hasMetadata && !Object.hasOwn(base, "access")) {
    base.sessionToken = next.access;
    if (next.expires) base.sessionExpires = next.expires;
    if (next.refresh) base.refreshValue = next.refresh;
    if (next.sessionExpires !== undefined) {
      base.expiresAt = next.sessionExpires;
      base.expires = next.sessionExpires;
    }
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
 * 返回 { access, refresh, expires, sessionExpires?, secret, rotated, revoked, error, persisted }；
 * expires 是 access 到期，sessionExpires 是登录会话到期（不知道就不带这个键）。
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
  // 读到的是已经被花掉的旧值：换成轮转后的最新凭据，否则超窗后这一换就会吊销会话。
  const remembered = recallRotation(current.refresh);
  const session = remembered ? mergeRemembered(current, remembered) : current;
  const nowMs = typeof now === "function" ? now() : now;
  // expires 跟着轮转结果走：记忆里那枚令牌要是也快过期了，就得用新 refresh 值再换一次。
  const nearExpiry =
    !session.access ||
    session.expires === undefined ||
    session.expires - nowMs <= REFRESH_LEAD_MS;
  const secretForSession = remembered ? withSession(auth, session) : auth;

  if (!force && !nearExpiry) {
    // 记忆命中时账号里还是那枚旧值：趁手上有 client 补一次写回，修好之后就不必再依赖进程内存。
    // 每条记忆只补一次，免得凭据库一直写不进去时每次读数都塞一次失败写。
    let persisted;
    if (remembered && remembered.persisted !== true && remembered.healTried !== true && client?.auth?.set) {
      remembered.healTried = true;
      persisted = await persist(client, providerId, secretForSession);
      if (persisted.saved) remembered.persisted = true;
    }
    const persistenceError =
      persisted && !persisted.saved
        ? `续期成功，但新的会话凭据未能确认写回账号（${persisted.reason}）；本次读数用的是进程内记忆里的凭据`
        : undefined;
    return {
      ...session,
      secret: secretForSession,
      rotated: false,
      ...(remembered ? { remembered: true } : {}),
      ...(persisted ? { persisted } : {}),
      ...(persistenceError ? { error: persistenceError } : {}),
    };
  }

  if (!session.refresh) {
    return {
      ...session,
      secret: secretForSession,
      rotated: false,
      error: session.access
        ? "会话令牌没有配套的 new_api_refresh 值，无法自动续期"
        : "没有可用的会话令牌，也没有 new_api_refresh 值",
    };
  }

  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      const result = await refreshSession(session.refresh, { ...refreshOptions, signal, now });
      // 会话到期在轮转前后不变（sid 不变，只换 secret），响应没带就用账号里已有的那枚。
      const sessionExpires = result.sessionExpires ?? session.sessionExpires;
      const next = {
        access: result.access,
        refresh: result.refresh ?? session.refresh,
        expires: result.expires,
        ...(sessionExpires !== undefined ? { sessionExpires } : {}),
      };
      const secret = withSession(auth, next);
      const saved = await persist(client, providerId, secret);
      // 不管写回成没成功都要记：这枚旧值在服务端已经作废，下一次读到它必须换掉。
      rememberRotation(session.refresh, next, saved.saved === true);
      const persistenceError = saved.saved
        ? undefined
        : `续期成功，但新的会话凭据未能确认写回账号（${saved.reason}）；下一次请求可能仍读取旧凭据`;
      return {
        ...next,
        secret,
        rotated: result.rotated === true,
        persisted: saved,
        ...(remembered ? { remembered: true } : {}),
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
      const usable = !!session.access && session.expires !== undefined && session.expires > nowMs;
      return {
        ...session,
        secret: secretForSession,
        rotated: false,
        revoked: e?.revoked === true,
        error: e?.message ?? String(e),
        usable,
      };
    }
  }
}
