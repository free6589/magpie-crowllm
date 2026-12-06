// magpie-crowllm 本地测试：全程 mock fetch，不发真实网络请求。
// 运行：npm test（node --test test/）
//
// 覆盖：
//   1. 模块顶层无网络副作用（import 期间 fetch 零调用）
//   2. 工厂返回 hooks，auth.provider 为字符串 id，provider.id 与之相同
//   3. loader 返回 { baseURL, apiKey, headers }
//   4. provider.models 拉 /api/pricing 并转成模型字典（含 limit/modalities/cost，价格换算口径）
//   5. auth.usage 返回 balance + windows[]，窗口带 runsOutAt 与成对的 amount/limit
//   6. 无凭据时 usage 抛错（宿主契约：没有读数不许静默返回空对象）

import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const pricing = JSON.parse(readFileSync(new URL("./pricing.fixture.json", import.meta.url), "utf8"));
const acct = JSON.parse(readFileSync(new URL("./account.fixtures.json", import.meta.url), "utf8"));

let fetchCalls = [];
const realFetch = globalThis.fetch;

function installFetchRouter(routes) {
  fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url?.url ?? String(url);
    fetchCalls.push({ url: u, init });
    const entry = routes.find(([prefix]) => u.startsWith(prefix));
    if (!entry) {
      return new Response(JSON.stringify({ error: { message: `unexpected url: ${u}` } }), { status: 404 });
    }
    const payload = entry[1];
    if (payload && typeof payload === "object" && "status" in payload) {
      return new Response(JSON.stringify(payload.body ?? {}), {
        status: payload.status,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

// 顶层纯性检查：装上「碰到即炸」的 fetch 再 import，入口加载期间碰网络就失败。
installFetchRouter([]);
const plugin = (await import("../src/index.mjs")).default;
assert.equal(typeof plugin, "function", "入口默认导出必须是工厂函数");
assert.equal(fetchCalls.length, 0, "模块顶层不得发起网络请求");

test("工厂返回 hooks：auth.provider 为字符串 id，provider.id 与之相同", async () => {
  globalThis.fetch = realFetch;
  const hooks = await plugin({}, {});
  assert.equal(typeof hooks.auth.provider, "string");
  assert.equal(hooks.auth.provider, "crowllm");
  assert.match(hooks.auth.provider, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
  assert.ok(!hooks.auth.provider.startsWith("custom-"));
  assert.equal(hooks.provider.id, hooks.auth.provider);
  assert.equal(hooks.provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(typeof hooks.auth.usage, "function");
  assert.equal(typeof hooks.auth.loader, "function");
  assert.equal(typeof hooks.provider.models, "function");
  assert.deepEqual(
    hooks.auth.methods.map((m) => m.type),
    ["api", "api", "api"],
  );
  assert.ok(hooks.auth.methods[0].prompts.some((p) => p.key === "key"));
  assert.ok(hooks.auth.methods[1].prompts.some((p) => p.key === "sessionToken"));
  // 第三条是「更新凭据（保留账号）」：三个字段全部可选，留空沿用账号里已存的值。
  // 它是宿主没有「凭据编辑表单」时唯一的就地更新入口，字段集合不能被悄悄改掉。
  assert.equal(hooks.auth.methods[2].label, "更新凭据（保留账号）");
  assert.deepEqual(
    hooks.auth.methods[2].prompts.map((p) => p.key),
    ["key", "sessionToken", "refreshValue"],
  );
  assert.ok(hooks.auth.methods[2].prompts.every((p) => p.optional === true));
  assert.equal(typeof hooks.auth.methods[2].authorize, "function");
});

test("loader 返回 { baseURL, apiKey, headers }，baseURL 指向 https://crowllm.com/v1", async () => {
  globalThis.fetch = realFetch;
  const hooks = await plugin({}, {});
  const auth = { type: "api", key: "test-key" };
  const opts = await hooks.auth.loader(async () => auth);
  assert.equal(opts.baseURL, "https://crowllm.com/v1");
  assert.equal(opts.apiKey, "test-key");
  assert.equal(typeof opts.headers, "object");
});

test("provider.models 拉 /api/pricing 并转成模型字典（limit/modalities/cost）", async () => {
  installFetchRouter([["https://crowllm.com/api/pricing", pricing]]);
  const hooks = await plugin({}, {});
  const models = await hooks.provider.models({}, { auth: { type: "api", key: "test-key" }, signal: undefined });

  assert.equal(typeof models, "object");
  assert.ok(!Array.isArray(models));
  // fixture 无重复行：条数必须等于行数，不许凭空多出
  assert.equal(Object.keys(models).length, pricing.data.length);
  for (const m of Object.values(models)) {
    assert.equal(typeof m, "object");
    assert.ok(m && !Array.isArray(m));
    assert.deepEqual(Object.keys(m.limit ?? {}), ["context", "output"]);
    assert.ok(Array.isArray(m.modalities?.input));
    assert.ok(Array.isArray(m.modalities?.output));
  }

  // 按 token 计价：$/1M = ratio×2（输入）、ratio×completion_ratio×2（输出）、ratio×cache_ratio×2（缓存读）
  const ds = models["deepseek-ai/deepseek-v4.1-flash-1017"];
  const row = pricing.data.find((r) => r.model_name === "deepseek-ai/deepseek-v4.1-flash-1017");
  // 官方 /models 显示价 = data.model_ratio × 2（data 里已是折后 ratio，不再二次折扣）。
  // 比到 1e-12 而不是浮点字面值，避免 0.00030000000000000003 这类表示误差。
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≉ ${expected}`);
  near(ds.cost.input, row.model_ratio * 2);
  near(ds.cost.output, row.model_ratio * row.completion_ratio * 2);
  near(ds.cost.cache_read, row.model_ratio * row.cache_ratio * 2);
  const facts = pricing.official_pricing["deepseek-ai/deepseek-v4.1-flash-1017"].facts;
  assert.equal(ds.limit.context, facts.context);
  assert.equal(ds.limit.output, facts.output);
  assert.equal(ds.reasoning, true);
  assert.equal(ds.tool_call, true);
  assert.deepEqual(ds.modalities.input, facts.input_modalities);

  // 缺 cache_ratio 的行：不给 cache_read，也不得当 0
  const ernie = models["ernie-5.5-flash-preview:free"];
  assert.ok(!("cache_read" in (ernie.cost ?? {})));

  // 未命中 official_pricing 的行：limit 归 0、能力归 false，不做模糊匹配
  const glmFree = models["glm-5.3-flash:free"];
  assert.equal(glmFree.limit.context, 0);
  assert.equal(glmFree.reasoning, false);
  assert.equal(glmFree.modalities.input.join(","), "text");

  // 按次计价（quota_type=1）：cost 为 null，单价放 pricing.usdPerCall
  const perCall = models["glm-4.7-flash:free"];
  assert.equal(perCall.cost, null);
  assert.equal(perCall.pricing.type, "per_call");
  assert.equal(perCall.pricing.usdPerCall, 0.02);
});

test("auth.usage 返回 balance + windows[]，窗口带 runsOutAt 与成对的 amount/limit", async () => {
  installFetchRouter([
    ["https://crowllm.com/api/status", acct.status],
    ["https://crowllm.com/v1/dashboard/billing/subscription", acct.billingSubscription],
    ["https://crowllm.com/v1/dashboard/billing/usage", acct.billingUsage],
    ["https://crowllm.com/api/user/self", acct.userSelf],
    ["https://crowllm.com/api/subscription/self", acct.subscriptionSelf],
    ["https://crowllm.com/api/subscription/plans", acct.subscriptionPlans],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "test-key", sessionToken: "sess" }), {});

  assert.equal(typeof result.balance, "number");
  assert.ok(Array.isArray(result.windows) && result.windows.length >= 2);
  assert.equal(typeof result.unit, "string");
  assert.equal(result.plan, "Pro"); // 由公开 plans 目录按 plan_id=26 反查
  assert.equal(result.until, 1798588800 * 1000);

  // sk- key 窗口：total_usage 是美分口径（total_used × 100 ÷ quota_per_unit），÷100 才是美元
  const keyWin = result.windows.find((w) => w.name === "Key 额度");
  assert.ok(keyWin);
  assert.equal(keyWin.amount, 12.345);
  assert.equal(keyWin.limit, 100.5);
  assert.equal(keyWin.runsOutAt, 1893456000 * 1000);
  assert.ok(keyWin.used >= 0 && keyWin.used <= 100);

  // 套餐窗口：quota ÷ 500000 = 美元，end_time（秒）→ runsOutAt（毫秒）
  const subWin = result.windows.find((w) => w.name === "Pro");
  assert.ok(subWin);
  assert.equal(subWin.amount, 30);
  assert.equal(subWin.limit, 125);
  assert.equal(subWin.runsOutAt, 1798588800 * 1000);

  // 契约硬规则：amount 与 limit 必须成对；used 在 0-100
  for (const w of result.windows) {
    assert.equal(w.amount === undefined, w.limit === undefined);
    if (w.used !== undefined) assert.ok(w.used >= 0 && w.used <= 100);
  }
});

test("余额只来自钱包链路时（key 侧 401）仍返回读数，错误作为 warning 保留", async () => {
  installFetchRouter([
    ["https://crowllm.com/api/status", acct.status],
    ["https://crowllm.com/v1/dashboard/billing/subscription", { status: 401, body: { error: { message: "Invalid token" } } }],
    ["https://crowllm.com/v1/dashboard/billing/usage", { status: 401, body: { error: { message: "Invalid token" } } }],
    ["https://crowllm.com/api/user/self", acct.userSelf],
    ["https://crowllm.com/api/subscription/self", acct.subscriptionSelf],
    ["https://crowllm.com/api/subscription/plans", acct.subscriptionPlans],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "bad-key", sessionToken: "sess" }), {});
  assert.equal(typeof result.balance, "number");
  assert.ok(Array.isArray(result.windows) && result.windows.length > 0);
  assert.match(result.error ?? "", /Key 额度读数失败/);
});

test("全部上游 401（无读数）时 usage 抛错，不静默返回空壳", async () => {
  installFetchRouter([
    ["https://crowllm.com/api/status", acct.status],
    ["https://crowllm.com/v1/dashboard/billing/subscription", { status: 401, body: { error: { message: "Invalid token" } } }],
    ["https://crowllm.com/v1/dashboard/billing/usage", { status: 401, body: { error: { message: "Invalid token" } } }],
    ["https://crowllm.com/api/user/self", { status: 401, body: { success: false, message: "AUTH_UNAUTHORIZED" } }],
    ["https://crowllm.com/api/subscription/self", { status: 401, body: { success: false, message: "AUTH_UNAUTHORIZED" } }],
  ]);
  const hooks = await plugin({}, {});
  await assert.rejects(
    () => hooks.auth.usage(async () => ({ type: "api", key: "bad-key" }), {}),
    /CrowLLM 余额读数失败/,
  );
});

test("完全没有凭据时 usage 抛错并提示登录方式", async () => {
  installFetchRouter([["https://crowllm.com/api/status", acct.status]]);
  const hooks = await plugin({}, {});
  await assert.rejects(() => hooks.auth.usage(async () => ({}), {}), /没有可用凭据/);
});

// ── 2026-12-02 实测数值（test/account.fixtures.json 的 measured 段）─────────────
// 依据：crowllm-key-recon.md §2（活 key 实测 billing 三字段均为 100000000 占位值、
// total_usage 67.3304 与 /api/usage/token/ 的 total_used 336652 对账一致）、
// evidence-2026-12-02.md（会员页 Starter $25 / $0.7809 / 3% / 2027-01-02）。

const measuredRoutes = [
  ["https://crowllm.com/api/status", acct.status],
  ["https://crowllm.com/v1/dashboard/billing/subscription", acct.measured.billingSubscription],
  ["https://crowllm.com/v1/dashboard/billing/usage", acct.measured.billingUsage],
  ["https://crowllm.com/api/user/self", acct.measured.userSelf],
  ["https://crowllm.com/api/subscription/self", acct.measured.subscriptionSelf],
  ["https://crowllm.com/api/subscription/plans", acct.measured.subscriptionPlans],
];

test("实测数据 + 会话令牌：套餐窗口 limit=25 / amount=0.780944 / used=3% / 到期 2027-01-02", async () => {
  installFetchRouter(measuredRoutes);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "sk-live", sessionToken: "sess" }), {});

  const plan = result.windows.find((w) => w.name === "Starter");
  assert.ok(plan, "plan_id=24 必须由公开 plans 目录反查成 Starter");
  assert.equal(plan.limit, 25); // 12500000 / 500000
  assert.equal(plan.amount, 0.780944); // 390472 / 500000
  assert.equal(Math.round(plan.used), 3); // 会员页 "Credit used 3%"
  assert.equal(plan.runsOutAt, 1798831246 * 1000); // 2027-01-02
  assert.equal(new Date(plan.runsOutAt).toISOString().slice(0, 10), "2027-01-01"); // UTC 日
  assert.equal(result.plan, "Starter");
  assert.equal(result.until, 1798831246 * 1000);
});

test("实测数据 + 只有 key：不把 100000000 通报成额度，但保留真实已用量", async () => {
  installFetchRouter(measuredRoutes);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "sk-live" }), {});

  // 三字段同为占位值 → 不产出 limit/amount 额度窗口
  const keyWin = result.windows.find((w) => w.name === "Key 额度");
  assert.equal(keyWin, undefined, "占位值不许当成额度");

  // 已用量必须还在：total_usage 67.3304 ÷ 100 = $0.6733
  const used = result.windows.find((w) => w.name === "Key 已用");
  assert.ok(used, "没有分母时仍要给出真实已用量");
  assert.equal(used.display, "已用 $0.67");
  assert.match(used.display, /\$0\.67/);

  // 绝不出现 $100,000,000 这类假额度
  for (const w of result.windows) {
    assert.notEqual(w.limit, 100000000);
    assert.ok(!(w.limit > 1e6), `窗口 ${w.name} 的 limit=${w.limit} 是占位值`);
    assert.ok(!/100000000|1,000,000,000/.test(w.display ?? ""));
  }

  // 没有会话令牌时明确说明套餐读不到
  assert.ok(result.windows.some((w) => w.name === "套餐用量" && w.display === "需会话令牌"));
  assert.equal(result.plan, undefined);
});

test("total_usage 换算率：÷100 与 /api/usage/token/ 的 total_used/quota_per_unit 一致", async () => {
  installFetchRouter(measuredRoutes);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "sk-live" }), {});

  const used = result.windows.find((w) => w.name === "Key 已用");
  // 换算口径交叉验证：total_used 336652 × 100 ÷ 500000 = 67.3304 = total_usage
  const fromToken = acct.measured.tokenUsage.data.total_used / 500000; // = 0.673304 USD
  assert.equal(Math.round(fromToken * 1e6) / 1e6, 0.673304);
  // 插件报的已用量必须与这条独立口径吻合（不吸附在 67.33 上）
  assert.match(used.display, /\$0\.67/);
  assert.ok(fromToken > 0.6 && fromToken < 0.7);
});

test("非全占位的限额仍照常当额度用", async () => {
  installFetchRouter([
    ["https://crowllm.com/api/status", acct.status],
    ["https://crowllm.com/v1/dashboard/billing/subscription", {
      object: "billing_subscription",
      has_payment_method: true,
      soft_limit_usd: 100000000,
      hard_limit_usd: 100000000,
      system_hard_limit_usd: 42.5,
      access_until: 0,
    }],
    ["https://crowllm.com/v1/dashboard/billing/usage", { object: "list", total_usage: 500 }],
  ]);
  const hooks = await plugin({}, {});
  const result = await hooks.auth.usage(async () => ({ type: "api", key: "sk-live" }), {});

  const win = result.windows.find((w) => w.name === "Key 额度");
  assert.ok(win, "有一个真实值时必须产出额度窗口");
  assert.equal(win.limit, 42.5); // 占位值被排除，取真实值
  assert.equal(win.amount, 5); // 500 / 100
  assert.equal(win.balance, 37.5);
});

// 网关脚本宿主的兜底分支（script/host/provider.mjs:126）会把整个 inputs 塞进 metadata：
// 本插件没声明 authorize，所以真实落库形状是 { type, key, metadata: { key, sessionToken } }。
// 这条用例按该形状取凭据，防止再次出现「令牌已存但插件读不到」。
test("auth.usage 从网关实际落库的 metadata.sessionToken 读会话令牌", async () => {
  installFetchRouter([
    ["https://crowllm.com/api/status", acct.status],
    ["https://crowllm.com/v1/dashboard/billing/subscription", acct.billingSubscription],
    ["https://crowllm.com/v1/dashboard/billing/usage", acct.billingUsage],
    ["https://crowllm.com/api/user/self", acct.userSelf],
    ["https://crowllm.com/api/subscription/self", acct.subscriptionSelf],
    ["https://crowllm.com/api/subscription/plans", acct.subscriptionPlans],
  ]);
  const hooks = await plugin({}, {});
  const gatewaySecret = {
    type: "api",
    key: "test-key",
    metadata: { key: "test-key", sessionToken: "sess" },
  };
  const result = await hooks.auth.usage(async () => gatewaySecret, {});

  // 令牌读到了 → 钱包与套餐两条链路都会执行，套餐名从 plans 目录反查出来
  assert.equal(result.plan, "Pro");
  assert.equal(result.until, 1798588800 * 1000);
  assert.ok(result.windows.some((w) => w.name === "Pro"), "套餐窗口必须出现");
});
