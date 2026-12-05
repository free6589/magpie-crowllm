// 轮转记忆的回归测试：轮转成功但写回失败时，账号里留着的旧 refresh 值绝不能再交一次。
//
// 缺陷现场：refresh 值一次性，服务端轮转后旧值即作废。写回失败（CAS 冲突 / 凭据库不可用 /
// 调用方没给 client）时账号里还是旧值，refresh.mjs 的重放缓存只管 30 秒；过了窗口再交旧值，
// 服务端回 AUTH_SESSION_REVOKED，整条会话被吊销。
//
// 覆盖：
//   1. 写回失败 + now 推进过 REPLAY_WINDOW_MS 后再次 ensureSession：只许用轮转后的值
//   2. 记忆命中时直接用最新凭据，不再花 refresh 值
//   3. 记忆里的 expires 参与临近过期判断：快到期时用新值再轮转一次
//   4. 写回成功也记录；连续两次轮转时旧条目补写到最新凭据
//   5. 容量上限 32，超出淘汰最旧的一条
//   6. 记忆命中时补一次写回，成功后账号里就是新凭据
//
// 全程 mock fetch，不发真实网络请求，也不含任何真实令牌。

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { ensureSession, readSession, resetRotationMemory, ROTATION_MEMORY_LIMIT } from "../src/session.mjs";
import { REPLAY_WINDOW_MS, REFRESH_LEAD_MS, resetRefreshState } from "../src/refresh.mjs";

const realFetch = globalThis.fetch;
const NOW = 1_800_000_000_000;
const SID = "11111111-2222-3333-4444-555555555555";
const OLD_REFRESH = `${SID}.oldsecret0001`;
const ROTATED = `${SID}.rotated0002`;
const ROTATED_AGAIN = `${SID}.rotated0003`;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
// 形状像 JWT 的假令牌：只为读出 exp，签名段无意义。
const token = (label, expMs) =>
  `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", sid: SID, exp: Math.floor(expMs / 1000) })}.sig-${label}`;

const EXPIRED = token("expired", NOW - 60_000);
const LONG_LIVED = token("long", NOW + 60 * 60_000);

const headers = () => new Headers({ "content-type": "application/json" });

const refreshOk = (access, refreshValue, { expiresAt = NOW + 15 * 60_000, rotate = true } = {}) => {
  const h = headers();
  if (rotate) {
    h.append(
      "set-cookie",
      `new_api_refresh=${refreshValue}; Path=/api/user/auth; Max-Age=2591980; HttpOnly; Secure; SameSite=Strict`,
    );
  }
  return new Response(
    JSON.stringify({
      success: true,
      message: "",
      data: {
        access_token: access,
        token_type: "Bearer",
        access_expires_at: Math.floor(expiresAt / 1000),
        session: { sid: SID, current: true },
        user: { id: 1, username: "tester" },
      },
    }),
    { status: 200, headers: h },
  );
};

const refreshRevoked = () =>
  new Response(JSON.stringify({ success: false, code: "AUTH_SESSION_REVOKED", message: "Unauthorized" }), {
    status: 401,
    headers: headers(),
  });

let calls = [];

function serve(handler) {
  calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : (input?.url ?? String(input));
    const cookie = String(init.headers?.cookie ?? "");
    calls.push({ url, cookie });
    if (!url.includes("/api/user/auth/refresh")) throw new Error(`unexpected url: ${url}`);
    return handler({ cookie, count: calls.length });
  };
}

const refreshCalls = () => calls.filter((call) => call.url.includes("/api/user/auth/refresh"));

const sessionAuth = (access, refresh = OLD_REFRESH) => ({
  type: "api",
  key: "sk-test",
  metadata: { key: "sk-test", sessionToken: access, refreshValue: refresh },
});

// 写不进去的凭据库：宿主比较并交换失败，返回 updated:false（不抛）。
const failingStore = () => ({ auth: { set: async () => ({ updated: false }) } });

function workingStore(seed) {
  const writes = [];
  let secret = seed;
  return {
    writes,
    client: {
      auth: {
        set: async ({ body }) => {
          writes.push(body);
          secret = body;
          return { updated: true };
        },
      },
    },
    getAuth: async () => secret,
  };
}

beforeEach(() => {
  resetRefreshState();
  resetRotationMemory();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetRefreshState();
  resetRotationMemory();
});

