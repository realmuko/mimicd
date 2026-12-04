/** 语义抽取：话题摘要 + 事实必须过原话校验；任何失败都静默。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractSemantic, parseJsonBlock } from "../src/memory/llm.ts";

const T = 1_700_000_000_000;
const MSGS = [
  { from: "other", text: "泰坦尼克就这样，不撞冰山不掉头", sender: "小明", at: T },
  { from: "me", text: "钱和人都是取之尽锱铢", at: T + 1 },
];

function fakeFetch(content, ok = true) {
  return async () => ({ ok, json: async () => ({ choices: [{ message: { content } }] }) });
}

test("parseJsonBlock：能抠出 ```json 包裹的 JSON", () => {
  const j = parseJsonBlock('好的\n```json\n{"topics":[],"facts":[]}\n```');
  assert.deepEqual(j, { topics: [], facts: [] });
  assert.equal(parseJsonBlock("没有 json"), null);
});

test("extractSemantic：话题摘要收下，事实必须带原文，编的丢掉", async () => {
  const content = JSON.stringify({
    topics: [{ topic: "同一个走向", summary: "用泰坦尼克打比方，说事情只有一个走向", participants: ["小明"] }],
    facts: [
      { subject: "小明", key: "观点", value: "不撞冰山不掉头", quote: "不撞冰山不掉头", confidence: 0.8 },
      { subject: "小明", key: "乱编", value: "他讨厌船", quote: "他讨厌船", confidence: 0.9 },
    ],
  });
  const r = await extractSemantic(MSGS, "群", {
    baseUrl: "http://x/v1",
    model: "qwen-plus",
    fetchImpl: fakeFetch(content),
  });
  assert.equal(r.topics.length, 1);
  assert.match(r.topics[0].summary ?? "", /泰坦尼克/);
  assert.equal(r.facts.length, 1, "有原文的留下");
  assert.equal(r.dropped, 1, "编的丢掉");
  assert.equal(r.facts[0].subject, "小明");
});

test("extractSemantic：HTTP 失败 / 垃圾输出 → 空结果，不抛", async () => {
  const bad = await extractSemantic(MSGS, "群", {
    baseUrl: "http://x/v1",
    model: "q",
    fetchImpl: fakeFetch("{}", false),
  });
  assert.deepEqual(bad, { topics: [], facts: [], dropped: 0 });

  const junk = await extractSemantic(MSGS, "群", {
    baseUrl: "http://x/v1",
    model: "q",
    fetchImpl: fakeFetch("我觉得他们在聊人生"),
  });
  assert.deepEqual(junk, { topics: [], facts: [], dropped: 0 });
});