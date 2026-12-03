# magpie-crowllm

CrowLLM（crowllm.com）的 provider 插件，给 magpie / OpenCode / agent2api 脚本插件宿主用：

- **模型目录 + 价格同步**：`hooks.provider.models` 拉 `https://crowllm.com/api/pricing`，按 `model_ratio × 2`（输入）、`× completion_ratio`（输出）、`× cache_ratio`（缓存读）换算成 $/1M token，并带上上下文/输出上限、推理、工具调用、输入模态等能力位。
- **账号态**：`hooks.auth.usage` 返回余额（`balance`）与分窗口用量（`windows[]`），窗口行带套餐到期（`runsOutAt`）与成对的 `amount` / `limit`。

无运行时依赖：只用 Node/Bun 内置模块与全局 `fetch`。

## 安装

### 方式一：GitHub 源（agent2api / 网关面板）

在管理面板「脚本插件」安装表单里填：

```
github:free6589/magpie-crowllm#main
```

或直接调安装接口（`trusted` 必须为 `true`，否则网关拒装）：

```sh
curl -sS -X POST "$BASE/api/plugins/scripts/install" \
  -H "x-panel-token: $TOKEN" -H 'content-type: application/json' \
  --data '{"source":"github:free6589/magpie-crowllm#main","trusted":true,"checkinAllowed":false}'
```

装完看 `GET /api/plugins/progress` 到 `stage:"done"`，再确认 `GET /api/plugins` 里该包 `error` 为空、`providers[].loaded:true`。

### 方式二：本地 tarball

```sh
npm pack        # 生成 magpie-crowllm-0.1.0.tgz
```

- npm / Magpie 分发源要求 tarball 根目录是 `package/`（`npm pack` 自动满足；GitHub 源不要求）。
- OpenCode：把包放到本机，在 `opencode.json` 里 `"plugin": ["./magpie-crowllm"]`（按目录加载），然后 `opencode auth login` 选 CrowLLM。
- magpie CLI：`magpie plugin add ./magpie-crowllm`（本地路径安装，按 magpie 版本支持而定）。
- agent2api 网关的安装源只认 `npm 包名 | magpie:名 | github:owner/repo#ref | https://github.com/...` 四种，没有本地路径源：本地 tarball 要么 `npm publish` / 推到自己的 GitHub 仓库后按方式一装，要么自托管成可被网关拉取的 tgz。

包名 `magpie-crowllm` 决定网关侧包 id：`script-` + sha256(name) 前 24 位 = `script-f0890943bc271dbf5c1009fc`。改包名等于换包 id。

## 登录（两种方式）

| 方式 | 表单 | 能查什么 |
|---|---|---|
| **API Key** | 一个 `sk-…` 密码框 | 这个 key 的额度条（剩余/已用/有效期） |
| **API Key + 会话令牌** | 在 API Key 之外多两个可选密码框：「控制台会话令牌」与「new_api_refresh」 | 钱包余额 + 套餐名/套餐到期/套餐用量 |

- 推理请求只用 API Key（`loader` 返回 `baseURL: https://crowllm.com/v1` + `apiKey`）。
- 会话令牌是控制台的访问令牌（个人设置里生成），只用于余额/套餐读数；**key 查不到套餐**，套餐余额、到期日必须走会话令牌。
- 也可以用环境变量兜底：`CROWLLM_API_KEY` / `CROWLLM_SESSION_TOKEN` / `CROWLLM_REFRESH_TOKEN`。注意 agent2api 的脚本宿主固定 `env=false`，在网关里读不到环境变量，网关场景只能走表单。代码里没有任何默认密钥。

## 会话续期

控制台 access token 只有 15 分钟（new-api `AccessTokenTTL`），套餐读数又在 `/api/user/self` 后面。所以插件自己管续期，不只依赖手填令牌：

