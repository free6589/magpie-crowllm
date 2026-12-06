// CrowLLM 账号态读数：余额 / 用量 / 到期。
//
// 两条独立链路（口径不同，不能混）：
//   sk- key（推理用）→ /v1/dashboard/billing/subscription + /usage
//     只能读「这一个 key 的额度条」；total_usage 是老 [OI] 兼容「美分」口径（0.01 美元，÷100 才是美元）。
//   会话令牌（控制台访问令牌，可选）→ /api/user/self（钱包 quota）+ /api/subscription/self（套餐）
//     读「这个人 + 这份订阅」；套餐到期 end_time 在这里，key 查不到套餐。
//
// 返回宿主 auth.usage 契约要求的形状：balance 数字 + windows[]；
// 套餐到期必须写进 windows[].runsOutAt（宿主前端读 plan+until 生成的
// subscription.expiresAt 是哑的，字段错位见 README）。
//
// 会话续期：控制台 access token 只有 15 分钟（服务端 AccessTokenTTL），所以这里在读之前
// 先过一遍 ensureSession —— 临近过期就用 new_api_refresh 换新的，并把轮转出来的新值写回账号。
// 换不到且是「已吊销」时，窗口给出明确文案而不是静默降级成「需会话令牌」。

import {
  CROWLLM_BASE,
  QUOTA_PER_UNIT_FALLBACK,
  fetchJson,
  finiteNumber,
  round6,
  toMillis,
  unwrapEnvelope,
} from "./http.mjs";
import { ensureSession, readSession } from "./session.mjs";

const clampPercent = (n) => Math.min(Math.max(n, 0), 100);
const round2Text = (n) => String(Math.round(n * 100) / 100);

function rethrowIfAborted(signal, error) {
  if (signal?.aborted) throw signal.reason ?? error;
}

const REVOKED_TEXT = "已吊销：请重新登录 CrowLLM 并更新 new_api_refresh";

// /v1/dashboard/billing/subscription 的三个限额字段在本站恒为 100000000：
// 2026-12-02 活 key 实测 soft/hard/system_hard 全是这个数（crowllm-key-recon.md §2.1）。
// 站上最贵套餐是 Max $50/月（crowllm-api-contract.md:121），1 亿 USD 不可能是额度，只能是占位值。
// 三值同为占位值时判「没有额度分母」，否则账号页会显示 $100,000,000 的假总额。
const PLACEHOLDER_LIMIT_USD = 100000000;

async function quotaPerUnit(signal) {
  try {
    const status = await fetchJson(`${CROWLLM_BASE}/api/status`, { signal, timeoutMs: 10000 });
    const value = finiteNumber(status?.data?.quota_per_unit);
    if (value !== undefined && value > 0) return value;
  } catch (e) {
    rethrowIfAborted(signal, e);
  }
  return QUOTA_PER_UNIT_FALLBACK;
}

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
  } catch (e) {
    rethrowIfAborted(signal, e);
    return new Map();
  }
}

function keyLimitUsd(sub) {
  const present = [
    finiteNumber(sub?.hard_limit_usd),
    finiteNumber(sub?.soft_limit_usd),
    finiteNumber(sub?.system_hard_limit_usd),
  ].filter((v) => v !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 3 && present.every((v) => v === PLACEHOLDER_LIMIT_USD)) return undefined;
  const usable = present.filter((v) => v !== PLACEHOLDER_LIMIT_USD);
  return usable.length > 0 ? Math.max(...usable) : undefined;
}

async function keyReadings(key, signal) {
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
  const totalUsage = finiteNumber(usage?.total_usage);
  if (totalUsage === undefined || totalUsage < 0) {
    throw new Error("API Key 用量响应中的 total_usage 缺失或为负数");
  }

  // total_usage 是 0.01 美元口径：上游按 total_used（quota）× 100 ÷ quota_per_unit 生成。
  // 实测对账（crowllm-key-recon.md §3.1，同一时刻取数）：total_used 336652 →
  // 336652 × 100 ÷ 500000 = 67.3304 = total_usage 实测值；÷100 = $0.6733。
  // 直接当美元读会大 100 倍（$67.33），与套餐已用 $0.78、钱包 used_quota 都对不上。
  const usedUsd = totalUsage / 100;
  const limit = keyLimitUsd(sub);
  const keyExpiry = toMillis(sub?.access_until);

  if (limit === undefined) {
    return {
      windows: [
        {
          name: "Key 已用",
          unit: "USD",
          display: `已用 $${round2Text(usedUsd)}`,
          aside: true,
          ...(keyExpiry ? { runsOutAt: keyExpiry } : {}),
        },
      ],
      balance: undefined,
    };
  }

  const remaining = Math.max(limit - usedUsd, 0);
  return {
    windows: [
      {
        name: "Key 额度",
        unit: "USD",
        limit: round6(limit),
        amount: round6(usedUsd),
        balance: round6(remaining),
        used: limit > 0 ? clampPercent((usedUsd / limit) * 100) : undefined,
        ...(keyExpiry ? { runsOutAt: keyExpiry } : {}),
      },
    ],
    balance: remaining,
  };
}

const AUTH_CODES = new Set([
  "AUTH_UNAUTHORIZED",
  "AUTH_TOKEN_EXPIRED",
  "AUTH_SESSION_REVOKED",
  "AUTH_SESSION_REQUIRED",
  "AUTH_SESSION_MISMATCH",
]);

