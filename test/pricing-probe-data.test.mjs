// 拿真实 /api/pricing 抓包（.probe/pricing-now.json）跑一遍口径，防止"测试自带期望值"
// 这种自证：这里的期望值来自 https://crowllm.com/models 实际渲染的卡片文本，
// 抓包本身只提供 ratio，不提供答案。
//
// 探针文件可能随抓包时间变化（模型上下架）。缺行时跳过该档并说明，而不是造一个值。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { modelsFromPricing } from "../src/pricing.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROBE = join(HERE, "..", "..", ".probe", "pricing-now.json");

function loadProbe() {
  try {
    return JSON.parse(readFileSync(PROBE, "utf8"));
  } catch {
    return null;
  }
}

// 期望值逐字取自 https://crowllm.com/models 卡片（2026-12-06 实抓 DOM）：
//   "deepseek-ai/deepseek-v4.1-flash" 卡片渲染 "$0.003" /M input、"$0.012" /M output
//   "deepseek-v4.1-flash"             "$0.22"  / "$0.89"
//   "hy4-flash"                       "$0.035" / "$0.1405"
//   "gemini-3.8-flash"                "$0.75"  / "$3.75"
const SITE = [
  ["deepseek-ai/deepseek-v4.1-flash", 0.003, 0.012, 0.0003],
  ["deepseek-v4.1-flash", 0.22, 0.89, null],
  ["hy4-flash", 0.035, 0.1405, null],
  ["gemini-3.8-flash", 0.75, 3.75, null],
];

test("真实抓包 × 已实现口径 = 官网卡片价（不是测试自己算出来的）", (t) => {
  const pricing = loadProbe();
  if (!pricing) {
    t.skip(`没有抓包文件 ${PROBE}，跳过（不伪造期望值）`);
    return;
  }
  const models = modelsFromPricing(pricing);
  const checked = [];
  for (const [name, input, output, cache] of SITE) {
    if (!models[name]) continue;
    const cost = models[name].cost;
    assert.equal(cost.input, input, `${name} input 与官网卡片不符（got ${cost.input}）`);
    assert.equal(cost.output, output, `${name} output 与官网卡片不符（got ${cost.output}）`);
    if (cache !== null) {
      assert.equal(cost.cache_read, cache, `${name} cache_read 与官网卡片不符（got ${cost.cache_read}）`);
    }
    checked.push(name);
  }
  // 抓包换了版本就把档位全换掉时，这个测试会静默变空——所以要求至少验到一档。
  assert.ok(checked.length > 0, "抓包里一档可比模型都没有，测试已经空转");
});

test("真实抓包：official_pricing 的划线原价不得进入 cost", (t) => {
  const pricing = loadProbe();
  if (!pricing?.official_pricing) {
    t.skip("抓包缺 official_pricing，跳过");
    return;
  }
  const models = modelsFromPricing(pricing);
  const official = pricing.official_pricing;
  let compared = 0;
  for (const row of pricing.data ?? []) {
    const name = row?.model_name;
    const off = official[name];
    if (!off || typeof off.model_ratio !== "number" || typeof row.model_ratio !== "number") continue;
    if (off.model_ratio === row.model_ratio) continue; // 无折扣档验不出方向
    const cost = models[name]?.cost;
    if (!cost) continue;
    assert.notEqual(cost.input, off.model_ratio * 2, `${name} 的 input 落到了划线原价上`);
    compared += 1;
  }
  assert.ok(compared > 0, "抓包里没有一档带折扣的模型，方向性验证空转");
});

test("真实抓包：折扣档位多到不可能用单一常数折算", (t) => {
  const pricing = loadProbe();
  if (!pricing?.official_pricing) {
    t.skip("抓包缺 official_pricing，跳过");
    return;
  }
  const official = pricing.official_pricing;
  const divisors = [];
  for (const row of pricing.data ?? []) {
    const off = official[row?.model_name];
    const d = row?.model_ratio;
    if (!off || typeof off.model_ratio !== "number" || typeof d !== "number" || d === 0) continue;
    divisors.push(off.model_ratio / d);
  }
  assert.ok(divisors.length >= 10, `可比样本太少（${divisors.length}），不足以证明`);
  const distinct = new Set(divisors.map((v) => v.toFixed(6)));
  assert.ok(distinct.size >= 3, `折扣档位只有 ${distinct.size} 种，单一常数的反证不成立`);
  // 跨度必须真的跨开：只要最大与最小不同，任何常数都会让一端错。
  assert.notEqual(Math.min(...divisors), Math.max(...divisors), "最大最小折扣相同，常数可能成立");
});
