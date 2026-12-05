// 会话续期的本地测试：全程 mock fetch，不发真实网络请求，也不含任何真实令牌。
// 运行：npm test（node --test test/）
//
// 覆盖：
//   1. 续期请求形状：POST /api/user/auth/refresh + Cookie: new_api_refresh=… + X-Auth-Session
//   2. 轮转值来自 Set-Cookie（含单行 Set-Cookie 带 Expires 逗号的旧运行时形状）
//   3. 续期结果写回账号（client.auth.set，形状与网关兜底落库一致）
//   4. 并发保护：同一 refresh 值并发只花一次；重放窗口内不重复花已作废的值
//   5. 临近过期自动续期；401 后强制续期并重试一次读数
//   6. AUTH_SESSION_REVOKED 给出明确窗口文案，不静默降级

import test from "node:test";
import assert from "node:assert/strict";

import { readSession, resetRotationMemory, withSession, ensureSession } from "../src/session.mjs";
import {
  parseSessionValue,
  jwtExpiry,
  refreshSession,
  resetRefreshState,
  REPLAY_WINDOW_MS,
  REFRESH_LEAD_MS,
} from "../src/refresh.mjs";

const plugin = (await import("../src/index.mjs")).default;

// 用例里的「现在」= 真实时钟：STALE 是 1 分钟前，FRESH 是 1 小时后，都远离 5 分钟续期线。
const NOW = Date.now();
// 登录会话时长（服务端 LoginSessionTTL=30d）
const SESSION_TTL_MS = 30 * 86400_000;
const SID = "11111111-2222-3333-4444-555555555555";
const OLD_REFRESH = `${SID}.oldsecret0001`;
const NEW_REFRESH = `${SID}.newsecret0002`;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
// 形状像 JWT 的假令牌：只为了能读出 exp，签名段无意义。
const token = (label, expiresAt) =>
  `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", sid: SID, exp: Math.floor(expiresAt / 1000) })}.sig-${label}`;

const FRESH = token("fresh", NOW + 60 * 60_000);
const STALE = token("stale", NOW - 60_000);

let fetchCalls = [];

// 每个响应都是工厂：同一条路由被多次请求时必须给出新的 Response（body 只能读一次）。
const json = (body, { status = 200, setCookie = [] } = {}) => () => {
  const headers = new Headers({ "content-type": "application/json" });
  for (const cookie of setCookie) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(body), { status, headers });
};

const refreshCookie = (value) =>
  `new_api_refresh=${value}; Path=/api/user/auth; Max-Age=2591980; HttpOnly; Secure; SameSite=Strict`;

const refreshOk = (access, { rotate = NEW_REFRESH, expiresAt = NOW + 15 * 60_000 } = {}) =>
  json(
    {
      success: true,
      message: "",
      data: {
        access_token: access,
        token_type: "Bearer",
        access_expires_at: Math.floor(expiresAt / 1000),
        session: {
          sid: SID,
          current: true,
          login_method: "oauth:github",
          // 真实上游带登录会话到期（LoginSessionTTL=30d），HAR 实测字段名 expires_at
          expires_at: Math.floor((NOW + SESSION_TTL_MS) / 1000),
        },
        user: { id: 1, username: "tester", display_name: "Tester", quota: 2500000 },
      },
    },
    { setCookie: rotate ? [refreshCookie(rotate)] : [] },
  );

const refreshError = (code, { status = 401, message = "Unauthorized" } = {}) =>
  json({ success: false, code, message }, { status });

// routes: [urlPart, ...responses]；多条响应按顺序取，最后一条重复使用。
function serve(routes) {
  fetchCalls = [];
  const table = routes.map(([match, ...responses]) => ({ match, queue: responses }));
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    fetchCalls.push({ url, init, method: init.method ?? "GET", headers: init.headers ?? {} });
    const route = table.find((entry) => url.includes(entry.match));
    if (!route) throw new Error(`unexpected url: ${url}`);
    const next = route.queue.length > 1 ? route.queue.shift() : route.queue[0];
    return typeof next === "function" ? next(init) : next;
  };
}