function isAuthFailure(e) {
  if (e?.status === 401 || e?.status === 403) return true;
  return typeof e?.code === "string" && AUTH_CODES.has(e.code);
}

async function sessionReadings(sessionToken, perUnit, signal) {
  const headers = { authorization: `Bearer ${sessionToken}` };
  const out = {
    windows: [],
    balance: undefined,
    user: undefined,
    plan: undefined,
    until: undefined,
    errors: [],
    authError: undefined,
    revoked: false,
  };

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
    rethrowIfAborted(signal, e);
    out.errors.push(`钱包读数失败：${e.message}`);
    if (isAuthFailure(e)) out.authError = e;
    if (e?.code === "AUTH_SESSION_REVOKED") out.revoked = true;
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
    rethrowIfAborted(signal, e);
    out.errors.push(`套餐读数失败：${e.message}`);
    if (isAuthFailure(e)) out.authError ??= e;
    if (e?.code === "AUTH_SESSION_REVOKED") out.revoked = true;
  }

  return out;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

export async function accountUsage(getAuth, info, { signal, client, providerId, now, retryDelayMs } = {}) {
  const auth = typeof getAuth === "function" ? await getAuth() : (getAuth ?? {});
  const key = firstString(auth?.key, process.env.CROWLLM_API_KEY);

  let session = readSession(auth);
  let secret = auth;
  let sessionNote;
  let revoked = false;

  if (session.refresh) {
    const ensured = await ensureSession(secret, {
      client,
      providerId,
      signal,
      now,
      retryDelayMs,
      refreshOptions: { signal },
    });
    if (ensured.access) session = { ...session, access: ensured.access };
    if (ensured.secret) secret = ensured.secret;
    if (ensured.revoked) revoked = true;
    if (ensured.error) sessionNote = ensured.error;
  }

  const errors = [];
  const windows = [];
  let balance;
  let keyBalance;
  let plan;
  let until;
  let user;

  const perUnit = await quotaPerUnit(signal);

  let keyRead = false;
  if (key) {
    try {
      const r = await keyReadings(key, signal);
      if (r) {
        windows.push(...r.windows);
        keyRead = true;
        if (r.balance !== undefined) keyBalance = r.balance;
      }
    } catch (e) {
      rethrowIfAborted(signal, e);
      errors.push(`Key 额度读数失败：${e.message}`);
    }
  }

  if (session.access) {
    let s = await sessionReadings(session.access, perUnit, signal);
    if (s.authError && session.refresh && !revoked && !s.revoked) {
      const forced = await ensureSession(secret, {
        client,
        providerId,
        signal,
        now,
        retryDelayMs,
        force: true,
        refreshOptions: { signal },
      });
      if (forced.revoked) revoked = true;
      if (forced.error) sessionNote = forced.error;
      if (forced.secret) secret = forced.secret;
      if (forced.access && forced.access !== session.access) {
        session = { ...session, access: forced.access };
        s = await sessionReadings(session.access, perUnit, signal);
      }
    }
    if (s.revoked) revoked = true;
    windows.push(...s.windows);
    errors.push(...s.errors);
    // 有会话令牌时，顶层 balance 表示用户钱包；Key 自身额度保留在独立窗口。
    if (s.balance !== undefined) balance = s.balance;
    if (plan === undefined) plan = s.plan;
    if (until === undefined) until = s.until;
    if (user === undefined) user = s.user;
  } else if (keyRead) {
    windows.push({ name: "套餐用量", unit: "USD", display: "需会话令牌", aside: true });
  }

  if (revoked) {
    windows.push({ name: "会话令牌", display: REVOKED_TEXT, aside: true });
    if (sessionNote === undefined) sessionNote = REVOKED_TEXT;
  }
  if (sessionNote) errors.push(sessionNote);

  if (balance === undefined) balance = keyBalance;
  if (balance === undefined) {
    balance = windows.find((w) => typeof w.balance === "number")?.balance;
  }

  if (windows.length === 0 && balance === undefined) {
    const why =
      errors.length > 0
        ? errors.join("；")
        : key || session.access
          ? "上游未返回任何读数"
          : "没有可用凭据：请用「API Key」或「API Key + 会话令牌」登录方式添加账号";
    throw new Error(`CrowLLM 余额读数失败：${why}`);
  }

  // 宿主公开到期字段（EXPIRY_KEYS）只认 expiresAt：账号页「有效期」读的就是它。
  // 账号行上原有的 expiresAt 是登录那一刻写下的会话到期（30 天），套餐到期从来没进过账号，
  // 于是有效期比真实套餐晚了好几天。这里把读到的套餐 end_time 交出去，让宿主覆盖。
  // 套餐读不到（没会话令牌、上游报错、订阅里没有 active 套餐）时才退回会话到期：
  // 那是手上唯一确知的到期，比留一个更早写下的旧值诚实。不接受两者取 min ——
  // 套餐可读时 min 会把已经过期的套餐到期写回去，那不是「更快到期」，是错。
  const sessionExpiresAt = auth?.sessionExpiresAt ?? session.sessionExpires;
  const expiresAt = until ?? sessionExpiresAt;

  return {
    balance,
    unit: "USD",
    ...(plan ? { plan } : {}),
    ...(until ? { until } : {}),
    ...(user ? { user } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    windows,
    ...(plan ? { renew: "CrowLLM 套餐 quota_reset_period=never：到期后剩余额度不重置，需续购。" } : {}),
    ...(errors.length > 0 ? { error: errors.join("；") } : {}),
  };
}