test("写回失败 + 推进过 REPLAY_WINDOW_MS 后再次 ensureSession，旧 refresh 值不会被交第二次", async () => {
  const firstAccess = token("first", NOW + 15 * 60_000);
  const secondAccess = token("second", NOW + 45 * 60_000);

  serve(({ count, cookie }) => {
    if (count === 1) return refreshOk(firstAccess, ROTATED);
    // 旧值已被服务端消费：真交上去就是吊销。用例走到这里必须失败。
    if (cookie.includes(OLD_REFRESH)) return refreshRevoked();
    return refreshOk(secondAccess, ROTATED_AGAIN);
  });

  const auth = sessionAuth(EXPIRED);

  const first = await ensureSession(auth, {
    providerId: "crowllm",
    client: failingStore(),
    now: () => NOW,
    retryDelayMs: 0,
  });
  assert.equal(first.access, firstAccess, "轮转本身是成功的");
  assert.equal(first.refresh, ROTATED);
  assert.equal(first.persisted.saved, false, "写回失败要如实上报");
  assert.equal(refreshCalls().length, 1);

  // 过了服务端重放窗口：账号快照里仍然是那枚旧值
  const later = NOW + REPLAY_WINDOW_MS + 5_000;
  const again = await ensureSession(auth, {
    providerId: "crowllm",
    now: () => later,
    force: true,
    retryDelayMs: 0,
  });

  assert.equal(refreshCalls().length, 2, "只该再换一次");
  assert.deepEqual(
    calls.map((call) => call.cookie.includes(OLD_REFRESH)),
    [true, false],
    "第一次用账号里的旧值；第二次必须换成轮转后的值",
  );
  assert.match(calls[1].cookie, /rotated0002/, "第二次交的必须是轮转后的 refresh 值");
  assert.ok(!again.revoked, "不许因为重放旧值被判吊销");
  assert.equal(again.access, secondAccess);
  assert.equal(again.refresh, ROTATED_AGAIN);
});

test("记忆命中：直接用最新凭据，不再花 refresh 值，也不把旧值写回账", async () => {
  const firstAccess = token("first", NOW + 15 * 60_000);
  serve(() => refreshOk(firstAccess, ROTATED));

  const auth = sessionAuth(EXPIRED);
  const first = await ensureSession(auth, { providerId: "crowllm", client: failingStore(), now: () => NOW, retryDelayMs: 0 });
  assert.equal(first.persisted.saved, false);

  const again = await ensureSession(auth, { providerId: "crowllm", now: () => NOW + 1_000 });
  assert.equal(refreshCalls().length, 1, "access 还宽裕，不该再花一次 refresh 值");
  assert.equal(again.remembered, true, "命中轮转记忆要标出来");
  assert.equal(again.access, firstAccess);
  assert.equal(again.refresh, ROTATED);
  assert.equal(again.rotated, false);

  // 账号里确实还是旧值 —— 替换来自进程内的记忆，不是账号被改好了
  assert.equal(readSession(auth).refresh, OLD_REFRESH);
});

test("记忆里的 expires 参与临近过期判断：快到期时用轮转后的值再换一次", async () => {
  const shortLived = token("short", NOW + 60_000); // 落在 5 分钟续期线内
  const renewed = token("renewed", NOW + 45 * 60_000);
  serve(({ count }) => (count === 1 ? refreshOk(shortLived, ROTATED, { expiresAt: NOW + 60_000 }) : refreshOk(renewed, ROTATED_AGAIN)));

  const auth = sessionAuth(EXPIRED);
  await ensureSession(auth, { providerId: "crowllm", client: failingStore(), now: () => NOW, retryDelayMs: 0 });

  assert.ok(NOW + 60_000 - (NOW + 2_000) <= REFRESH_LEAD_MS, "前提：记忆里的令牌已经落在续期线内");

  const again = await ensureSession(auth, { providerId: "crowllm", now: () => NOW + 2_000, retryDelayMs: 0 });
  assert.equal(refreshCalls().length, 2, "记忆里的 access 快过期，要再续一次");
  assert.match(calls[1].cookie, /rotated0002/, "续期用的是轮转后的值");
  assert.equal(again.access, renewed);
  assert.equal(again.refresh, ROTATED_AGAIN);
  assert.ok(!again.revoked);
});

test("写回成功同样记入记忆：宿主没换掉旧快照时也能解析成最新凭据", async () => {
  const firstAccess = token("first", NOW + 15 * 60_000);
  serve(() => refreshOk(firstAccess, ROTATED));

  const store = workingStore(sessionAuth(EXPIRED));
  const first = await ensureSession(await store.getAuth(), {
    providerId: "crowllm",
    client: store.client,
    now: () => NOW,
    retryDelayMs: 0,
  });
  assert.equal(first.persisted.saved, true);
  assert.equal(store.writes.length, 1);

  // 旧快照还握在别人手里（另一份配置、另一个进程）：不能再拿它去换
  const stale = await ensureSession(sessionAuth(EXPIRED), {
    providerId: "crowllm",
    client: store.client,
    now: () => NOW + 1_000,
  });
  assert.equal(refreshCalls().length, 1, "旧值已被轮转掉，不许再交一次");
  assert.equal(stale.access, firstAccess);
  assert.equal(stale.refresh, ROTATED);
  assert.equal(store.writes.length, 1, "写回成功过的条目不再补写");
});

