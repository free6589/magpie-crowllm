import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

import { finiteNumber, unwrapEnvelope } from "../src/http.mjs";
import { modelsFromPricing } from "../src/pricing.mjs";
import { ensureSession, resetRotationMemory } from "../src/session.mjs";
import { resetRefreshState } from "../src/refresh.mjs";
import { accountUsage } from "../src/usage.mjs";

const realFetch = globalThis.fetch;
const NOW = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-000000000001";
const OLD_REFRESH = `${SID}.old-secret`;
const NEW_REFRESH = `${SID}.new-secret`;

function jwt(expMs) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString("base64url");
  return `e30.${payload}.signature`;
}

function json(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function installFetch(handler) {
  globalThis.fetch = handler;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  resetRefreshState();
  resetRotationMemory();
});

test("finiteNumber rejects blank strings instead of silently pricing them as zero", () => {
  assert.equal(finiteNumber(""), undefined);
  assert.equal(finiteNumber("   "), undefined);
  assert.equal(finiteNumber(" 0.125 "), 0.125);
  assert.equal(finiteNumber(Number.NaN), undefined);
  assert.equal(finiteNumber(Number.POSITIVE_INFINITY), undefined);
});

test("model prices never expose negative ratios or negative per-call prices", () => {
  const models = modelsFromPricing({
    data: [
      { model_name: "negative-input", quota_type: 0, model_ratio: -1, completion_ratio: 1 },
      { model_name: "negative-output", quota_type: 0, model_ratio: 1, completion_ratio: -2 },
      { model_name: "negative-cache", quota_type: 0, model_ratio: 1, completion_ratio: 1, cache_ratio: -0.5 },
      { model_name: "blank-ratio", quota_type: 0, model_ratio: " ", completion_ratio: 1 },
      { model_name: "negative-call", quota_type: 1, model_price: -0.02 },
      { model_name: "valid", quota_type: 0, model_ratio: "0.1", completion_ratio: "2", cache_ratio: "0.05" },
    ],
  });

  assert.equal(models["negative-input"].cost, null);
  assert.equal(models["negative-output"].cost, null);
  assert.equal(models["blank-ratio"].cost, null);
  assert.equal(models["negative-call"].pricing.usdPerCall, undefined);

  assert.equal(models["negative-cache"].cost.input, 2 / 5);
  assert.equal(models["negative-cache"].cost.output, 2 / 5);
  assert.equal("cache_read" in models["negative-cache"].cost, false);

  assert.deepEqual(models.valid.cost, { input: 0.2 / 5, output: 0.4 / 5, cache_read: 0.01 / 5 });
});

test("unwrapEnvelope preserves AUTH codes from HTTP 200 business failures", () => {
  assert.throws(
    () => unwrapEnvelope(
      { success: false, code: "AUTH_TOKEN_EXPIRED", message: "token expired" },
      "https://crowllm.com/api/user/self",
    ),
    (error) => error.code === "AUTH_TOKEN_EXPIRED" && /token expired/.test(error.message),
  );
});

test("refresh write failures and compare-and-swap conflicts are surfaced to usage callers", async () => {
  const oldAccess = jwt(NOW - 60_000);
  const newAccess = jwt(NOW + 900_000);
  const auth = {
    type: "api",
    key: "sk-test",
    metadata: {
      sessionToken: oldAccess,
      refreshValue: OLD_REFRESH,
      sessionExpires: NOW - 60_000,
    },
  };

  for (const set of [
    async () => { throw new Error("store unavailable"); },
    async () => ({ updated: false }),
  ]) {
    resetRefreshState();
    installFetch(async (url) => {
      assert.match(String(url), /\/api\/user\/auth\/refresh$/);
      return json(
        { success: true, data: { access_token: newAccess, access_expires_at: NOW + 900_000 } },
        { headers: { "set-cookie": `new_api_refresh=${NEW_REFRESH}; Path=/api/user/auth; HttpOnly` } },
      );
    });

    const result = await ensureSession(auth, {
      client: { auth: { set } },
      providerId: "crowllm",
      now: () => NOW,
      retryDelayMs: 0,
      refreshOptions: { now: () => NOW },
    });

    assert.equal(result.access, newAccess, "当前读数可使用刚换到的 access token");
    assert.equal(result.persisted.saved, false);
    assert.match(result.error, /未能确认写回账号/);
  }
});

