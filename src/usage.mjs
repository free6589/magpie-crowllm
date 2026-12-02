// CrowLLM 账号态读数：余额 / 用量 / 到期。
//
// 两条独立链路（口径不同，不能混）：
//   sk- key（推理用）→ /v1/dashboard/billing/subscription + /usage
//     只能读「这一个 key 的额度条」；total_usage 是老 OpenAI 兼容「0.01 美元」口径（已 ×100）。
//   会话令牌（控制台访问令牌，可选）→ /api/user/self（钱包 quota）+ /api/subscription/self（套餐）
//     读「这个人 + 这份订阅」；套餐到期 end_time 在这里，key 查不到套餐。
//
// 返回宿主 auth.usage 契约要求的形状：balance 数字 + windows[]；
// 套餐到期必须写进 windows[].runsOutAt（宿主前端读 plan+until 生成的
// subscription.expiresAt 是哑的，字段错位见 README）。

import {
  CROWLLM_BASE,
  QUOTA_PER_UNIT_FALLBACK,
  fetchJson,
  finiteNumber,
  round6,
  toMillis,
  unwrapEnvelope,
} from "./http.mjs";

const clampPercent = (n) => Math.min(Math.max(n, 0), 100);

async function quotaPerUnit(signal) {
  try {
    const status = await fetchJson(`${CROWLLM_BASE}/api/status`, { signal, timeoutMs: 10000 });
    const value = finiteNumber(status?.data?.quota_per_unit);
    if (value !== undefined && value > 0) return value;
  } catch {
    // 公开端点，拿不到就用实测默认值，不让整次读数失败
  }
  return QUOTA_PER_UNIT_FALLBACK;
}

// 套餐名不在 /api/subscription/self 的行里（SubscriptionSummary 只有 subscription 快照），
// 需要用公开的 /api/subscription/plans 目录按 plan_id 反查 title。
async function planTitles(signal) {
  try {
    const body = await fetchJson(`${CROWLLM_BASE}/api/subscription/plans`, { signal, timeoutMs: 10000 });
    const list = Array.isArray(body?.data) ? body.data : [];
    const map = new Map();
    for (const item of list) {
      const plan = item?.plan ?? item;
      const id = finiteNumber(plan?.id);
      if (id !== undefined && typeof plan?.title === "string") map.set(id, plan.title);
    }
    return map;
  } catch {
    return new Map();
  }
}

// sk- key 链路：key 自身的额度条。limit 和 used 都拿到才产出窗口，避免只给一半。
async function keyWindow(key, signal) {
  const headers = { authorization: `Bearer ${key}` };
  const sub = await fetchJson(`${CROWLLM_BASE}/v1/dashboard/billing/subscription`, {
    headers,
    signal,
    timeoutMs: 12000,
  });
  const usage = await fetchJson(`${CROWLLM_BASE}/v1/dashboard/billing/usage`, {
    headers,
    signal,
    timeoutMs: 12000,
  });
  const limit = finiteNumber(sub?.hard_limit_usd) ?? finiteNumber(sub?.soft_limit_usd);
  const used = finiteNumber(usage?.total_usage);
  if (limit === undefined || used === undefined) return null;

  const usedUsd = used / 100; // total_usage 已 ×100（0.01 美元口径）
  const remaining = Math.max(limit - usedUsd, 0);
  const keyExpiry = toMillis(sub?.access_until);
  const window = {
    name: "Key 额度",
    unit: "USD",
    limit: round6(limit),
    amount: round6(usedUsd),
    balance: round6(remaining),
    used: limit > 0 ? clampPercent((usedUsd / limit) * 100) : undefined,
    ...(keyExpiry
      ? { runsOutAt: keyExpiry, runsOut: round6(remaining), aside: "Key 自身有效期，非套餐到期" }
      : {}),
  };
  return { window, balance: remaining };
}

