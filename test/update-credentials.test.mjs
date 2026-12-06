// 「更新凭据（保留账号）」这条 method 的行为约束。
//
// 它存在的理由：宿主目前没有把凭据写回已有账号的表单（面板的脚本设置只认布尔
// option，environment.mjs 把非布尔值压成 false），所以「改一个 refresh」只能走
// 授权流程。这条 method 让三个字段都可以留空 = 沿用账号里已存的值。
//
// 下面全部不触发网络：authorize 只在 refreshValue 非空时才续期，这里刻意不填它。

import test from "node:test";
import assert from "node:assert/strict";
import magpieCrowllmPlugin from "../src/index.mjs";

const UPDATE_INDEX = 2;

function hooksWith(getData) {
  return magpieCrowllmPlugin({
    client: {
      auth: {
        get: async () =>({ data: getData }),
      },
    },
  });
}

test("更新凭据：三个字段全空且读不到现有凭据时，给能看懂的错误而不是宿主那句 no API key", async () => {
  const hooks = await hooksWith(undefined);
  await assert.rejects(
    () => hooks.auth.methods[UPDATE_INDEX].authorize({}),
    /需要填写 API Key/,
  );
});

test("更新凭据：只填 key 时不触发续期，直接落 key", async () => {
  const hooks = await hooksWith(undefined);
  const result = await hooks.auth.methods[UPDATE_INDEX].authorize({ key: "sk-only-key" });
  assert.equal(result.type, "success");
  assert.equal(result.key, "sk-only-key");
  assert.equal(result.metadata.key, "sk-only-key");
  // 没填 refreshValue 就不该凭空多出一个 —— 否则等于把账号的续期能力清空
  assert.equal("refreshValue" in result.metadata, false);
});

test("更新凭据：账号里已有 key 时，留空沿用而不是报错", async () => {
  const hooks = await hooksWith({ key: "sk-existing", metadata:{  sessionToken: "tok-old" } });
  const result = await hooks.auth.methods[UPDATE_INDEX].authorize({ sessionToken: "tok-new" });
  assert.equal(result.key, "sk-existing");
  assert.equal(result.metadata.key, "sk-existing");
  assert.equal(result.metadata.sessionToken, "tok-new");
});

test("更新凭据：用户填的值优先于账号里已存的", async () => {
  const hooks = await hooksWith({ key: "sk-existing" });
  const result = await hooks.auth.methods[UPDATE_INDEX].authorize({ key: "sk-replaced" });
  assert.equal(result.key, "sk-replaced");
  assert.equal(result.metadata.key, "sk-replaced");
});

test("更新凭据：client.auth.get 抛错时退回用户填的值，不把整个授权弄失败", async () => {
  const hooks = await magpieCrowllmPlugin({
    client:{  auth:{  get: async () =>{  throw new Error("store unavailable"); } } },
  });
  const result = await hooks.auth.methods[UPDATE_INDEX].authorize({ key: "sk-fallback" });
  assert.equal(result.key, "sk-fallback");
  assert.equal(result.metadata.key, "sk-fallback");
});
