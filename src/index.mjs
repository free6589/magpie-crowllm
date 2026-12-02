// magpie-crowllm 入口：CrowLLM（crowllm.com）的 magpie / OpenCode / agent2api 脚本插件。
// 导出工厂函数；模块顶层零副作用（不 fetch、不读环境、不起定时器）。

import { CROWLLM_API_BASE, CROWLLM_BASE, fetchJson } from "./http.mjs";
import { modelsFromPricing } from "./pricing.mjs";
import { accountUsage } from "./usage.mjs";

// provider id 规则：^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$，不得以 custom- 开头。
const PROVIDER_ID = "crowllm";

// 内联 SVG 图标（宿主只收 data:image/… 或 https://…，≤3MB）。
const ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
      `<rect width="32" height="32" rx="7" fill="#101418"/>` +
      `<text x="16" y="21.5" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="#7dd3fc" text-anchor="middle">Cr</text>` +
      `</svg>`,
  );

export default async function magpieCrowllmPlugin(input, options = {}) {
  return {
    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      // api key 不会自动轮换，关闭续期巡检（capabilities.refresh=false）
      keepAlive: false,
      methods: [
        {
          type: "api",
          label: "API Key",
          prompts: [{ key: "key", type: "password", label: "API Key（sk-…）", secret: true }],
        },
        {
          type: "api",
          label: "API Key + 会话令牌",
          prompts: [
            { key: "key", type: "password", label: "API Key（sk-…）", secret: true },
            {
              key: "sessionToken",
              type: "password",
              label: "控制台会话令牌（可选，用于余额/套餐到期读数）",
              secret: true,
              optional: true,
            },
          ],
        },
      ],
      // loader 返回值与 config.options 合并成每次请求的 options（契约 §3.1）
      async loader(getAuth) {
        const auth = typeof getAuth === "function" ? await getAuth() : (getAuth ?? {});
        return {
          baseURL: CROWLLM_API_BASE,
          apiKey: auth?.key,
          headers: {},
        };
      },
      async usage(getAuth, info) {
        return accountUsage(getAuth, info, { signal: info?.signal });
      },
    },
    provider: {
      id: PROVIDER_ID, // 必须与 auth.provider 相同，宿主才把这块当声明用
      npm: "@ai-sdk/openai-compatible", // chat completions 协议
      api: CROWLLM_API_BASE,
      async models(info, { signal } = {}) {
        const pricing = await fetchJson(`${CROWLLM_BASE}/api/pricing`, { signal, timeoutMs: 18000 });
        return modelsFromPricing(pricing);
      },
    },
  };
}
