// 顶层 expires 归谁：会话到期（30 天的登录会话）写顶层，access 到期（15 分钟的令牌）留
// metadata.sessionExpires。两个数不再互相冒充。
//
// 覆盖：
//   1. refreshSession 把 data.session.expires_at 归一成毫秒放进 sessionExpires
//   2. 响应没有 session.expires_at 时 sessionExpires 是 undefined，不编一个出来
//   3. withSession 在纯 metadata 兜底形状上也写出顶层 expires（会话到期）
//   4. readSession 的 access 到期取令牌自身 exp，顶层 expires 不干扰（专门用例）
//   5. 令牌不是 JWT 时 access 到期退回落库的 sessionExpires，同样不看顶层 expires
//   6. ensureSession 写回：metadata.sessionExpires 是 access 到期，顶层 expires 是会话到期
//   7. 续期响应没带会话到期时，账号里已有的那枚不被抹掉
//   8. index.mjs 的 authorize 返回顶层 expires（会话到期）
//   9. index.mjs 的 refresh 返回顶层 expires（会话到期）
//  10. 顶层 expires 还剩 30 天也救不了过期的 access：续期判断只认 access 到期
//
// 全程 mock fetch，不发真实网络请求，也不含任何真实令牌。

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { ensureSession, readSession, resetRotationMemory, withSession } from "../src/session.mjs";
import { jwtExpiry, refreshSession, resetRefreshState } from "../src/refresh.mjs";

const plugin = (await import("../src/index.mjs")).default;

const realFetch = globalThis.fetch;
const NOW = 1_800_000_000_000;
const SID = "11111111-2222-3333-4444-555555555555";
const OLD_REFRESH = `${SID}.oldsecret0001`;
const NEW_REFRESH = `${SID}.newsecret0002`;

const ACCESS_TTL_MS = 15 * 60_000; // AccessTokenTTL
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // LoginSessionTTL
const SESSION_EXPIRES_AT = Math.floor((NOW + SESSION_TTL_MS) / 1000); // 服务端按秒给

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
// 形状像 JWT 的假令牌：只为读出 exp，签名段无意义。
const token = (label, expMs) =>
  `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", sid: SID, exp: Math.floor(expMs / 1000) })}.sig-${label}`;

const ACCESS = token("access", NOW + ACCESS_TTL_MS);
const STALE = token("stale", NOW - 60_000);

// 每个响应都是工厂：同一条路由被多次请求时必须给出新的 Response（body 只能读一次）。
const refreshOk = (
  access,
  { sessionExpiresAt = SESSION_EXPIRES_AT, expiresAt = NOW + ACCESS_TTL_MS, rotate = NEW_REFRESH } = {},
) => () => {
  const headers = new Headers({ "content-type": "application/json" });
  if (rotate) headers.append("set-cookie", `new_api_refresh=${rotate}; Path=/api/user/auth; HttpOnly`);
  const session = { sid: SID, current: true, login_method: "oauth:github" };
  if (sessionExpiresAt !== undefined && sessionExpiresAt !== null) session.expires_at = sessionExpiresAt;
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        access_token: access,
        token_type: "Bearer",
        access_expires_at: Math.floor(expiresAt / 1000),
        session,
      },
    }),
    { status: 200, headers },
  );
};

let fetchCalls = [];
function serve(response) {
  fetchCalls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    fetchCalls.push({ url, method: init.method ?? "GET" });
    return response();
  };
}

