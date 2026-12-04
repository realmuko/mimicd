import { test } from "node:test";
import assert from "node:assert/strict";

import { mergeBubbles, messagesFromOcr, tidySender } from "../src/monitor/read.ts";

const W = 1080;
const line = (text, { x = 180, y = 0, w = 600, h = 42 } = {}) => ({ text, x, y, w, h });

test("昵称尾巴上的孤立字母被去掉（德师傅 t / 德师傅 T U → 德师傅）", () => {
  assert.equal(tidySender("德师傅 t"), "德师傅");
  assert.equal(tidySender("德师傅 T U"), "德师傅");
  assert.equal(tidySender(" 德师傅 "), "德师傅");
});

test("本来就是字母的名字不动（BX / Z）", () => {
  assert.equal(tidySender("BX"), "BX");
  assert.equal(tidySender("Z"), "Z");
});

test("气泡换行中间夹了另一侧的一行，也要合并回一条", () => {
  // 真机 2026-11-23 的几何：同一气泡两行 y=1077/1136，中间夹了右侧一条 y=1077
  const lines = [
    line("kimi 和 DeepSeek 帮我兜着", { x: 204, y: 1077, w: 536, h: 48 }),
    line("兜不", { x: 790, y: 1077, w: 88, h: 42 }),
    line("住了再找 Opus 大人", { x: 203, y: 1136, w: 401, h: 47 }),
  ];
  const parsed = mergeBubbles(messagesFromOcr(lines, { width: W, meRatio: 0.55, minHeight: 20, group: true }));
  const merged = parsed.find((m) => m.text.includes("kimi"));
  assert.ok(merged, JSON.stringify(parsed));
  assert.equal(merged.text, "kimi 和 DeepSeek 帮我兜着住了再找 Opus 大人");
});

test("不同发送者的两行不合并（那是另一个人在说话）", () => {
  const lines = [
    line("第一句", { x: 204, y: 100, w: 300, h: 44 }),
    line("第二句", { x: 204, y: 152, w: 300, h: 44 }),
  ];
  const parsed = mergeBubbles([
    { text: "第一句", from: "other", y: 100, h: 44, sender: "阿瓜" },
    { text: "第二句", from: "other", y: 152, h: 44, sender: "BX" },
  ]);
  assert.equal(parsed.length, 2, JSON.stringify(parsed));
});