- **输入**：`new_api_refresh`（浏览器 DevTools 里 `new_api_refresh` 那条 cookie 的值，形状 `<sid>.<secret>`；整条 Cookie 头一起贴也行，`cf_clearance` 会原样带上）。
- **换法**：`POST /api/user/auth/refresh`，带 `Cookie: new_api_refresh=…` 与 `X-Auth-Session: <sid>`，读 `data.access_token` 与 `data.access_expires_at`。
- **轮转**：响应里的 `Set-Cookie: new_api_refresh=<新值>` 就是下一个值。服务端一次一换，旧值再用会被判重放并吊销整条会话，所以：同一值并发只花一次（进程内单飞），换到的结果在服务端 30s 重放窗口内复用不再重发。
- **时机**：`access` 缺失、或 `exp` 落在 5 分钟内、或读数被 401 打回时换一次；`exp` 还宽裕时不碰 —— 轮转是一次的，能不用就不用。
- **落库**：换到的新值走宿主 `client.auth.set` 写回账号（网关 `script/host/accounts.mjs:68/107` → `store.update`，带指纹比较并交换），形状与登录时一致（`metadata.sessionToken` / `metadata.refreshValue` / `metadata.sessionExpires`）；宿主 `refresh()` 合并出来的 oauth 形状（顶层 `access` / `refresh` / `expires`）也就地更新，不让旧 `access` 被「顶层优先」读回来。宿主没给 `client` 时退回 `auth.refresh` 返回增量凭据由宿主自己合并。
- **吊销**：`AUTH_SESSION_REVOKED` 时用量窗口给一行「已吊销：请重新登录 CrowLLM 并更新 new_api_refresh」，不降级成「需会话令牌」——那是「没填」，这是「已经失效」。

## 价格换算口径

$/1M token = ratio × 2（new-api 基准：model_ratio 1 = $2/1M）：

| 项 | 公式 |
|---|---|
| 输入 | `model_ratio × 2` |
| 输出 | `model_ratio × completion_ratio × 2` |
| 缓存读 | `model_ratio × cache_ratio × 2`（行内缺 `cache_ratio` 时不给 `cache_read`，不当 0） |

**group_ratio = 1**：`/api/pricing` 顶层 `group_ratio` 实测为 `{"free":1,"pro":1}`，全组无组倍率，换算按 1 计。上游若引入非 1 组倍率，需要按 `enable_groups` 展开成多条价格（当前未做，见已知缺口）。

- `quota_type=0`（按 token 计价）才有 `cost`；`quota_type=1`（按次计价，如 `glm-4.7-flash:free`）的 `model_price` 是每次调用的美元价，无法等价成 $/1M，这类行 `cost: null`，单价放 `pricing.usdPerCall`。
- 能力位/上限只认 `official_pricing[name].facts`（键就是完整 `model_name`）：`limit.context` / `limit.output` / `reasoning` / `tool_call` / `modalities.input` 等。未命中的行 limit 归 0、能力归 `false`，**不做去掉厂商前缀之类的模糊匹配**——`deepseek-ai/deepseek-v4.1-flash-1017` 与 `deepseek-v4.1-flash-1017` 是两条相差 200 倍单价的独立条目。
- `completion_ratio` 缺失的行按 1 计（输出与输入同价）。

## 账号态读数

`auth.usage` 两条独立链路，能查什么取决于给了哪种凭据：

| 读数 | sk- key | 会话令牌 | 端点 |
|---|---|---|---|
| key 额度（剩余/已用） | ✓ | — | `GET /v1/dashboard/billing/subscription` + `/usage` |
| key 有效期 | ✓（窗口行 `runsOutAt`，`aside` 标注非套餐到期） | — | 同上 `access_until` |
| 钱包余额 | — | ✓ | `GET /api/user/self` 的 `quota`，÷ `quota_per_unit`（在线取自 `/api/status`，实测 500000） |
| 套餐名 / 套餐到期 / 套餐用量 | — | ✓ | `GET /api/subscription/self`（`amount_total` / `amount_used` / `end_time`）；套餐名由公开的 `GET /api/subscription/plans` 按 `plan_id` 反查 |

坑位处理：

- `total_usage` 是老 OpenAI 兼容「0.01 美元」口径（已 ×100），插件 ÷100 还原成美元。
- **套餐到期必须走 `windows[].runsOutAt`**：`plan` + `until` 生成的 `subscription.expiresAt` 与宿主前端读取的 `expireAt` 字段错位，到期时间只有窗口行的「到期」列能显示出来。
- `amount` 与 `limit` 严格成对出现（宿主算 `remaining = limit - amount`）；单边拿不到就不出该窗口。
- 有任何读数时错误以 `error` 字段作 warning 保留；一条读数都没有则抛错（宿主契约如此，不静默返回空壳）。

