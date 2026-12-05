// magpie-crowllm 入口：CrowLLM（crowllm.com）的 magpie / OpenCode / agent2api 脚本插件。
// 导出工厂函数；模块顶层零副作用（不 fetch、不读环境、不起定时器）。

import { CROWLLM_API_BASE, CROWLLM_BASE, fetchJson } from "./http.mjs";
import { modelsFromPricing } from "./pricing.mjs";
import { REFRESH_LEAD_MS } from "./refresh.mjs";
import { ensureSession } from "./session.mjs";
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

const REFRESH_PROMPT = {
  key: "refreshValue",
  type: "password",
  label: "new_api_refresh（可选，用于自动续期会话）",
  secret: true,
  optional: true,
};

export default async function magpieCrowllmPlugin(input, options = {}) {
  const client = input?.client;

  // 登录时先换一次：用户贴了 new_api_refresh 就直接拿到可用的 access token，
  // 不用等到第一次读用量。换失败不影响保存 —— 值还在，下次读用量时会再试。
  const exchange = async (inputs, { signal } = {}) => {
    const refreshValue = typeof inputs?.refreshValue === "string" ? inputs.refreshValue.trim() : "";
    if (!refreshValue) return undefined;
    const next = await ensureSession(
      { type: "api", key: inputs.key, metadata: { refreshValue } },
      { providerId: PROVIDER_ID, signal, retryDelayMs: 0, refreshOptions: { signal } },
    );
    return next.access ? next : undefined;
  };

  return {
    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      // 会轮转换新值，允许宿主参与续期巡检；api 型账号宿主不会主动调 refresh()，
      // 真正兜底的是 usage() 里的 ensureSession（见 README「会话续期」）。
      keepAlive: true,
      refreshLead: REFRESH_LEAD_MS,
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
            REFRESH_PROMPT,
          ],
          // 有 authorize 时宿主会用它生成落库凭据（provider.mjs:126），
          // 于是 metadata 里一次性带齐 key / refreshValue / sessionToken。
          async authorize(inputs, { signal } = {}) {
            const metadata = { key: inputs.key };
            if (inputs.sessionToken) metadata.sessionToken = inputs.sessionToken;
            if (inputs.refreshValue) metadata.refreshValue = inputs.refreshValue;
            const session = await exchange(inputs, { signal });
            if (session?.access) metadata.sessionToken = session.access;
            if (session?.refresh) metadata.refreshValue = session.refresh;
            if (session?.expires) metadata.sessionExpires = session.expires;
            // 到期给两个键：expiresAt 让宿主派生公开到期字段（账号页「有效期」），
            // expires 给 accounts.mjs:73 的保活逻辑。值都是会话到期（30 天），
            // 不是 metadata.sessionExpires 那枚 access 到期。服务端没报就不写：
            // 不能用 15 分钟的 access 到期顶替，那是误导。
            const expiresAt = session?.sessionExpires;
            return {
              type: "success",
              key: inputs.key,
              metadata,
              ...(expiresAt ? { expiresAt, expires: expiresAt } : {}),
            };
          },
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
      // 宿主驱动的续期（refresh() 只在 oauth 型账号上调用；api 型账号走 usage 里的自愈）。
      // 返回增量凭据，由宿主 merge 后重新落库（accounts.mjs:99-100）。
      async refresh(auth, { signal } = {}) {
        const ensured = await ensureSession(auth, {
          client,
          providerId: PROVIDER_ID,
          signal,
          force: true,
          retryDelayMs: 0,
          refreshOptions: { signal },
        });
        if (ensured.revoked) {
          throw Object.assign(
            new Error("CrowLLM 会话已吊销：请重新登录并更新 new_api_refresh"),
            { signIn: "expired" },
          );
        }
        if (!ensured.access) throw new Error(ensured.error ?? "CrowLLM 会话续期失败");
        // 已经把轮转后的值写回账号了（ensureSession 内部走 client.auth.set）；
        // 这里返回增量，供不支持 client 的宿主自己合并。
        // 顶层 expiresAt / expires 都给会话到期，access 到期留在插件写回的
        // metadata.sessionExpires 上。服务端没报会话到期就不给，不拿 access 到期顶替。
        const expiresAt = ensured.sessionExpires;
        return {
          access: ensured.access,
          ...(ensured.refresh ? { refresh: ensured.refresh } : {}),
          ...(expiresAt ? { expiresAt, expires: expiresAt } : {}),
        };
      },
      async usage(getAuth, info) {
        return accountUsage(getAuth, info, {
          signal: info?.signal,
          client,
          providerId: PROVIDER_ID,
        });
      },
    },
    provider: {
      id: PROVIDER_ID, // 必须与 auth.provider 相同，宿主才把这块当声明用
      name: "crowllm", // 网关显示的 provider / 插件名（缺省会退化成包名 magpie-crowllm）
      npm: "@ai-sdk/openai-compatible", // chat completions 协议
      api: CROWLLM_API_BASE,
      async models(info, { signal } = {}) {
        const pricing = await fetchJson(`${CROWLLM_BASE}/api/pricing`, { signal, timeoutMs: 18000 });
        return modelsFromPricing(pricing);
      },
    },
  };
}