test("HTTP 200 AUTH_TOKEN_EXPIRED triggers refresh and retries the session read", async () => {
  const oldAccess = jwt(NOW + 10 * 60_000);
  const newAccess = jwt(NOW + 900_000);
  let selfCalls = 0;
  let subscriptionCalls = 0;
  let refreshCalls = 0;
  const writes = [];

  installFetch(async (url) => {
    const target = String(url);
    if (target.endsWith("/api/status")) {
      return json({ success: true, data: { quota_per_unit: 500000 } });
    }
    if (target.endsWith("/api/user/auth/refresh")) {
      refreshCalls++;
      return json(
        { success: true, data: { access_token: newAccess, access_expires_at: NOW + 900_000 } },
        { headers: { "set-cookie": `new_api_refresh=${NEW_REFRESH}; Path=/api/user/auth; HttpOnly` } },
      );
    }
    if (target.endsWith("/api/user/self")) {
      selfCalls++;
      if (selfCalls === 1) {
        return json({ success: false, code: "AUTH_TOKEN_EXPIRED", message: "expired" });
      }
      return json({ success: true, data: { quota: 2_500_000, display_name: "Tester" } });
    }
    if (target.endsWith("/api/subscription/self")) {
      subscriptionCalls++;
      if (subscriptionCalls === 1) {
        return json({ success: false, code: "AUTH_TOKEN_EXPIRED", message: "expired" });
      }
      return json({ success: true, data: { subscriptions: [] } });
    }
    if (target.endsWith("/api/subscription/plans")) {
      return json({ success: true, data: [] });
    }
    throw new Error(`Unexpected URL: ${target}`);
  });

  const result = await accountUsage(
    async () => ({
      type: "api",
      metadata: {
        sessionToken: oldAccess,
        refreshValue: OLD_REFRESH,
        sessionExpires: NOW + 10 * 60_000,
      },
    }),
    {},
    {
      client: { auth: { set: async (args) => { writes.push(args.body); return { updated: true }; } } },
      providerId: "crowllm",
      now: () => NOW,
      retryDelayMs: 0,
    },
  );

  assert.equal(refreshCalls, 1);
  assert.equal(selfCalls, 2);
  assert.equal(subscriptionCalls, 2);
  assert.equal(writes.length, 1);
  assert.equal(result.balance, 5);
  assert.ok(result.windows.some((window) => window.name === "钱包余额"));
  assert.equal(result.error, undefined);
});

test("top-level balance prefers wallet funds while retaining the API-key quota window", async () => {
  installFetch(async (url) => {
    const target = String(url);
    if (target.endsWith("/api/status")) {
      return json({ success: true, data: { quota_per_unit: 500000 } });
    }
    if (target.endsWith("/v1/dashboard/billing/subscription")) {
      return json({
        hard_limit_usd: 100.5,
        soft_limit_usd: 100.5,
        system_hard_limit_usd: 100.5,
        access_until: 0,
      });
    }
    if (target.endsWith("/v1/dashboard/billing/usage")) {
      return json({ total_usage: 1234.5 });
    }
    if (target.endsWith("/api/user/self")) {
      return json({ success: true, data: { quota: 2_500_000, display_name: "Tester" } });
    }
    if (target.endsWith("/api/subscription/self")) {
      return json({ success: true, data: { subscriptions: [] } });
    }
    if (target.endsWith("/api/subscription/plans")) {
      return json({ success: true, data: [] });
    }
    throw new Error(`Unexpected URL: ${target}`);
  });

  const result = await accountUsage(async () => ({
    type: "api",
    key: "sk-test",
    sessionToken: "session-token",
  }));

  const keyWindow = result.windows.find((window) => window.name === "Key 额度");
  assert.ok(keyWindow);
  assert.equal(keyWindow.balance, 88.155);
  assert.equal(result.balance, 5, "top-level balance must represent the wallet when it is available");
});

test("an already-aborted usage signal is propagated instead of converted to fallback data", async () => {
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  controller.abort(reason);

  await assert.rejects(
    () => accountUsage(async () => ({ type: "api", sessionToken: "session-token" }), {}, {
      signal: controller.signal,
    }),
    (error) => error === reason,
  );
});
