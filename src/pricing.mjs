// /api/pricing → 网关模型字典。纯转换函数，不做任何网络请求。
//
// 价格换算口径（约束，勿改）：
//   model_ratio 1 = $2 / 1M tokens（new-api 基准价），即挂牌 $/1M = ratio × 2；
//   输入   = model_ratio × 2；
//   输出   = model_ratio × completion_ratio × 2；
//   缓存读 = model_ratio × cache_ratio × 2（行内缺 cache_ratio 时不给 cache_read，不当 0）；
//   group_ratio：/api/pricing 顶层 group_ratio 实测全组为 1（{"free":1,"pro":1}），
//   换算按 1 计、不再乘组倍率。上游若引入非 1 组倍率，需要按 enable_groups 展开成多条价格。
//
//   **套餐折扣**：以上是**挂牌价**，本站卖的是 5 倍套餐（充 $5 到账 $25），
//   实付 = 挂牌 ÷ PLAN_DISCOUNT。对外报的是实付价 —— 用户想知道的是自己实际花了多少，
//   报挂牌会让每个模型都贵 5 倍。对账依据（2026-12-06 实测，monitor_crowllm.py 同口径）：
//     ratio 0.025   → 挂牌 in 0.0500 → 实付 0.0100
//     ratio 0.0175  → 挂牌 in 0.0350 → 实付 0.0070
//   crowllm.db 的 input_listed / input_eff 两列就是这个关系，逐行 ratio 一致。

import { finiteNumber } from "./http.mjs";

const USD_PER_M_PER_RATIO = 2;
const GROUP_RATIO = 1;
// 套餐 5 倍：充 $5 到账 $25，所以实付 = 挂牌 ÷ 5。
const PLAN_DISCOUNT = 5;

// 单价精度必须比金额高：这里是 $/1M token，最便宜的模型已到 1.4e-5，缓存价再乘一次
// cache_ratio（实测最小 2.8e-6，离 1e-6 只有 2.8 倍余量）。用 round6 会把再便宜一档的
// 缓存价直接抹成 0，等于把收费项显示成免费。金额（余额、用量）仍用 round6。
const roundPrice = (n) => Math.round(n * 1e12) / 1e12;

function nonNegativeNumber(value) {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function factsFor(pricing, name) {
  const entry = pricing?.official_pricing?.[name];
  return entry && typeof entry === "object" ? (entry.facts ?? null) : null;
}

function inputModalities(facts) {
  const list = Array.isArray(facts?.input_modalities)
    ? facts.input_modalities.filter((m) => typeof m === "string" && m.length > 0)
    : [];
  return list.length > 0 ? list : ["text"];
}

function perTokenCost(row) {
  const ratio = nonNegativeNumber(row.model_ratio);
  if (ratio === undefined) return null;

  // completion_ratio 缺失按 1（输出与输入同价），但显式给出的非法/负值不能伪装成默认价格。
  const completion =
    row.completion_ratio === undefined || row.completion_ratio === null
      ? 1
      : nonNegativeNumber(row.completion_ratio);
  if (completion === undefined) return null;

  const cost = {
    input: roundPrice((ratio * USD_PER_M_PER_RATIO * GROUP_RATIO) / PLAN_DISCOUNT),
    output: roundPrice((ratio * completion * USD_PER_M_PER_RATIO * GROUP_RATIO) / PLAN_DISCOUNT),
  };
  const cache =
    row.cache_ratio === undefined || row.cache_ratio === null
      ? undefined
      : nonNegativeNumber(row.cache_ratio);
  if (cache !== undefined) {
    cost.cache_read = roundPrice((ratio * cache * USD_PER_M_PER_RATIO * GROUP_RATIO) / PLAN_DISCOUNT);
  }
  return cost;
}

// 返回 { model_name: { id, name, limit, modalities, cost, ... } }。
// 同名行按 last_updated 保留最新一行（上游在同一 pricing_version 下会动态增删行）。
export function modelsFromPricing(pricing) {
  const rows = Array.isArray(pricing?.data) ? pricing.data : [];
  const models = Object.create(null);
  const lastSeen = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const name = row.model_name;
    if (typeof name !== "string" || name.length === 0) continue;
    const updated = finiteNumber(row.last_updated) ?? 0;
    const prev = lastSeen.get(name);
    if (prev !== undefined && updated <= prev) continue;
    lastSeen.set(name, updated);

    const facts = factsFor(pricing, name);
    // 只接受协议明确支持的 quota_type。未知值不能错误归类成按次计价。
    const quotaType = finiteNumber(row.quota_type);
    const perCall = quotaType === 1;
    const perToken = quotaType === 0;
    const perCallPrice = perCall ? nonNegativeNumber(row.model_price) : undefined;

    models[name] = {
      id: name,
      name,
      ...(typeof row.vendor_name === "string" && row.vendor_name ? { vendor: row.vendor_name } : {}),
      ...(typeof facts?.knowledge === "string" && facts.knowledge ? { knowledge: facts.knowledge } : {}),
      attachment: facts?.attachment === true,
      reasoning: facts?.reasoning === true,
      tool_call: facts?.tool_call === true,
      structured_output: facts?.structured_output === true,
      limit: {
        context: nonNegativeNumber(facts?.context) ?? 0,
        output: nonNegativeNumber(facts?.output) ?? 0,
      },
      modalities: {
        input: inputModalities(facts),
        output: ["text"],
      },
      cost: perToken ? perTokenCost(row) : null,
      pricing: perCall
        ? {
            type: "per_call",
            groupRatio: GROUP_RATIO,
            ...(perCallPrice !== undefined ? { usdPerCall: perCallPrice } : {}),
          }
        : perToken
          ? { type: "per_token", groupRatio: GROUP_RATIO }
          : { type: "unknown", groupRatio: GROUP_RATIO },
    };
  }
  return models;
}
