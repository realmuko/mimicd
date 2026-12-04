/** 表达取样：群里反复出现的词/梗，过滤掉"好的/哈哈"这种口水。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractSlang } from "../src/context/slang.ts";

test("extractSlang：高频梗进，口水词不进", () => {
  const msgs = [
    { from: "other", text: "笑死 这也行" },
    { from: "other", text: "笑死我了" },
    { from: "other", text: "笑死" },
    { from: "other", text: "太逆天了" },
    { from: "other", text: "逆天 真的逆天" },
    { from: "other", text: "好的" },
    { from: "other", text: "好的" },
    { from: "other", text: "哈哈" },
    { from: "me", text: "笑死" },
  ];
  const words = extractSlang(msgs, { minCount: 2, max: 8 });
  assert.ok(words.includes("笑死"));
  assert.ok(words.includes("逆天"));
  assert.ok(!words.includes("好的"));
  assert.ok(!words.includes("哈哈"));
});

test("extractSlang：整条重复的短句也算（群里的口头禅）", () => {
  const msgs = [
    { from: "other", text: "难绷", sender: "阿瓜" },
    { from: "other", text: "难绷", sender: "小李" },
    { from: "other", text: "这下真成小丑了", sender: "阿瓜" },
    { from: "other", text: "这下真成小丑了", sender: "小李" },
  ];
  const words = extractSlang(msgs, { minCount: 2, max: 8 });
  assert.ok(words.includes("难绷"));
  assert.ok(words.includes("这下真成小丑了"));
});

test("extractSlang：没有重复就返回空", () => {
  assert.deepEqual(extractSlang([{ from: "other", text: "笑死" }], { minCount: 2 }), []);
});