const refreshCalls = () => fetchCalls.filter((call) => call.url.includes("/api/user/auth/refresh"));
const selfCalls = () => fetchCalls.filter((call) => call.url.includes("/api/user/self"));

const userSelf = (quota = 2500000) =>
  json({ success: true, message: "", data: { quota, display_name: "Tester", username: "tester" } });
const plans = json({ success: true, message: "", data: [] });
const subscriptionSelf = json({ success: true, message: "", data: { subscriptions: [] } });
const status = json({ success: true, message: "", data: { quota_per_unit: 500000, quota_display_type: "USD" } });

const sessionAuth = (access, refresh = OLD_REFRESH) => ({
  type: "api",
  key: "sk-test",
  metadata: { key: "sk-test", sessionToken: access, ...(refresh ? { refreshValue: refresh } : {}) },
});

// 记录 client.auth.set 的调用，并让后续 getAuth 读到写过的那份（与宿主行为一致）。
function store(seed) {
  const saved = [];
  let secret = seed;
  return {
    client: {
      auth: {
        get: async () => ({ data: secret }),
        set: async ({ body }) => {
          saved.push(body);
          secret = body;
        },
      },
    },
    saved,
    getAuth: async () => secret,
  };
}

test.beforeEach(() => {
  resetRefreshState();
  resetRotationMemory();
});

test("parseSessionValue 接受裸值、单条 cookie、整条 Cookie 头；sid 只在合法 uuid 时给出", () => {
  assert.equal(parseSessionValue(OLD_REFRESH).token, OLD_REFRESH);
  assert.equal(parseSessionValue(OLD_REFRESH).sid, SID);

  const single = parseSessionValue(`new_api_refresh=${OLD_REFRESH}`);
  assert.equal(single.token, OLD_REFRESH);
  assert.equal(single.cookies, `new_api_refresh=${OLD_REFRESH}`);

  const header = parseSessionValue(`cf_clearance=abc123; new_api_refresh=${OLD_REFRESH}; sidebar_state=false`);
  assert.equal(header.token, OLD_REFRESH);
  assert.match(header.cookies, /cf_clearance=abc123/);
  assert.match(header.cookies, /sidebar_state=false/);

  assert.equal(parseSessionValue("not-a-token"), null, "没有 <sid>.<secret> 形状也没有前缀，不当令牌");
  assert.equal(parseSessionValue(""), null);
  assert.equal(parseSessionValue(undefined), null);

  // sid 不是 uuid：服务端 splitRefreshToken 会拒，这里也不假装认得出 sid
  assert.equal(parseSessionValue("notauuid.secret").sid, "");
});

test("jwtExpiry 只读载荷 exp，不认其它形状", () => {
  assert.equal(jwtExpiry(FRESH), Math.floor((NOW + 60 * 60_000) / 1000) * 1000);
  assert.equal(jwtExpiry("opaque-token"), undefined);
  assert.equal(jwtExpiry("a.b.c"), undefined);
  assert.equal(jwtExpiry(""), undefined);
});

test("续期请求：POST 到 refresh，带 new_api_refresh cookie 与 X-Auth-Session", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);

  const result = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(result.access, FRESH);
  assert.equal(result.refresh, NEW_REFRESH, "新值必须来自 Set-Cookie");
  assert.equal(result.rotated, true);
  assert.equal(result.expires, Math.floor((NOW + 15 * 60_000) / 1000) * 1000);

  const [call] = refreshCalls();
  assert.equal(call.method, "POST");
  assert.match(call.url, /^https:\/\/crowllm\.com\/api\/user\/auth\/refresh$/);
  assert.match(call.headers.cookie, new RegExp(`new_api_refresh=${OLD_REFRESH.replace(/\./g, "\\.")}`));
  assert.equal(call.headers["x-auth-session"], SID, "sid 要放 X-Auth-Session，否则服务端按错配拒");
});