test("连续两次轮转（第二次写回也失败）后，最早那份旧值仍解析到最新凭据", async () => {
  const firstAccess = token("first", NOW + 15 * 60_000);
  const secondAccess = token("second", NOW + 45 * 60_000);
  serve(({ count }) => (count === 1 ? refreshOk(firstAccess, ROTATED) : refreshOk(secondAccess, ROTATED_AGAIN)));

  const auth = sessionAuth(EXPIRED);
  await ensureSession(auth, { providerId: "crowllm", client: failingStore(), now: () => NOW, retryDelayMs: 0 });
  const second = await ensureSession(auth, {
    providerId: "crowllm",
    client: failingStore(),
    now: () => NOW + REPLAY_WINDOW_MS + 1_000,
    force: true,
    retryDelayMs: 0,
  });
  assert.equal(second.refresh, ROTATED_AGAIN);
  assert.equal(second.persisted.saved, false);

  const third = await ensureSession(auth, { providerId: "crowllm", now: () => NOW + REPLAY_WINDOW_MS + 2_000 });
  assert.equal(refreshCalls().length, 2, "读到最早的旧值也不许再花一次");
  assert.equal(third.access, secondAccess, "旧条目要补写到最新那一轮的结果");
  assert.equal(third.refresh, ROTATED_AGAIN);
});

test("轮转记忆容量上限 32：超出后淘汰最旧的一条", async () => {
  assert.ok(ROTATION_MEMORY_LIMIT <= 32, "容量上限不超过 32");

  let issued = 0;
  serve(() => {
    issued++;
    return refreshOk(token(`access-${issued}`, NOW + 60 * 60_000), `${SID}.rot-${issued}`);
  });

  const stale = (index) => sessionAuth(token("expired", NOW - 60_000), `${SID}.old-${index}`);
  for (let i = 0; i < ROTATION_MEMORY_LIMIT + 1; i++) {
    await ensureSession(stale(i), { providerId: "crowllm", now: () => NOW, retryDelayMs: 0 });
  }
  assert.equal(refreshCalls().length, ROTATION_MEMORY_LIMIT + 1);

  // 最新那条还在记忆里：读到旧值直接解析，不再发请求
  const before = refreshCalls().length;
  const hit = await ensureSession(stale(ROTATION_MEMORY_LIMIT), { providerId: "crowllm", now: () => NOW + 1_000 });
  assert.equal(hit.remembered, true);
  assert.equal(refreshCalls().length, before, "容量内的旧值仍命中记忆");

  // 最旧那条被挤掉了：退回原来的行为（这里会真的再发一次请求）
  await ensureSession(stale(0), {
    providerId: "crowllm",
    now: () => NOW + REPLAY_WINDOW_MS * 10,
    force: true,
    retryDelayMs: 0,
  });
  assert.equal(refreshCalls().length, before + 1, "最旧的一条已淘汰");
});

test("记忆命中时补一次写回：修好后账号里就是新凭据，不再依赖进程内记忆", async () => {
  const firstAccess = token("first", NOW + 15 * 60_000);
  serve(() => refreshOk(firstAccess, ROTATED));

  const auth = sessionAuth(EXPIRED);
  await ensureSession(auth, { providerId: "crowllm", client: failingStore(), now: () => NOW, retryDelayMs: 0 });

  const store = workingStore(auth);
  const healed = await ensureSession(await store.getAuth(), {
    providerId: "crowllm",
    client: store.client,
    now: () => NOW + 1_000,
  });
  assert.equal(healed.persisted.saved, true, "记忆命中要顺手补写一次");
  assert.equal(store.writes.length, 1);

  const stored = await store.getAuth();
  assert.equal(readSession(stored).refresh, ROTATED, "账号里补成轮转后的值");
  assert.equal(readSession(stored).access, firstAccess);

  // 记忆即使丢了，账号自身也已经修好
  resetRotationMemory();
  resetRefreshState();
  const after = await ensureSession(stored, { providerId: "crowllm", client: store.client, now: () => NOW + 2_000 });
  assert.equal(refreshCalls().length, 1, "凭据已修好，不需要再换");
  assert.equal(after.access, firstAccess);
});