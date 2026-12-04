import { test } from "node:test";
import assert from "node:assert/strict";
import { looksSensitive, dropSensitive } from "../src/text/sensitive.ts";

test("sensitive：军事/政治内容会被标出来", () => {
  assert.equal(looksSensitive("航母编队不够用"), true);
  assert.equal(looksSensitive("今天打游戏输了"), false);
});

test("dropSensitive：只剔敏感的，别误伤普通聊天", () => {
  const { kept, dropped } = dropSensitive([
    { text: "笑死" },
    { text: "航母补给舰" },
    { text: "晚上吃啥" },
  ]);
  assert.equal(dropped, 1);
  assert.deepEqual(kept.map((m) => m.text), ["笑死", "晚上吃啥"]);
});
