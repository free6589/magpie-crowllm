// 宿主 `auth.options` 契约的守卫：它只承载**布尔开关**，不承载凭据。
//
// 这个用例存在的理由是一条被反复提出的需求——「在插件设置页查看/更新该 provider
// 账号的凭据（API Key / 会话令牌 / refresh）」。它做不到，且不是插件没写：
// 宿主 `script/host/environment.mjs` 的 `optionDefinitions()` 把每条 option
// 规约成 `{ key, label, description, default: option.default === true, confirm,
// filtersModels, labels, descriptions, confirms }`，读值走
// `pluginEnvironment.options()`，源码是
//   `typeof values[key] === "boolean" ? values[key] : option.default`
// —— 任何字符串值都被丢掉，只剩布尔。面板侧 `ScriptPackage` 类型里也没有
// `settings`/`providerOptions` 字段，构建产物 ui.js 对 `optionsExample` 命中 0 次。
//
// 所以这里断言两件事，任何一件变了都说明宿主换了契约、这个需求重新变得可做：
//   1. option key 必须是 `^[a-z0-9_-]{1,40}$`（驼峰 key 会被整条丢弃）；
//   2. 字符串默认值一律被压成布尔 false，凭据放进去取不出来。
//
// 依赖：只读本机的宿主模块，路径不存在时跳过（换机器/换版本不该让 npm test 变红）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

// 宿主把脚本宿主的 .mjs 解包到 data/script-plugins/host/<sha256>/ 下，同一版本可能
// 留下多个副本；取第一个存在的即可（副本之间 environment.mjs 逐字节相同）。
const HOST_DIRS = [
  "/home/fish/projects_mine/Agent2API/data/script-plugins/host/6cd617b7ad342452a270c596abb857fd9e1b9d7cd3a7e67c7d72b8d6c16fcdd3",
  "/home/fish/projects_mine/Agent2API/data/script-plugins/host/9b0e9b57de9d7b1eec691e0ca3a81c1689b288572c7548ff48a8653753f8ce91",
];

async function loadHost() {
  for (const dir of HOST_DIRS) {
    const file = `${dir}/environment.mjs`;
    if (!existsSync(file)) continue;
    return await import(pathToFileURL(file).href);
  }
  return null;
}

const host = await loadHost();
const skip = host ? false : "本机没有宿主 environment.mjs（换机器/换版本时跳过）";

test("option key 只接受小写字母/数字/下划线/连字符，驼峰 key 整条丢弃", { skip }, () => {
  const definitions = host.optionDefinitions({
    options: [
      { key: "session-token", label: "会话令牌" },
      { key: "sessionToken", label: "会话令牌（驼峰）" },
      { key: "refreshValue", label: "refresh（驼峰）" },
      { key: "use-session", label: "开关" },
    ],
  });
  // 插件现有的登录 prompts 用的正是 sessionToken / refreshValue 这种驼峰 key，
  // 它们作为 prompt key 合法（宿主 login-prompts 的 safeKey 允许大写），
  // 但作为 option key 不合法 —— 两套命名空间规则不同，别照搬。
  assert.deepEqual(definitions.map(option => option.key), ["session-token", "use-session"]);
});

test("option 只承载布尔：字符串默认值被压成 false，凭据取不出来", { skip }, () => {
  const definitions = host.optionDefinitions({
    options: [
      { key: "session-token", label: "会话令牌", default: "tok_secret_value" },
      { key: "refresh-value", label: "refresh", default: "r_secret_value" },
      { key: "use-session", label: "启用会话", default: true },
    ],
  });
  assert.deepEqual(
    definitions.map(option => [option.key, option.default]),
    [["session-token", false], ["refresh-value", false], ["use-session", true]],
    "字符串默认值必须被压成布尔；若这里变成原字符串，说明宿主支持了凭据型 option",
  );
  // 也不存在任何存放值的字段：规约后的键只有这九个。
  assert.deepEqual(Object.keys(definitions[0]).sort(), [
    "confirm", "default", "description", "descriptions", "filtersModels", "key", "label", "labels", "confirms",
  ].sort());
});

// 第三个断言点：**存得进、读不出**。
//
// 设置页保存走 `script.settings` → `updateSettings(record, values)`，它把整份
// values 原样塞进 `record.providerOptions`（不筛类型）；但插件读值走
// `pluginEnvironment.options()`，那里把非布尔一律丢掉。于是同一份字符串
// 「写进去了，插件拿到的还是 false」—— 这正是「设置页填凭据」这个需求卡住的地方：
// 存储层没拦，是读值层拦的。
//
// 断言两件事：保存后 providerOptions 里确实是字符串；而 options()/option() 仍是
// 布尔。宿主哪天改读值层，这条会变红，插件侧的凭据回退就重新有意义了。
test("保存不筛类型、读值才筛：字符串存在 providerOptions 里，options() 仍给 false", { skip }, () => {
  const record = {
    id: "pkg",
    items: [{ id: "crowllm", originalID: "crowllm", hooks: { auth: {
      options: [{ key: "session-token", label: "会话令牌" }, { key: "refresh-value", label: "refresh" }],
    } } }],
    providerOptions: {},
    environment: null,
  };
  record.environment = host.pluginEnvironment(record);
  // 模拟面板保存：宿主 `script.settings` 收到的就是这份 providerOptions。
  host.updateSettings(record, { crowllm: { "session-token": "tok_from_settings", "refresh-value": "r_from_settings" } });
  assert.equal(record.providerOptions.crowllm["session-token"], "tok_from_settings", "存储层原样保留字符串");
  assert.deepEqual(record.environment.options("crowllm"), { "session-token": false, "refresh-value": false },
    "读值层仍把字符串压成 false —— 宿主若修好这里，插件侧的设置页回退才拿得到值");
  assert.equal(record.environment.option("crowllm", "session-token"), false);
});