test("Set-Cookie 只有一行且带 Expires 逗号时也能取出轮转值", async () => {
  serve([
    [
      "/api/user/auth/refresh",
      json(
        {
          success: true,
          data: { access_token: FRESH, access_expires_at: Math.floor((NOW + 900_000) / 1000) },
        },
        {
          setCookie: [
            `new_api_refresh=${NEW_REFRESH}; Path=/api/user/auth; Expires=Fri, 01 Jan 2027 22:59:52 GMT; HttpOnly`,
          ],
        },
      ),
    ],
  ]);
  const result = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(result.refresh, NEW_REFRESH);
  assert.equal(result.rotated, true);
});

test("没有 Set-Cookie 时保留原 refresh 值，不谎报轮转", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH, { rotate: null })]]);
  const result = await refreshSession(OLD_REFRESH, { now: () => NOW });
  assert.equal(result.refresh, OLD_REFRESH);
  assert.equal(result.rotated, false);
});

test("同一 refresh 值并发只花一次", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);
  const [a, b, c] = await Promise.all([
    refreshSession(OLD_REFRESH, { now: () => NOW }),
    refreshSession(OLD_REFRESH, { now: () => NOW }),
    refreshSession(OLD_REFRESH, { now: () => NOW }),
  ]);
  assert.equal(refreshCalls().length, 1, "三个并发调用只允许一个上游请求");
  for (const result of [a, b, c]) assert.equal(result.access, FRESH);
});

test("重放窗口内复用结果，不再拿已作废的值去换", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);
  await refreshSession(OLD_REFRESH, { now: () => NOW });
  const again = await refreshSession(OLD_REFRESH, { now: () => NOW + REPLAY_WINDOW_MS - 1000 });
  assert.equal(refreshCalls().length, 1, "窗口内不许重发");
  assert.equal(again.replayed, true);

  // 过了窗口就允许重发：这时服务端会按吊销/竞态处理，由调用方决定降级。
  serve([["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")]]);
  resetRefreshState();
  await assert.rejects(
    () => refreshSession(OLD_REFRESH, { now: () => NOW + REPLAY_WINDOW_MS + 1000 }),
    (e) => e.revoked === true && e.code === "AUTH_SESSION_REVOKED",
  );
});

test("AUTH_SESSION_REVOKED 分类为吊销且不可重试；AUTH_REFRESH_RACE 可重试", async () => {
  serve([["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")]]);
  await assert.rejects(
    () => refreshSession(OLD_REFRESH, { now: () => NOW }),
    (e) => e.revoked === true && e.retryable === false,
  );

  resetRefreshState();
  serve([["/api/user/auth/refresh", refreshError("AUTH_REFRESH_RACE", { status: 409 })]]);
  await assert.rejects(
    () => refreshSession(OLD_REFRESH, { now: () => NOW }),
    (e) => e.revoked === false && e.retryable === true,
  );
});

