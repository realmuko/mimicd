import { test } from "node:test";
import assert from "node:assert/strict";

import { PC_STICKER_GRID, pcEmojiButtonPoint, pcFavoritesTabPoint, pickPcStickerCandidate } from "../src/act/pc-sticker.ts";

function cand(id, mood, sends = [], tags = []) {
  return {
    cell: { index: 1, rect: { x: 126, y: 148, w: 100, h: 92 }, fill: 1, meanLuma: 50, dhash: "0", hist: [] },
    entry: { id, mood, tags, funny: 0.5, sends, firstSeenAt: 1, source: "panel" },
    score: 0.98,
  };
}

test("PC 收藏面板坐标（1102×801）：笑脸 (414,755)、收藏tab (289,705)、5×5 网格", () => {
  assert.deepEqual(pcEmojiButtonPoint(1102, 801), { x: 414, y: 755 });
  assert.deepEqual(pcFavoritesTabPoint(1102, 801), { x: 289, y: 705 });
  assert.equal(PC_STICKER_GRID.maxRows, 5);
  assert.ok(Math.abs(PC_STICKER_GRID.firstCenterX * 1102 - 176) < 0.01);
  assert.ok(Math.abs(PC_STICKER_GRID.firstCenterY * 801 - 194) < 0.01);
});

test("pickPcStickerCandidate：情绪或 tags 必须匹配，不拿别的情绪凑数", () => {
  const cands = [cand("a", "嘲讽"), cand("b", "无语", [], ["无语"]), cand("c", "开心")];
  assert.equal(pickPcStickerCandidate(cands, "无语").entry.id, "b");
  assert.equal(pickPcStickerCandidate(cands, "委屈"), undefined);
  assert.equal(pickPcStickerCandidate(cands, "  "), undefined);
});

test("pickPcStickerCandidate：匹配的候选里优先发得少、最久没发的", () => {
  const now = 1_000_000;
  const cands = [
    cand("many", "开心", [now - 1000, now - 2000]),
    cand("recent", "开心", [now - 60_000]),
    cand("never", "开心", []),
  ];
  const got = pickPcStickerCandidate(cands, "开心", { now, avoidRecentMs: 20 * 60 * 1000 });
  assert.equal(got.entry.id, "never");
});
