import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

import { modelsFromPricing } from "../src/pricing.mjs";
import { refreshSession, resetRefreshState } from "../src/refresh.mjs";
import { resetRotationMemory } from "../src/session.mjs";
import { accountUsage } from "../src/usage.mjs";

const realFetch = globalThis.fetch;
const NOW = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-000000000001";
const OLD_REFRESH = `${SID}.old-secret`;
const NEW_REFRESH = `${SID}.new-secret`;

function json(body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  resetRefreshState();
  resetRotationMemory();
});

test("quota_type accepts numeric strings and does not guess unknown enum values", () => {
  const models = modelsFromPricing({
    data: [
      { model_name: "string-token", quota_type: "0", model_ratio: 0.25, completion_ratio: 2 },
      { model_name: "string-call", quota_type: "1", model_price: 0.03 },
      { model_name: "future-type", quota_type: 2, model_ratio: 1, model_price: 0.2 },
      { model_name: "missing-type", model_ratio: 1, model_price: 0.2 },
    ],
    official_pricing: {
      "bad-limit": { facts: { context: -128, output: -1 } },
    },
  });

  // ratio 0.25 → 挂牌 0.5 / 1，套餐 5 倍 → 实付 0.1 / 0.2
  assert.deepEqual(models["string-token"].cost, { input: 0.1, output: 0.2 });
  assert.equal(models["string-token"].pricing.type, "per_token");
  assert.equal(models["string-call"].pricing.type, "per_call");
  assert.equal(models["string-call"].pricing.usdPerCall, 0.03);
  assert.equal(models["future-type"].cost, null);
  assert.equal(models["future-type"].pricing.type, "unknown");
  assert.equal(models["missing-type"].pricing.type, "unknown");

  const limited = modelsFromPricing({
    data: [{ model_name: "bad-limit", quota_type: 0, model_ratio: 1 }],
    official_pricing: { "bad-limit": { facts: { context: -128, output: -1 } } },
  });
  assert.deepEqual(limited["bad-limit"].limit, { context: 0, output: 0 });
});

test("negative API-key usage is rejected instead of creating a balance above the limit", async () => {
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/api/status")) return json({ success: true, data: { quota_per_unit: 500000 } });
    if (target.endsWith("/v1/dashboard/billing/subscription")) {
      return json({ hard_limit_usd: 10, soft_limit_usd: 10, system_hard_limit_usd: 10 });
    }
    if (target.endsWith("/v1/dashboard/billing/usage")) return json({ total_usage: -5 });
    throw new Error(`Unexpected URL: ${target}`);
  };

  await assert.rejects(
    () => accountUsage(async () => ({ type: "api", key: "sk-test" })),
    /total_usage 缺失或为负数/,
  );
});

test("one caller's AbortSignal cannot cancel a shared refresh needed by another caller", async () => {
  const firstController = new AbortController();
  const newAccess = "e30.eyJleHAiOjE4MDAwMDA5MDB9.signature";
  let calls = 0;
  let release;

  const fetchImpl = async () => {
    calls++;
    return await new Promise((resolve) => {
      release = () => resolve(json(
        { success: true, data: { access_token: newAccess, access_expires_at: NOW + 900_000 } },
        { "set-cookie": `new_api_refresh=${NEW_REFRESH}; Path=/api/user/auth; HttpOnly` },
      ));
    });
  };

  const first = refreshSession(OLD_REFRESH, {
    signal: firstController.signal,
    fetchImpl,
    now: () => NOW,
  });
  const second = refreshSession(OLD_REFRESH, {
    signal: new AbortController().signal,
    fetchImpl,
    now: () => NOW,
  });

  firstController.abort(new Error("one caller cancelled"));
  release();

  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(a.access, newAccess);
  assert.equal(b.access, newAccess);
  assert.equal(a.refresh, NEW_REFRESH);
  assert.equal(b.refresh, NEW_REFRESH);
});

test("单位价格精度高于金额精度：极小的 cache_read 不被抹成 0（等于把收费项显示成免费）", () => {
  const models = modelsFromPricing({
    data: [
      // 实测最便宜模型已到 input 1.4e-5；缓存价再乘一次 cache_ratio，这里取更小的一档
      { model_name: "cheap", quota_type: 0, model_ratio: 0.000007, completion_ratio: 2, cache_ratio: 0.02 },
    ],
  });
  assert.equal(models.cheap.cost.input, 0.0000028);
  assert.equal(models.cheap.cost.output, 0.0000056);
  // round6 会把 2.8e-7 抹成 0；单价必须保留到更高精度才不丢收费项
  // 挂牌 2 * 0.000007 * 0.02 = 2.8e-7，套餐 5 倍 → 5.6e-8；round6 会把它和挂牌一起抹成 0
  assert.equal(models.cheap.cost.cache_read, 5.6e-8);
  assert.notEqual(models.cheap.cost.cache_read, 0);
});

test("提高单价精度不改变真实量级的价格（0.59758 这类仍需精确到 6 位以内）", () => {
  const models = modelsFromPricing({
    data: [{ model_name: "glm", quota_type: 0, model_ratio: 0.2988, completion_ratio: 3.5, cache_ratio: 0.25 }],
  });
  assert.deepEqual(models.glm.cost, { input: 0.5976 / 5, output: 2.0916 / 5, cache_read: 0.1494 / 5 });
});
