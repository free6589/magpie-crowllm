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

// 把读到的套餐到期写回账号。
//
// 为什么不能只在 usage() 的返回值里给一个数：宿主公开视图的到期字段是
// account_store/plugin_public.rs 从「公开形态 + 落库凭据 + 记录顶层」里按
// EXPIRY_KEYS 取**最大值**派生出来的，而宿主给的公开账号 expiresAt 又来自
// 凭据顶层的 expires（script/host/accounts.mjs 的 publicAccount）。登录那一刻
// authorize 写下的 expires 是会话到期（30 天），它比套餐到期晚 —— max() 永远
// 选它，账号页「有效期」就比真实套餐晚几天（日志里 1799130213000 对
// 1798831246000，差 3.46 天）。所以读到套餐到期时必须落库，把它做成账号的
// 有效期，会话到期另存 sessionExpiresAt（不在宿主白名单里，不参与派生）。
//
// 只在值真的变了才写：usage() 是定时轮询的，每次都写等于每秒一次 CAS 写库。
async function persistExpiry(auth, usage, { client, signal } = {}) {
  const expiresAt = usage?.expiresAt;
  // 只落**读到套餐**的那枚。读不到套餐时 usage 保底给的是会话到期，那不是新事实，
  // 不值得为它写一次库（真实套餐到期可能在账上已经是更好的值）。
  if (!usage?.until || !expiresAt || !auth || typeof auth !== "object") return;
  if (auth.expiresAt === expiresAt && auth.expires === expiresAt) return;
  const set = client?.auth?.set;
  if (typeof set !== "function") return; // 宿主没给写入口（纯读数环境）就只返回读数
  const sessionExpiresAt = auth.expires ?? auth.sessionExpiresAt;
  const body = {
    ...auth,
    expiresAt,
    expires: expiresAt,
    // 会话到期原来占着 expires/expiresAt 两格，被套餐顶替后要留个地方：
    // 这个键不在 EXPIRY_KEYS 里，不参与宿主的最大值派生，usage.mjs 读不到套餐时用它保底。
    ...(sessionExpiresAt ? { sessionExpiresAt } : {}),
  };
  try {
    await set({ path: { id: PROVIDER_ID }, body, ...(signal ? { signal } : {}) });
  } catch (e) {
    // 写不进去不影响读数：这次至少把套餐到期报给了调用方，下次轮询会再试。
    if (signal?.aborted) throw signal.reason ?? e;
  }
}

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

  // 「更新凭据」要能只填一格就改那一格，所以先把账号里已存的值读回来。
  //
  // 能读到多少取决于宿主：重新授权已有账号时 context.account 有值，client.auth.get()
  // 给的就是这个账号的 secret；走「添加账号」时 context.account 还是空的，get() 只返回
  // 暂存值（accounts.mjs:71 的 context.loginAuth、:42 的 getAuth 分支），读不到真凭据。
  // 读不到就是读不到 —— 返回空对象，由调用方用用户填的值，不假装合并成功。
  const readExisting = async () => {
    try {
      const got = await client?.auth?.get?.({ path: { id: PROVIDER_ID } });
      const data = got?.data;
      if (!data || typeof data !== "object") return {};
      const meta = data.metadata && typeof data.metadata === "object" ? data.metadata : {};
      const pick = (...values) => {
        for (const value of values) {
          if (typeof value === "string" && value.trim()) return value.trim();
        }
        return undefined;
      };
      return {
        key: pick(data.key),
        sessionToken: pick(data.sessionToken, meta.sessionToken),
        refreshValue: pick(data.refreshValue, meta.refreshValue),
      };
    } catch {
      return {};
    }
  };

  // 凭据归一，两个 method 共用：用户填了就用用户的，没填才用账号里已存的。
  const buildCredentials = async (inputs,{ signal } = {}) => {
    const existing = await readExisting();
    const key = (inputs?.key ?? "").trim() || existing.key || "";
    // 账号 ID 由 key 派生（script/host/accounts.mjs 的 normalized：sha256(key || refresh || access)），
    // 所以 key 不能空。空了宿主只会抛一句「Plugin returned no API key」，
    // 这里提前换成能看懂的话，并说清为什么留空不行。
    if (!key) {
      throw new Error(
        "需要填写 API Key：账号 ID 由它派生，留空无法定位要更新的账号。若只是换了 new_api_refresh，请填回原来的 API Key",
      );
    }
    const sessionToken = (inputs?.sessionToken ?? "").trim() || existing.sessionToken;
    const refreshValue = (inputs?.refreshValue ?? "").trim() || existing.refreshValue;
    const metadata = { key };
    if (sessionToken) metadata.sessionToken = sessionToken;
    if (refreshValue) metadata.refreshValue = refreshValue;
    const session = await exchange({ key, refreshValue }, { signal });
    if (session?.access) metadata.sessionToken = session.access;
    if (session?.refresh) metadata.refreshValue = session.refresh;
    if (session?.expires) metadata.sessionExpires = session.expires;
    // 到期给两个键：expiresAt 让宿主派生公开到期字段（账号页「有效期」），
    // expires 给 accounts.mjs 的保活逻辑。值都是会话到期（30 天），
    // 不是 metadata.sessionExpires 那枚 access 到期。服务端没报就不写：
    // 不能用 15 分钟的 access 到期顶替，那是误导。真正该显示的是套餐到期，
    // 那枚由 usage() 读到后经 persistExpiry 覆盖（见文件上方说明）。
    const expiresAt = session?.sessionExpires;
    return {
      type: "success",
      key,
      metadata,
      ...(expiresAt ? { expiresAt, expires: expiresAt } : {}),
    };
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
            return buildCredentials(inputs, { signal });
          },
        },
        {
          // 只为「改一个值」存在：三个格子都能留空，留空就沿用账号里已存的。
          // 换了 new_api_refresh 时只填那一格即可，不用把 API Key 重新打一遍。
          //
          // 仍然是「授权一次」而不是就地编辑：宿主目前没有把凭据写回已有账号的表单
          // （面板的脚本设置只认布尔 option，environment.mjs 把非布尔值压成 false），
          // 所以入口只能长在添加/重登流程里。填同一个 API Key 才会命中同一个账号 ID
          // （宿主用 key 派生 identity），换 key 就是另一个账号 —— 这点写进 prompt 里。
          type: "api",
          label: "更新凭据（保留账号）",
          prompts: [
            {
              key: "key",
              type: "password",
              label: "API Key（sk-…，留空则沿用账号里已存的）",
              secret: true,
              optional: true,
            },
            {
              key: "sessionToken",
              type: "password",
              label: "控制台会话令牌（可选，留空则沿用已存的）",
              secret: true,
              optional: true,
            },
            { ...REFRESH_PROMPT, label: "new_api_refresh（换了就填这一格，留空则沿用已存的）" },
          ],
          async authorize(inputs, { signal } = {}) {
            return buildCredentials(inputs, { signal });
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
        const usage = await accountUsage(getAuth, info, {
          signal: info?.signal,
          client,
          providerId: PROVIDER_ID,
        });
        const auth = typeof getAuth === "function" ? await getAuth() : (getAuth ?? {});
        await persistExpiry(auth, usage, { client, signal: info?.signal });
        return usage;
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
