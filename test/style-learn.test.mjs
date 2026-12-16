/** v5 风格模仿：从真实素材抽接话对照、检索、画像。 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildPairs, buildProfile, retrieveExamples, renderStyleLearn } from "../src/context/style-learn.ts";

const T = 1_700_000_000_000;
const msgs = [
  { from: "other", text: "在吗", sender: "阿瓜", at: T },
  { from: "other", text: "在", sender: "小李", at: T + 1 },
  { from: "other", text: "周末去不去爬山", sender: "阿瓜", at: T + 2 },
  { from: "other", text: "去啊", sender: "小李", at: T + 3 },
  { from: "other", text: "https://example.com/x", sender: "阿瓜", at: T + 4 },
  { from: "me", text: "我也去", at: T + 5 },
  { from: "other", text: "好啊好啊", sender: "阿瓜", at: T + 6 },
];

test("buildPairs：只要别人的短回复，排除链接和自己", () => {
  const pairs = buildPairs(msgs, { max: 50 });
  assert.ok(pairs.length >= 2);
  assert.ok(pairs.every((p) => !/https?:/.test(p.reply)));
  assert.ok(pairs.every((p) => p.sender !== "我"));
  assert.ok(pairs.some((p) => p.ctx.includes("在吗") && p.reply === "在"));
});

test("retrieveExamples：按上下文找最像的接话", () => {
  const pairs = buildPairs(msgs, { max: 50 });
  const hit = retrieveExamples(pairs, "周末爬山去吗", 2);
  assert.ok(hit.length >= 1);
  assert.ok(hit.some((p) => p.reply.includes("去") || p.ctx.includes("爬山")));
});

test("buildProfile：长度/问句/句号/笑 的画像", () => {
  const pairs = buildPairs(msgs, { max: 50 });
  const profile = buildProfile(msgs, pairs);
  assert.ok(profile);
  assert.ok(profile.medianLen >= 1 && profile.medianLen <= 10);
  assert.equal(profile.periodRatio, 0, "群里没人用句号收尾");
});

test("renderStyleLearn：画像 + 实录都进文本", () => {
  const pairs = buildPairs(msgs, { max: 50 });
  const text = renderStyleLearn({ examples: retrieveExamples(pairs, "爬山"), profile: buildProfile(msgs, pairs) });
  assert.match(text, /这个群说话的样子/);
  assert.match(text, /群友是这么接话的/);
});

test("buildPairs：同一个人连发的第二条不当成接话（防止学成复读/独白）", () => {
  const rows = [
    { from: "other", text: "今天真热", sender: "阿瓜", at: 1 },
    { from: "other", text: "热死了", sender: "阿瓜", at: 2 },
    { from: "other", text: "开空调吧", sender: "小李", at: 3 },
  ];
  const pairs = buildPairs(rows, { max: 20 });
  assert.ok(pairs.every((p) => p.reply !== "热死了"), "同一发送者连发的不算接话");
  assert.ok(pairs.some((p) => p.reply === "开空调吧"));
});