// 会话令牌链路：钱包余额 + 活跃套餐。
async function sessionReadings(sessionToken, perUnit, signal) {
  const headers = { authorization: `Bearer ${sessionToken}` };
  const out = { windows: [], balance: undefined, user: undefined, plan: undefined, until: undefined, errors: [] };

  try {
    const self = unwrapEnvelope(
      await fetchJson(`${CROWLLM_BASE}/api/user/self`, { headers, signal, timeoutMs: 12000 }),
    );
    const quota = finiteNumber(self?.quota);
    if (quota !== undefined) {
      const wallet = round6(quota / perUnit);
      out.balance = wallet;
      out.windows.push({ name: "钱包余额", unit: "USD", balance: wallet });
      const name =
        (typeof self?.display_name === "string" && self.display_name) ||
        (typeof self?.username === "string" && self.username) ||
        undefined;
      if (name) out.user = name;
    }
  } catch (e) {
    out.errors.push(`钱包读数失败：${e.message}`);
  }

  try {
    const body = unwrapEnvelope(
      await fetchJson(`${CROWLLM_BASE}/api/subscription/self`, { headers, signal, timeoutMs: 12000 }),
    );
    const list = Array.isArray(body?.subscriptions) ? body.subscriptions : [];
    const plans = await planTitles(signal);
    for (const item of list) {
      const sub = item?.subscription ?? item;
      if (typeof sub?.status === "string" && sub.status !== "active") continue;
      const total = finiteNumber(sub?.amount_total);
      const usedQ = finiteNumber(sub?.amount_used);
      const end = toMillis(sub?.end_time);
      if (total === undefined && usedQ === undefined) continue;

      const title = plans.get(sub?.plan_id) ?? "套餐";
      const totalUsd = total !== undefined ? total / perUnit : undefined;
      const usedUsd = usedQ !== undefined ? usedQ / perUnit : undefined;
      const remaining =
        totalUsd !== undefined && usedUsd !== undefined ? Math.max(totalUsd - usedUsd, 0) : undefined;

      out.windows.push({
        name: title,
        unit: "USD",
        ...(totalUsd !== undefined && usedUsd !== undefined
          ? { limit: round6(totalUsd), amount: round6(usedUsd) }
          : {}),
        ...(remaining !== undefined ? { balance: round6(remaining) } : {}),
        ...(totalUsd > 0 && usedUsd !== undefined
          ? { used: clampPercent((usedUsd / totalUsd) * 100) }
          : {}),
        ...(end ? { runsOutAt: end, runsOut: remaining !== undefined ? round6(remaining) : undefined } : {}),
      });
      if (out.plan === undefined && title !== "套餐") out.plan = title;
      if (out.until === undefined && end) out.until = end;
    }
  } catch (e) {
    out.errors.push(`套餐读数失败：${e.message}`);
  }

  return out;
}

export async function accountUsage(getAuth, info, { signal } = {}) {
  const auth = typeof getAuth === "function" ? await getAuth() : (getAuth ?? {});
  // 密钥只来自用户输入（登录表单落库的凭据）或环境变量，代码里没有任何默认值。
  const key =
    typeof auth?.key === "string" && auth.key.length > 0 ? auth.key : process.env.CROWLLM_API_KEY || "";
  const sessionToken =
    typeof auth?.sessionToken === "string" && auth.sessionToken.length > 0
      ? auth.sessionToken
      : process.env.CROWLLM_SESSION_TOKEN || "";

  const errors = [];
  const windows = [];
  let balance;
  let plan;
  let until;
  let user;

  const perUnit = await quotaPerUnit(signal);

  if (key) {
    try {
      const r = await keyWindow(key, signal);
      if (r) {
        windows.push(r.window);
        if (r.balance !== undefined) balance = r.balance;
      }
    } catch (e) {
      errors.push(`Key 额度读数失败：${e.message}`);
    }
  }

  if (sessionToken) {
    const s = await sessionReadings(sessionToken, perUnit, signal);
    windows.push(...s.windows);
    errors.push(...s.errors);
    if (balance === undefined && s.balance !== undefined) balance = s.balance;
    if (plan === undefined) plan = s.plan;
    if (until === undefined) until = s.until;
    if (user === undefined) user = s.user;
  }

  if (balance === undefined) {
    balance = windows.find((w) => typeof w.balance === "number")?.balance;
  }

  if (windows.length === 0 && balance === undefined) {
    const why =
      errors.length > 0
        ? errors.join("；")
        : key || sessionToken
          ? "上游未返回任何读数"
          : "没有可用凭据：请用「API Key」或「API Key + 会话令牌」登录方式添加账号";
    throw new Error(`CrowLLM 余额读数失败：${why}`);
  }

  return {
    balance,
    unit: "USD",
    ...(plan ? { plan } : {}),
    ...(until ? { until } : {}),
    ...(user ? { user } : {}),
    windows,
    ...(plan ? { renew: "CrowLLM 套餐 quota_reset_period=never：到期后剩余额度不重置，需续购。" } : {}),
    ...(errors.length > 0 ? { error: errors.join("；") } : {}),
  };
}
