// 折后价口径的回归测试：cost 必须是官网 /models 上那个数，不是划线原价。
//
// 期望值来源（两个独立出处，都不是本站自己推的）：
//   1. https://crowllm.com/models 渲染出的模型卡片，2026-12-06 实测抓取；
//   2. 站点前端换算函数 u(e,t,r){ let i = 2*e.model_ratio*r; input→i,
//      output→i*completion_ratio, cache→i*cache_ratio }（async chunk 1768）。
//
// /api/pricing 的两份 ratio 差一个逐模型不同的折扣：
//   data[].model_ratio            → 实售价（折后）
//   official_pricing[].model_ratio → 划线原价（折前）
// 比值实测从 1.00x 到 100x 都有，所以这里既钉住单模型三值，也钉住"不能统一除常数"。

import test from "node:test";
import assert from "node:assert/strict";

import { modelsFromPricing } from "../src/pricing.mjs";

// 逐字取自 https://crowllm.com/models 卡片渲染结果（2026-12-06）。
// 比值一栏是 official/data，用来说明这不是一个常数。
const SITE_CASES = [
  {
    name: "deepseek-ai/deepseek-v4.1-flash",
    row: { quota_type: 0, model_ratio: 0.0015, completion_ratio: 4, cache_ratio: 0.1 },
    official: { model_ratio: 0.15, completion_ratio: 4, cache_ratio: 0.1 },
    ratio: 100,
    site: { input: 0.003, output: 0.012, cache_read: 0.0003 },
  },
  {
    name: "deepseek-v4.1-flash",
    row: { quota_type: 0, model_ratio: 0.11, completion_ratio: 4.045454545455, cache_ratio: 0.025 },
    official: { model_ratio: 0.15, completion_ratio: 4, cache_ratio: 0.02 },
    ratio: 1.36,
    site: { input: 0.22, output: 0.89, cache_read: 0.0055 },
  },
  {
    name: "hy4-flash",
    row: { quota_type: 0, model_ratio: 0.0175, completion_ratio: 4.014285714286, cache_ratio: 0.042857142857 },
    official: { model_ratio: 0.035, completion_ratio: 4.014286, cache_ratio: 0.042857 },
    ratio: 2,
    site: { input: 0.035, output: 0.1405, cache_read: 0.0015 },
  },
  {
    name: "gemini-3.8-flash",
    row: { quota_type: 0, model_ratio: 0.375, completion_ratio: 5, cache_ratio: 0.133333333333 },
    official: { model_ratio: 0.375, completion_ratio: 5, cache_ratio: 0.133333 },
    ratio: 1,
    site: { input: 0.75, output: 3.75, cache_read: 0.1 },
  },
];

function build(cases) {
  return modelsFromPricing({
    data: cases.map((c) => ({ model_name: c.name, ...c.row })),
    official_pricing: Object.fromEntries(
      cases.map((c) => [c.name, { ...c.official, facts: { context: 128000, output: 8192 } }]),
    ),
  });
}

test("flash 三值与官网逐位一致：0.003 / 0.012 / 0.0003", () => {
  const models = build(SITE_CASES);
  assert.deepEqual(models["deepseek-ai/deepseek-v4.1-flash"].cost, {
    input: 0.003,
    output: 0.012,
    cache_read: 0.0003,
  });
});

test("多档折扣抽查：每一档都等于官网渲染价", () => {
  const models = build(SITE_CASES);
  for (const c of SITE_CASES) {
    assert.deepEqual(models[c.name].cost, c.site, `${c.name} 与官网卡片不一致`);
  }
});

test("不能用统一常数从 official_pricing 折算：每档的隐含除数都不同", () => {
  // 反证思路：假设有人想回退成"拿 official_pricing.model_ratio ÷ K"。
  // 要复原官网价，K 就必须等于 official/data —— 让 K 逐档算出来，必须彼此不同。
  const divisors = SITE_CASES.map((c) => c.official.model_ratio / c.row.model_ratio);
  const uniq = new Set(divisors.map((v) => v.toFixed(6)));
  assert.equal(uniq.size, SITE_CASES.length, `隐含除数不该相同：${divisors.join(",")}`);
  // 跨度覆盖 1x 到 100x：任何单一常数都会让至少一档错
  assert.ok(Math.min(...divisors) === 1, `应有一档无折扣：${divisors.join(",")}`);
  assert.ok(Math.max(...divisors) === 100, `应有一档 100 倍折扣：${divisors.join(",")}`);
});

test("cost 取 data.model_ratio，不取 official_pricing 的划线原价", () => {
  const models = build(SITE_CASES);
  // 只在真的有折扣的档位上验：1x 那一档两个字段本来就相等，验不出方向。
  for (const c of SITE_CASES.filter((x) => x.ratio !== 1)) {
    const cost = models[c.name].cost;
    // 若误用 official_pricing，flash 会变成 0.3 / 1.2 / 0.03，贵 100 倍
    const wrong = {
      input: c.official.model_ratio * 2,
      output: c.official.model_ratio * c.official.completion_ratio * 2,
    };
    assert.notEqual(cost.input, wrong.input, `${c.name} 的 input 落到了划线原价上`);
    assert.notEqual(cost.output, wrong.output, `${c.name} 的 output 落到了划线原价上`);
  }

  const flash = models["deepseek-ai/deepseek-v4.1-flash"].cost;
  assert.equal(flash.input, 0.003);
  assert.notEqual(flash.input, 0.3);
});

test("official_pricing 只供 facts，改它不该动价", () => {
  const name = "deepseek-ai/deepseek-v4.1-flash";
  const row = SITE_CASES[0].row;
  const base = modelsFromPricing({ data: [{ model_name: name, ...row }] });
  const withOfficial = modelsFromPricing({
    data: [{ model_name: name, ...row }],
    official_pricing: { [name]: { model_ratio: 9.9, completion_ratio: 9, cache_ratio: 9 } },
  });
  assert.deepEqual(withOfficial[name].cost, base[name].cost, "official_pricing 混进了价格算式");
  // 但它确实提供了 facts
  assert.equal(withOfficial[name].limit.context, 0, "未给 facts 时 limit 归 0");
});