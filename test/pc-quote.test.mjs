import { test } from "node:test";
import assert from "node:assert/strict";

import { pickQuoteBubble, pickQuoteMenuItem, quoteBubbleRegion, quoteTextScore } from "../src/act/pc-quote.ts";

function row(text, x = 479, y = 320, w = 315, h = 20) {
  return { text, x, y, w, h };
}

test("quoteBubbleRegion 覆盖聊天正文区", () => {
  const r = quoteBubbleRegion(1102, 801);
  assert.ok(r.x < 400 && r.x + r.w >= 1100);
  assert.ok(r.y < 60 && r.y + r.h > 580);
});

test("quoteTextScore：长句容忍 OCR 认残，短句必须精确/包含", () => {
  assert.equal(quoteTextScore("味道一般，不能说难吃，但确实价格偏贵", "味道一般，不能说难吃，但确实价格偏贵"), 1);
  assert.ok(quoteTextScore("味道一般，不能说难吃，但确实价格偏贵", "味道一般，不能讠隹吃，但确实价格偏贵") >= 0.78);
  assert.ok(quoteTextScore("好", "好") === 1);
  assert.equal(quoteTextScore("好", "好吗") < 0.78, true);
  assert.equal(quoteTextScore("完全不一样的原话", "另外一句") < 0.78, true);
});

test("pickQuoteBubble：只选左侧收到的气泡；同分取更靠下（更新）的", () => {
  const quote = "下次还是跑到村里大排档吃好了";
  const lines = [
    row("下次还是跑到村里大排档吃好了", 478, 418),
    row("下次还是跑到村里大排档吃好了", 850, 500), // 自己右侧气泡：排除
    row("下次还是跑到村里大排档吃好了", 478, 520), // 更下方一条
  ];
  const picked = pickQuoteBubble(lines, quote, 1102);
  assert.equal(picked.row.x, 478);
  assert.equal(picked.row.y, 520);
  assert.equal(pickQuoteBubble([row("无关消息", 478, 300)], quote, 1102), null);
});

test("pickQuoteMenuItem：菜单项精确找到「引用」，忽略消息正文里的近似词", () => {
  const lines = [
    row("复制", 640, 355),
    row("转发...", 640, 530),
    row("引用", 640, 690),
    row("引用一段话", 500, 300),
    row("删除", 640, 744),
  ];
  const item = pickQuoteMenuItem(lines);
  assert.equal(item.text, "引用");
  assert.equal(item.y, 690);
  assert.equal(pickQuoteMenuItem([row("复制", 640, 355), row("删除", 640, 744)]), null);
});

test("pickQuoteMenuItem：OCR 把菜单图标读成 @ 时仍能认出「引用」", () => {
  const item = pickQuoteMenuItem([row("复制", 646, 348, 35, 16), row("@ 引用", 617, 681, 64, 18), row("删除", 646, 732)]);
  assert.equal(item.y, 681);
});

test("pickQuoteMenuItem：菜单被窗口底边截断时，只有 allowInfer 才按「复制」锚点推断引用项", () => {
  const visible = [row("复制", 646, 348, 35, 16), row("放大阅读", 646, 388, 70, 18), row("多选", 646, 600, 34, 18), row("提醒", 646, 640, 35, 18)];
  assert.equal(pickQuoteMenuItem(visible), null);
  const inferred = pickQuoteMenuItem(visible, { allowInfer: true });
  assert.equal(inferred.text, "引用");
  assert.equal(inferred.y, 681);
  assert.equal(inferred.x, 646);
});
