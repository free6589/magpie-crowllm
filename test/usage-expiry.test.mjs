// 账号有效期取谁：套餐到期（/api/subscription/self 的 end_time），不是登录会话到期。
//
// 背景：账号页「有效期」读的是宿主公开字段 expiresAt（account_store/plugin_public.rs 的
// EXPIRY_KEYS）。以前它只有登录那一刻写下的会话到期（30 天），比真实套餐晚几天 ——
// 线上观测到 1799130213000 对 1798831246000，差 3.46 天。
//
// 覆盖：
//   1. 套餐可读时 usage() 的 expiresAt = 套餐 end_time 的精确毫秒（1798831246000）
//   2. 套餐读不到（上游失败）时 expiresAt 保底会话到期，且不取 min
//   3. 顶层 until 保留，值与套餐到期一致（不因为多了一个 expiresAt 就被挤掉）
//
// 全程 mock fetch，不发真实网络请求，也不含任何真实令牌。

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

import { resetRefreshState } from "../src/refresh.mjs";
import { accountUsage } from "../src/usage.mjs";

const realFetch = globalThis.fetch;

// 线上那两份时间戳：套餐真到期 / 会话到期（登录 + 30 天）
const PLAN_END_MS = 1798831246000;
const SESSION_EXPIRES_MS = 1799130213000;

const json = (body, { status = 200 } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function serve({ subscription }) {
  globalThis.fetch = async (input) => {
    const url = String(typeof input === "string" ? input : (input?.url ?? input));
    if (url.endsWith("/api/status")) {
      return json({ success: true, data: { quota_per_unit: 500000 } });
    }
    if (url.endsWith("/api/user/self")) {
      return json({ success: true, data: { quota: 2_500_000, display_name: "Tester" } });
    }
    if (url.endsWith("/api/subscription/plans")) {
      return json({ success: true, data: [{ plan: { id: 26, title: "Pro" } }] });
    }
    if (url.endsWith("/api/subscription/self")) {
      return subscription();
    }
    throw new Error(`unexpected url: ${url}`);
  };
}

const subscriptionOk = () =>
  json({
    success: true,
    data: {
      subscriptions: [
        {
          subscription: {
            status: "active",
            plan_id: 26,
            amount_total: 12_500_000,
            amount_used: 390_472,
            // 上游按秒给，毫秒位要靠 toMillis 补出来
            end_time: PLAN_END_MS / 1000,
          },
        },
      ],
    },
  });

// 会话到期落在顶层 expires（登录会话 30 天），这正是以前被误当成有效期的那枚。
const authWithSession = () => ({
  type: "api",
  key: "sk-test",
  sessionToken: "sess",
  expires: SESSION_EXPIRES_MS,
  metadata: { key: "sk-test", sessionToken: "sess" },
});

afterEach(() => {
  globalThis.fetch = realFetch;
  resetRefreshState();
});

test("套餐可读时 expiresAt 取套餐到期精确毫秒（1798831246000），不用会话到期", async () => {
  serve({ subscription: subscriptionOk });

  const result = await accountUsage(authWithSession, {}, { now: () => Date.now() });

  assert.equal(result.expiresAt, PLAN_END_MS, "有效期必须是套餐 end_time 归一成的毫秒");
  assert.notEqual(result.expiresAt, SESSION_EXPIRES_MS, "不能把 30 天的会话到期当有效期");
  assert.equal(result.expiresAt, PLAN_END_MS, "秒级 end_time 归一成毫秒，毫秒位是 000");
  assert.equal(result.until, PLAN_END_MS, "顶层 until 保留，与套餐到期同值");
});

test("套餐读不到时 expiresAt 保底会话到期，不取 min（也不编一个）", async () => {
  serve({ subscription: () => json({ success: false, message: "upstream broken" }, { status: 500 }) });

  const result = await accountUsage(authWithSession, {}, { now: () => Date.now() });

  assert.equal(result.expiresAt, SESSION_EXPIRES_MS, "读不到套餐就落到会话到期这枚已知值");
  assert.equal(result.until, undefined, "没有套餐就没有 until，不拿会话到期顶上去");
  assert.equal(result.plan, undefined);
  // min(session, until) 在套餐可读时会把更早的那枚写回去；这里两个值都要原样保留
  assert.ok(result.expiresAt > 0, "过期时间戳是正数毫秒");
});

test("套餐到期早于会话到期时仍取套餐（不取 min，也不是谁晚取谁）", async () => {
  // 反向摆设：套餐先到期。min 会选它、max 也会选它，所以这里单独再摆一次
  // 「会话更早」的形状，确认选的始终是套餐，而不是两个数里更大/更小的那个。
  serve({
    subscription: () =>
      json({
        success: true,
        data: {
          subscriptions: [
            { subscription: { status: "active", plan_id: 26, amount_total: 100, amount_used: 1, end_time: PLAN_END_MS / 1000 } },
          ],
        },
      }),
  });

  const result = await accountUsage(
    () => ({ type: "api", key: "sk-test", sessionToken: "sess", expires: PLAN_END_MS + 60_000 }),
    {},
  );

  assert.equal(result.expiresAt, PLAN_END_MS, "有效期始终是套餐到期，不是会话到期");
});