test("access 临近过期自动续期，新 access 用于读数", async () => {
  serve([
    ["/api/user/auth/refresh", refreshOk(FRESH)],
    ["/api/user/self", userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => sessionAuth(STALE));

  assert.equal(refreshCalls().length, 1, "临近过期要自动换一次");
  const [self] = selfCalls();
  assert.equal(self.headers.authorization, `Bearer ${FRESH}`, "读数必须用新令牌");
  assert.equal(typeof result.balance, "number");
  assert.ok(!JSON.stringify(result).includes("需会话令牌"));
});

test("access 仍然宽裕且没有 401 时不花 refresh 值", async () => {
  serve([
    ["/api/user/self", userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  await hooks.auth.usage(async () => sessionAuth(FRESH));
  assert.equal(refreshCalls().length, 0, "轮转是一次性的，能不用就不用");
});

test("续期结果写回账号：client.auth.set 收到轮转后的值与新令牌", async () => {
  serve([
    ["/api/user/auth/refresh", refreshOk(FRESH)],
    ["/api/user/self", userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const s = store(sessionAuth(STALE));
  const hooks = await plugin({ client: s.client }, {});
  await hooks.auth.usage(s.getAuth);

  assert.equal(s.saved.length, 1, "轮转后的值必须落库一次");
  const body = s.saved[0];
  assert.equal(body.type, "api", "账号类型不变，仍是 api 型（推理走 key）");
  assert.equal(body.key, "sk-test", "key 不许被覆盖");
  assert.equal(body.metadata.refreshValue, NEW_REFRESH, "新的 refresh 值写回 metadata");
  assert.equal(body.metadata.sessionToken, FRESH);
  assert.equal(body.metadata.sessionExpires, Math.floor((NOW + 15 * 60_000) / 1000) * 1000);
  assert.equal(body.sessionToken, undefined, "形状与网关兜底落库保持一致，不额外写顶层");

  // 下一次读用量直接用落库后的新值，不再花第二次
  const before = refreshCalls().length;
  await hooks.auth.usage(s.getAuth);
  assert.equal(refreshCalls().length, before, "新 access 还宽裕，不该再换");
  assert.equal(s.saved.length, 1);
});

test("并发 usage 共用一次续期（同一 refresh 值不被并发使用）", async () => {
  serve([
    ["/api/user/auth/refresh", refreshOk(FRESH)],
    ["/api/user/self", userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  const getAuth = async () => sessionAuth(STALE);
  const [a, b] = await Promise.all([hooks.auth.usage(getAuth), hooks.auth.usage(getAuth)]);
  assert.equal(refreshCalls().length, 1, "两个窗口同时读，只允许一次上游续期");
  assert.equal(typeof a.balance, "number");
  assert.equal(typeof b.balance, "number");
});

test("强制续期用的是轮转后的新值，不是已经花掉的旧值", async () => {
  serve([["/api/user/auth/refresh", refreshOk(token("second", NOW + 15 * 60_000))]]);
  const first = await ensureSession(sessionAuth(STALE), {
    providerId: "crowllm",
    now: () => NOW,
    retryDelayMs: 0,
    refreshOptions: { now: () => NOW },
  });
  assert.equal(first.refresh, NEW_REFRESH);

  const second = await ensureSession(first.secret, {
    providerId: "crowllm",
    now: () => NOW,
    force: true,
    retryDelayMs: 0,
    refreshOptions: { now: () => NOW },
  });
  assert.equal(second.access, token("second", NOW + 15 * 60_000));
  const [firstCall, secondCall] = refreshCalls();
  assert.match(firstCall.headers.cookie, /oldsecret0001/);
  assert.match(secondCall.headers.cookie, /newsecret0002/, "第二次必须用轮转后的值");
});

test("401 后强制续期并重试一次读数", async () => {
  const RENEWED = token("renewed", NOW + 15 * 60_000);
  serve([
    ["/api/user/auth/refresh", refreshOk(RENEWED)],
    ["/api/user/self", json({ success: false, code: "AUTH_TOKEN_EXPIRED", message: "token expired" }, { status: 401 }), userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  // access 的 exp 看着还很远，但服务端判过期（例如签名密钥轮换）——这时只能靠 401 触发续期
  const result = await hooks.auth.usage(async () => sessionAuth(FRESH));

  assert.equal(refreshCalls().length, 1, "401 后要续期一次");
  const calls = selfCalls();
  assert.equal(calls.length, 2, "读数要重试一次");
  assert.equal(calls[0].headers.authorization, `Bearer ${FRESH}`);
  assert.equal(calls[1].headers.authorization, `Bearer ${RENEWED}`, "重试必须用续期后的新令牌");
  assert.equal(typeof result.balance, "number");
  assert.ok(!JSON.stringify(result).includes("需会话令牌"));
});

test("refresh 被吊销时窗口给出明确文案，不静默降级成「需会话令牌」", async () => {
  serve([
    ["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")],
    ["/api/user/self", json({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, { status: 401 })],
    ["/api/subscription/self", json({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, { status: 401 })],
    ["/api/status", status],
    ["/v1/dashboard/billing/subscription", json({ hard_limit_usd: 100000000, soft_limit_usd: 100000000, system_hard_limit_usd: 100000000, access_until: 0 })],
    ["/v1/dashboard/billing/usage", json({ object: "list", total_usage: 500 })],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => sessionAuth(STALE));

  const revoked = result.windows.find((w) => w.name === "会话令牌");
  assert.ok(revoked, "必须有会话令牌窗口说明状态");
  assert.match(revoked.display, /已吊销/);
  assert.match(revoked.display, /new_api_refresh/);
  assert.equal(revoked.aside, true);
  assert.ok(
    !result.windows.some((w) => w.display === "需会话令牌"),
    "吊销不等于没填，不许降级成「需会话令牌」",
  );
  assert.match(result.error ?? "", /AUTH_SESSION_REVOKED/);
  // key 那条链路照常出数：一个凭据死了不该把另一个也拖死
  assert.ok(result.windows.some((w) => w.name === "Key 已用"));
});

test("吊销且没有别的凭据时仍给出一条明确窗口，而不是空白或通用报错", async () => {
  serve([
    ["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")],
    ["/api/user/self", json({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, { status: 401 })],
    ["/api/subscription/self", json({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized" }, { status: 401 })],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", metadata: { refreshValue: OLD_REFRESH } }));

  assert.equal(result.windows.length, 1);
  assert.equal(result.windows[0].name, "会话令牌");
  assert.match(result.windows[0].display, /已吊销/);
  assert.match(result.error ?? "", /AUTH_SESSION_REVOKED/);
  assert.equal(result.balance, undefined);
});

test("没有 refresh 值时不触发续期，行为与加续期之前一致", async () => {
  serve([
    ["/api/user/self", userSelf()],
    ["/api/subscription/self", subscriptionSelf],
    ["/api/subscription/plans", plans],
    ["/api/status", status],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test", sessionToken: FRESH }));
  assert.equal(refreshCalls().length, 0);
  assert.equal(typeof result.balance, "number");
});

test("auth.refresh 钩子：续期成功返回增量凭据，吊销时抛 signIn=expired", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);
  const s = store(sessionAuth(STALE));
  const hooks = await plugin({ client: s.client }, {});
  const got = await hooks.auth.refresh(sessionAuth(STALE));
  assert.equal(got.access, FRESH);
  assert.equal(got.refresh, NEW_REFRESH);
  // 上游 expires_at 是秒级，归一成毫秒后毫秒位被截掉
  assert.equal(got.expires, Math.floor((NOW + SESSION_TTL_MS) / 1000) * 1000, "顶层 expires 是登录会话到期");
  assert.notEqual(got.expires, Math.floor((NOW + 15 * 60_000) / 1000) * 1000, "不是 15 分钟的 access 到期");
  assert.equal(got.type, undefined, "只给增量，不重复给 type/key");
  assert.equal(got.key, undefined);

  resetRefreshState();
  serve([["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")]]);
  const failing = await plugin({}, {});
  await assert.rejects(
    () => failing.auth.refresh(sessionAuth(STALE)),
    (e) => e.signIn === "expired" && /已吊销/.test(e.message),
  );
});

test("与网关宿主 refresh()/setAuth 契约对齐：增量 merge 后落库不留旧值", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);
  // 复刻 gateway script/host/accounts.mjs:88-105：refresh() 只在 oauth 型账号上跑，
  // 拿到增量后 `setAuth(provider, { ...auth, ...result, type: "oauth" })` 落库。
  const stored = sessionAuth(STALE);
  const writes = [];
  const client = { auth: { set: async ({ body }) => void writes.push(body) } };
  const hooks = await plugin({ client }, {});

  const increment = await hooks.auth.refresh(structuredClone(stored));
  const merged = { ...stored, ...increment, type: "oauth" };
  await client.auth.set({ path: { id: "crowllm" }, body: merged });

  assert.equal(writes.length, 2, "插件自存一次 + 宿主 merge 一次");
  assert.equal(writes[0].metadata.refreshValue, NEW_REFRESH, "插件先按 metadata 形状写回");
  const reread = readSession(merged);
  assert.equal(reread.refresh, NEW_REFRESH, "宿主合并后的旧 metadata 值不许遮住新值");
  assert.equal(reread.access, FRESH);
});

test("登录 authorize：贴了 new_api_refresh 就顺手换出 access token 存进 metadata", async () => {
  serve([["/api/user/auth/refresh", refreshOk(FRESH)]]);
  const hooks = await plugin({}, {});
  const method = hooks.auth.methods[1];
  assert.equal(typeof method.authorize, "function");

  const result = await method.authorize({ key: "sk-test", refreshValue: OLD_REFRESH }, {});
  assert.equal(result.type, "success");
  assert.equal(result.key, "sk-test");
  assert.equal(result.metadata.key, "sk-test");
  assert.equal(result.metadata.sessionToken, FRESH, "登录即换到可用令牌");
  assert.equal(result.metadata.refreshValue, NEW_REFRESH, "存的是轮转后的值");
  assert.equal(result.metadata.sessionExpires, Math.floor((NOW + 15 * 60_000) / 1000) * 1000);
  assert.equal(refreshCalls().length, 1);
});

test("登录 authorize：换不到也照样保存，不把登录卡死", async () => {
  serve([["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")]]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.methods[1].authorize(
    { key: "sk-test", sessionToken: STALE, refreshValue: OLD_REFRESH },
    {},
  );
  assert.equal(result.type, "success");
  assert.equal(result.key, "sk-test");
  assert.equal(result.metadata.sessionToken, STALE, "换不到就留用户原来贴的那份");
  assert.equal(result.metadata.refreshValue, OLD_REFRESH);
  assert.equal(result.metadata.sessionExpires, undefined);
});

test("refreshLead 放进 5 分钟档：服务端 access token 只有 15 分钟", async () => {
  const hooks = await plugin({}, {});
  assert.equal(hooks.auth.refreshLead, REFRESH_LEAD_MS);
  assert.equal(REFRESH_LEAD_MS, 5 * 60_000);
  assert.ok(REFRESH_LEAD_MS < 15 * 60_000);
  assert.equal(typeof hooks.auth.refresh, "function");
});

test("readSession 顶层优先：宿主合并写入的值不被 metadata 旧值遮蔽", () => {
  const merged = {
    type: "api",
    key: "sk",
    metadata: { refreshValue: OLD_REFRESH, sessionToken: STALE },
    access: FRESH,
    refresh: NEW_REFRESH,
  };
  const got = readSession(merged);
  assert.equal(got.access, FRESH);
  assert.equal(got.refresh, NEW_REFRESH);
});

test("readSession / withSession 覆盖两种落库形状，不丢字段", () => {
  assert.deepEqual(readSession(sessionAuth(STALE)), {
    access: STALE,
    refresh: OLD_REFRESH,
    expires: Math.floor((NOW - 60_000) / 1000) * 1000,
  });

  const topLevel = readSession({ type: "api", key: "sk", sessionToken: STALE, refresh: OLD_REFRESH });
  assert.equal(topLevel.access, STALE);
  assert.equal(topLevel.refresh, OLD_REFRESH);

  const merged = withSession({ type: "api", key: "sk", metadata: { key: "sk", label: "x", sessionToken: STALE } }, {
    access: FRESH,
    refresh: NEW_REFRESH,
    expires: NOW + 900_000,
  });
  assert.equal(merged.type, "api");
  assert.equal(merged.key, "sk");
  assert.equal(merged.metadata.label, "x", "metadata 里无关字段不能被抹掉");
  assert.equal(merged.metadata.sessionToken, FRESH);
  assert.equal(merged.metadata.refreshValue, NEW_REFRESH);

  const topMerged = withSession({ type: "api", key: "sk", sessionToken: STALE }, { access: FRESH });
  assert.equal(topMerged.sessionToken, FRESH);
  assert.equal(topMerged.metadata, undefined);

  // 宿主把增量凭据 merge 到顶层后：metadata 里的旧值必须同步，不能被旧值遮蔽
  const mixed = withSession(
    { type: "api", key: "sk", metadata: { key: "sk", refreshValue: OLD_REFRESH, sessionToken: STALE } },
    { access: FRESH, refresh: NEW_REFRESH, expires: NOW + 900_000 },
  );
  assert.equal(mixed.metadata.refreshValue, NEW_REFRESH);
  const reread = readSession(mixed);
  assert.equal(reread.refresh, NEW_REFRESH, "读回来的必须是最新值");
  assert.equal(reread.access, FRESH);
});

test("oauth 形状（宿主 refresh() 合并出来的键）就地更新，不凭空长出 metadata", () => {
  const stored = { type: "oauth", access: STALE, refresh: OLD_REFRESH, expires: NOW - 60_000 };
  const merged = withSession(stored, {
    access: FRESH,
    refresh: NEW_REFRESH,
    expires: NOW + 900_000,
    sessionExpires: NOW + SESSION_TTL_MS,
  });

  assert.equal(merged.type, "oauth");
  assert.equal(merged.access, FRESH);
  assert.equal(merged.refresh, NEW_REFRESH);
  assert.equal(merged.expires, NOW + SESSION_TTL_MS, "顶层 expires 装登录会话到期");
  assert.equal(merged.metadata, undefined, "oauth 形状本来没有 metadata，不该被我们造一个");

  const back = readSession(merged);
  assert.equal(back.access, FRESH, "顶层 access 必须是最新值，否则下次读又拿旧的去撞 401");
  assert.equal(back.refresh, NEW_REFRESH);
  // 顶层 expires 现在装会话到期，不再冒充 access 到期：access 到期取令牌自身的 exp。
  assert.equal(back.expires, jwtExpiry(FRESH), "access 到期取令牌自身的 exp，不被顶层 expires 干扰");
  assert.equal(back.sessionExpires, NOW + SESSION_TTL_MS, "顶层 expires 读回来是会话到期");
});

test("ensureSession 在没有 refresh 值时如实说明原因，不假装续期过", async () => {
  serve([["/api/user/self", userSelf()]]);
  const result = await ensureSession({ type: "api", key: "sk", sessionToken: STALE }, { now: () => NOW });
  assert.equal(result.access, STALE);
  assert.equal(result.rotated, false);
  assert.match(result.error ?? "", /new_api_refresh/);
  assert.equal(result.revoked, undefined);
});

test("吊销但手上 access 还没过期时仍标记为可用，只记 warning", async () => {
  serve([["/api/user/auth/refresh", refreshError("AUTH_SESSION_REVOKED")]]);
  const result = await ensureSession(sessionAuth(FRESH), {
    now: () => NOW,
    force: true,
    retryDelayMs: 0,
    refreshOptions: { now: () => NOW },
  });
  assert.equal(result.revoked, true);
  assert.equal(result.usable, true);
  assert.equal(result.access, FRESH);
  assert.match(result.error, /AUTH_SESSION_REVOKED/);
});

test("续期网络失败按可重试处理，重试一次后如实报错", async () => {
  let attempts = 0;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/api/user/auth/refresh")) {
      attempts++;
      throw new TypeError("fetch failed");
    }
    return userSelf();
  };
  const result = await ensureSession(sessionAuth(STALE), {
    now: () => NOW,
    retryDelayMs: 0,
    refreshOptions: { now: () => NOW },
  });
  assert.equal(attempts, 2, "可重试的失败要试第二次");
  assert.match(result.error ?? "", /续期请求失败/);
  assert.equal(result.revoked, false);
});