beforeEach(() => {
  resetRefreshState();
  resetRotationMemory();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("refreshSession 把 data.session.expires_at 归一成毫秒，与 access 到期分开返回", async () => {
  serve(refreshOk(ACCESS));

  const result = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(result.sessionExpires, NOW + SESSION_TTL_MS, "会话到期按秒给的，要换成毫秒");
  assert.equal(result.expires, NOW + ACCESS_TTL_MS, "expires 仍然是 access 到期");
  assert.notEqual(result.sessionExpires, result.expires, "两个字段不是同一个数");
  assert.ok(result.sessionExpires > result.expires, "会话 30 天比 access 15 分钟长");
});

test("会话到期已经是毫秒时原样保留，不乘第二次", async () => {
  serve(refreshOk(ACCESS, { sessionExpiresAt: NOW + SESSION_TTL_MS }));

  const result = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(result.sessionExpires, NOW + SESSION_TTL_MS);
});

test("响应没有 session.expires_at（或没有 session 对象）时 sessionExpires 是 undefined", async () => {
  serve(refreshOk(ACCESS, { sessionExpiresAt: null }));
  const withoutField = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(withoutField.sessionExpires, undefined, "别编一个到期出来");
  assert.equal(withoutField.expires, NOW + ACCESS_TTL_MS);

  resetRefreshState();
  serve(() => new Response(JSON.stringify({
    success: true,
    data: { access_token: ACCESS, access_expires_at: Math.floor((NOW + ACCESS_TTL_MS) / 1000) },
  }), { status: 200, headers: new Headers({ "content-type": "application/json" }) }));
  const withoutSession = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(withoutSession.sessionExpires, undefined);
});

test("withSession 在纯 metadata 兜底形状上写出顶层 expires（会话到期），sessionExpires 仍是 access 到期", () => {
  const stored = { type: "api", key: "sk", metadata: { key: "sk", sessionToken: STALE } };
  assert.equal(Object.hasOwn(stored, "expires"), false, "前提：兜底形状本来没有顶层 expires");

  const secret = withSession(stored, {
    access: ACCESS,
    refresh: NEW_REFRESH,
    expires: NOW + ACCESS_TTL_MS,
    sessionExpires: NOW + SESSION_TTL_MS,
  });

  assert.equal(secret.expires, NOW + SESSION_TTL_MS, "兜底形状也要落会话到期");
  assert.equal(secret.metadata.sessionExpires, NOW + ACCESS_TTL_MS, "metadata.sessionExpires 保持 access 到期");
  assert.equal(secret.metadata.sessionToken, ACCESS);
  assert.equal(secret.metadata.refreshValue, NEW_REFRESH);
  assert.equal(secret.key, "sk", "无关字段不能被抹掉");
});

test("readSession 的 access 到期取令牌自身 exp，顶层 expires 只当会话到期", () => {
  const auth = {
    type: "oauth",
    access: ACCESS,
    refresh: OLD_REFRESH,
    expires: NOW + SESSION_TTL_MS,
  };

  const got = readSession(auth);
  assert.equal(got.expires, jwtExpiry(ACCESS), "access 到期必须是令牌自己的 exp");
  assert.equal(got.expires, NOW + ACCESS_TTL_MS);
  assert.equal(got.sessionExpires, NOW + SESSION_TTL_MS);
  assert.notEqual(got.expires, got.sessionExpires, "两个数不许串成一个");

  // 顶层 expires 已经过去，也不该把 access 判成过期
  const expiredSession = readSession({ ...auth, expires: NOW - 1_000 });
  assert.equal(expiredSession.expires, NOW + ACCESS_TTL_MS, "会话到期过期不影响 access 到期");
  assert.equal(expiredSession.sessionExpires, NOW - 1_000, "过期的会话到期如实读出来，改成 undefined 等于抹掉证据");
});

test("令牌不是 JWT 时 access 到期退回落库的 sessionExpires，不拿顶层 expires 顶上", () => {
  const got = readSession({
    type: "api",
    key: "sk",
    sessionToken: "opaque-session-value",
    metadata: { sessionExpires: NOW + ACCESS_TTL_MS },
    expires: NOW + SESSION_TTL_MS,
  });
  assert.equal(got.expires, NOW + ACCESS_TTL_MS, "落库的 sessionExpires 才是 access 到期");
  assert.equal(got.sessionExpires, NOW + SESSION_TTL_MS);

  const nothingStored = readSession({ type: "oauth", access: "opaque-token", expires: NOW + SESSION_TTL_MS });
  assert.equal(nothingStored.expires, undefined, "读不出 access 到期就说读不出，不许拿会话到期充数");
  assert.equal(nothingStored.sessionExpires, NOW + SESSION_TTL_MS);
});

test("ensureSession 写回：metadata.sessionExpires 是 access 到期，顶层 expires 是会话到期", async () => {
  serve(refreshOk(ACCESS));
  const writes = [];
  const client = { auth: { set: async ({ body }) => void writes.push(body) } };

  const auth = { type: "api", key: "sk", metadata: { key: "sk", sessionToken: STALE, refreshValue: OLD_REFRESH } };
  const result = await ensureSession(auth, { client, providerId: "crowllm", now: () => NOW, retryDelayMs: 0 });

  assert.equal(result.access, ACCESS);
  assert.equal(result.expires, NOW + ACCESS_TTL_MS, "返回值里的 expires 仍是 access 到期");
  assert.equal(result.sessionExpires, NOW + SESSION_TTL_MS, "返回值另带会话到期");

  assert.equal(writes.length, 1);
  assert.equal(writes[0].metadata.sessionExpires, NOW + ACCESS_TTL_MS);
  assert.equal(writes[0].expires, NOW + SESSION_TTL_MS);

  const stored = readSession(writes[0]);
  assert.equal(stored.expires, NOW + ACCESS_TTL_MS);
  assert.equal(stored.sessionExpires, NOW + SESSION_TTL_MS);
});

test("续期响应没带会话到期时，账号里已有的那枚不会被抹掉", async () => {
  serve(refreshOk(ACCESS, { sessionExpiresAt: null }));
  const writes = [];
  const client = { auth: { set: async ({ body }) => void writes.push(body) } };

  const auth = {
    type: "api",
    key: "sk",
    expires: NOW + SESSION_TTL_MS,
    metadata: { key: "sk", sessionToken: STALE, refreshValue: OLD_REFRESH },
  };
  await ensureSession(auth, { client, providerId: "crowllm", now: () => NOW, retryDelayMs: 0 });

  assert.equal(writes.length, 1);
  assert.equal(writes[0].expires, NOW + SESSION_TTL_MS, "不知道新的会话到期就保留旧的，不能写成 undefined");
  assert.equal(writes[0].metadata.sessionExpires, NOW + ACCESS_TTL_MS, "access 到期照常更新");
});

test("index.mjs 的 authorize 返回顶层 expires（会话到期），metadata.sessionExpires 是 access 到期", async () => {
  serve(refreshOk(ACCESS));
  const hooks = await plugin({}, {});
  const method = hooks.auth.methods[1];

  const result = await method.authorize({ key: "sk-test", refreshValue: OLD_REFRESH }, {});
  assert.equal(result.type, "success");
  assert.equal(result.expires, NOW + SESSION_TTL_MS, "顶层 expires 给会话到期");
  assert.equal(result.metadata.sessionExpires, NOW + ACCESS_TTL_MS, "metadata 里还是 access 到期");
  assert.equal(result.metadata.sessionToken, ACCESS);
});

test("index.mjs 的 refresh 返回顶层 expires（会话到期）", async () => {
  serve(refreshOk(ACCESS));
  const hooks = await plugin({}, {});
  const increment = await hooks.auth.refresh({
    type: "oauth",
    access: STALE,
    refresh: OLD_REFRESH,
    expires: NOW - 60_000,
  });

  assert.equal(increment.access, ACCESS);
  assert.equal(increment.expires, NOW + SESSION_TTL_MS, "增量凭据的 expires 是会话到期");
  assert.equal(increment.refresh, NEW_REFRESH);
});

test("顶层 expires 还剩 30 天也救不了过期的 access：续期判断只认 access 到期", async () => {
  serve(refreshOk(ACCESS));
  const auth = {
    type: "oauth",
    access: STALE,
    refresh: OLD_REFRESH,
    expires: NOW + SESSION_TTL_MS,
  };

  const result = await ensureSession(auth, { now: () => NOW, retryDelayMs: 0 });
  assert.equal(fetchCalls.length, 1, "access 已过期就该续期，别被 30 天的会话寿命骗过去");
  assert.equal(result.access, ACCESS);
  assert.equal(result.rotated, true);
});

test("服务端没报会话到期时，绝不拿 access 到期冒充有效期（留空比撒谎好）", () => {
  const stored = { type: "api", key: "sk", metadata: { key: "sk" } };

  const secret = withSession(stored, {
    access: ACCESS,
    refresh: NEW_REFRESH,
    expires: NOW + ACCESS_TTL_MS, // 15 分钟
    // sessionExpires 缺失：上游没给 data.session.expires_at
  });

  assert.equal(Object.hasOwn(secret, "expires"), false, "不能把 15 分钟的 access 到期写进有效期");
  assert.equal(secret.metadata.sessionExpires, NOW + ACCESS_TTL_MS, "access 到期仍要留着给续期判断用");
});

test("会话到期已知时，顶层 expires 与会话到期一致，且不等于 access 到期", () => {
  const stored = { type: "api", key: "sk", metadata: { key: "sk" } };
  const secret = withSession(stored, {
    access: ACCESS,
    refresh: NEW_REFRESH,
    expires: NOW + ACCESS_TTL_MS,
    sessionExpires: NOW + SESSION_TTL_MS,
  });
  assert.equal(secret.expires, NOW + SESSION_TTL_MS);
  assert.notEqual(secret.expires, NOW + ACCESS_TTL_MS);
  assert.ok(secret.expires > secret.metadata.sessionExpires, "会话到期必须晚于 access 到期");
});

test("必须写 expiresAt：宿主公开字段只认 EXPIRY_KEYS，不认 expires", () => {
  // 宿主 account_store/plugin_public.rs：
  //   const EXPIRY_KEYS = [accessTokenExpiresAt, expiresAt, tokenExpiresAt,
  //                        expiresAtMs, tokenExpireAt, expires_at, expiration];
  // 写成 expires 只会留在 pluginSecret 里，公开视图派生不出任何到期字段，
  // 账号页「有效期」就一直是「—」。这条用例把键名钉死，防止再改回去。
  const HOST_EXPIRY_KEYS = [
    "accessTokenExpiresAt", "expiresAt", "tokenExpiresAt", "expiresAtMs", "tokenExpireAt", "expires_at", "expiration",
  ];
  const stored = { type: "api", key: "sk", metadata: { key: "sk" } };
  const secret = withSession(stored, {
    access: ACCESS,
    refresh: NEW_REFRESH,
    expires: NOW + ACCESS_TTL_MS,
    sessionExpires: NOW + SESSION_TTL_MS,
  });

  assert.equal(secret.expiresAt, NOW + SESSION_TTL_MS, "会话到期要落在 expiresAt 上");
  assert.ok(HOST_EXPIRY_KEYS.includes("expiresAt"), "expiresAt 必须在宿主白名单里");
  assert.equal(HOST_EXPIRY_KEYS.includes("expires"), false, "expires 不在宿主白名单里，光写它没用");
});

test("服务端没报会话到期时，expiresAt 也不能凭空出现（否则账号页会显示假日期）", () => {
  const stored = { type: "api", key: "sk", metadata: { key: "sk" } };
  const secret = withSession(stored, { access: ACCESS, refresh: NEW_REFRESH, expires: NOW + ACCESS_TTL_MS });
  assert.equal(Object.hasOwn(secret, "expiresAt"), false);
  assert.equal(Object.hasOwn(secret, "expires"), false);
});

test("index.mjs 的 authorize 同时给出 expiresAt 与 expires（新账号立刻有有效期）", async () => {
  serve(refreshOk(ACCESS));
  const hooks = await plugin({}, {});
  const method = hooks.auth.methods[1];
  const result = await method.authorize({ refreshValue: OLD_REFRESH, key: "sk" });
  assert.equal(result.type, "success");
  assert.equal(result.expiresAt, Math.floor((NOW + SESSION_TTL_MS) / 1000) * 1000);
  assert.equal(result.expires, result.expiresAt, "两个键同值，各喂一个消费方");
});