## 本地测试

```sh
npm test       # node --test test/
```

全程 mock `fetch`，不发真实网络请求：

- `test/pricing.fixture.json`：从 2026-12-02 匿名实测的 `/api/pricing`（138 行）里截取 6 行代表行——按 token 计价、按次计价、缺 `cache_ratio`、命中/未命中 `official_pricing` 各态齐全。
- `test/account.fixtures.json`：按 new-api 快照（2026-11-28）字段形状构造的 billing / subscription / user 响应。
- 覆盖：顶层零网络副作用、hooks 形状、loader 返回值、价格换算逐项断言、usage 的 balance/windows/runsOutAt/amount-limit 断言、401 与无凭据的错误路径。
- `test/refresh.test.mjs`：会话续期专项（mock `Set-Cookie` 轮转）：请求形状、轮转值解析、写回账号、并发单飞、重放窗口、临近过期自动换、401 后强制续期重试、`AUTH_SESSION_REVOKED` 文案、宿主 `refresh()` merge 契约。全程 mock，不含任何真实令牌。

## 已知缺口与未验证项

诚实清单——本机**没有有效的 CrowLLM `sk-` key，也没有登录会话**，以下所有「成功响应体」级别的字段都来自 new-api 源码快照与匿名实测，未用真实凭据端到端观测过：

1. **`/v1/dashboard/billing/*` 的成功响应字段未实测**（401 只证明路由与鉴权在）。字段名（`hard_limit_usd`、`access_until`、`total_usage`）取自 `controller/billing.go`；`access_until` 是 **key 自身**的期限，不是套餐到期。
2. **会话令牌链路全未实测**：鉴权头按 `Authorization: Bearer <令牌>` 发送，对应 UserAuth 的 `users.access_token` legacy 链；JWT cookie 与 `nap_` PAT 两条链未处理。`/api/user/self` 的 `quota` / `display_name` 字段名取自 `model/user.go`。
3. **第二个表单字段（`sessionToken`）落库行为未验证**：宿主 `login.mjs` / `auth-record.mjs` 是否把 api 方法的额外 prompt 答案原样存进凭据记录，没有实测证据；丢了就用 `CROWLLM_SESSION_TOKEN` 兜底（网关宿主 `env=false` 时读不到）。
4. **模型 token 上限覆盖率约六成**（2026-12-02 实测 141 行里 87 行命中 `official_pricing`）：`/api/pricing` 的 `data[]` 本身没有上限字段，未命中即 0/false。`/v1/models` 是另一套集合（192 vs 138 条），没有拿它补。
5. **未在真实网关安装实测**：package.json 形状、入口导出、usage 形状均按宿主契约（`validate_manifest` / `loader.mjs` / `reports.mjs`）与 `audit/harness.mjs` 的机械检查对齐，但没有跑过 `trusted:true` 安装。
6. **`pricing_version` 不能锁快照**：同一 version 下 `data` 行数在 141/142/143 之间跳动（2026-12-02 连续观测），模型条数会漂；插件按结构转换，不假设条数。
7. **group_ratio 非 1 的展开未做**：当前全组为 1，直接 ×1；上游改了口径需要按 `enable_groups` 拆分价格。
8. **凭据不带 `expires`**：api 型凭据长期有效，账号行的「有效期」列会显示「—」（宿主对脚本插件只申报 `expiresAt` 一个候选键）；key 的有效期在用量窗口的 `runsOutAt` 里可见。
9. **货币口径**：站点 `quota_display_type=USD`、`quota_per_unit=500000`；它另有自定义货币符号 `CC`（兑换率 100），本插件一律按 USD 口径输出，不做 CC 换算。

## 依据

字段与契约的来源（本机研究材料，未随包分发）：

- 宿主插件契约实测：`/home/fish/个人助理/crowllm/agent2api-plugin-contract.md`（agent2api 3.6.1 远端宿主脚本逐文件核对）
- CrowLLM 端点契约：`/home/fish/个人助理/crowllm/crowllm-api-contract.md`（匿名探针 + new-api 快照 2026-11-28）
- 订阅模型字段：new-api 快照 `model/subscription.go`、`controller/subscription.go`、`controller/billing.go`
- pricing 快照：`/home/fish/个人助理/crowllm/pricing.json`（2026-12-02，138 行）
