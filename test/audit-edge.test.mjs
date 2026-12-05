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

  assert.deepEqual(models["string-token"].cost, { input: 0.5, output: 1 });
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
