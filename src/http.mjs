// CrowLLM 站点常量与带超时/取消的 JSON 取数工具。
// 本模块顶层零副作用：不发请求、不起定时器，一切发生在函数体内。

export const CROWLLM_BASE = "https://crowllm.com";
export const CROWLLM_API_BASE = `${CROWLLM_BASE}/v1`;

// quota_per_unit：quota ÷ 该值 = 展示货币（本站 quota_display_type=USD）。
// 默认值取自 2026-12-02 匿名实测 /api/status（见 README「依据」），运行时会用在线值覆盖。
export const QUOTA_PER_UNIT_FALLBACK = 500000;

export function finiteNumber(value) {
  let n = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    n = Number(trimmed);
  }
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

// 上游时间戳可能是秒也可能是毫秒：秒级量级 < 1e12。
export function toMillis(value) {
  const n = finiteNumber(value);
  if (n === undefined || n <= 0) return undefined;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

// 价格精度 6 位：ratio×2 的量级可到 1e-5（如 cache_read = 0.00075×0.02×2 = 0.00003），4 位会抹成 0
export function round6(n) {
  return Math.round(n * 1000000) / 1000000;
}

export async function fetchJson(url, { headers, signal, timeoutMs = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs);
  const relay = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw signal.reason ?? new Error("请求已取消");
    }
    signal.addEventListener("abort", relay, { once: true });
  }
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal, redirect: "follow" });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const detail = body?.error?.message ?? body?.message ?? text.slice(0, 200);
      const err = new Error(`HTTP ${res.status} ${url}：${detail}`);
      err.status = res.status;
      // new-api 的失败码在 body.code 里（如 AUTH_SESSION_REVOKED），
      // 调用方要靠它区分「需要重新登录」和「换个时间重试」。
      if (typeof body?.code === "string") err.code = body.code;
      err.body = body;
      throw err;
    }
    if (body === undefined) {
      throw new Error(`HTTP 200 ${url}：响应不是合法 JSON`);
    }
    return body;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", relay);
  }
}

// new-api 系管理面信封：{success, message, data}，业务失败常伴随 HTTP 200，必须拆包判断。
export function unwrapEnvelope(body, url) {
  if (body && typeof body === "object" && "success" in body) {
    if (body.success === false) {
      const err = new Error(`${url}：${body.message || "上游返回 success=false"}`);
      // HTTP 200 的业务错误同样携带认证/会话错误码。保留 code，供 usage
      // 区分过期、吊销和普通业务失败；否则调用方无法触发续期。
      if (typeof body.code === "string") err.code = body.code;
      throw err;
    }
    return body.data;
  }
  return body;
}
