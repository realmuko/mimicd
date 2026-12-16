/**
 * v6 Phase 0：World × DB 双写与读路径（去重 / 最近消息 / 水位 / replies / silences）。
 *
 * 重点验证「重启不丢」：新建一个 World 指向同一个库（相当于引擎重启），
 * 内存里的 seen 是空的，但同一批消息不能再被当成新消息。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { World } from "../src/world/state.ts";
import { openDb } from "../src/db/index.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-world-db-"));
  const db = openDb({ file: join(dir, "mimicd.db") });
  return { dir, db };
}

function msg(text, over = {}) {
  return { text, from: "other", y: 500, source: "ocr", ...over };
}

test("World+DB：ingest 双写 messages，重复读同一屏不重复入库", () => {
  const { db } = setup();
  try {
    const w = new World({ db });
    const screen = [msg("在吗", { y: 400 }), msg("在的", { from: "me", y: 500 })];
    assert.equal(w.ingest("张三", screen, 1_000).length, 2);
    assert.equal(db.countMessages("张三"), 2);
    assert.equal(w.messageCount("张三"), 2);

    // 第二拍再读到同一屏：一条都不算新，库里也不多
    assert.equal(w.ingest("张三", screen, 2_000).length, 0);
    assert.equal(db.countMessages("张三"), 2);
    // 命中会续 last_seen_at（去重窗口不会因为屏幕挂着而滑走）
    const row = db.getMessage("张三", db.recentMessages("张三", 1)[0].id);
    assert.equal(row.lastSeenAt, 2_000);
  } finally {
    db.close();
  }
});

test("World+DB：重启后（内存 seen 为空）同一批消息仍然算已见", () => {
  const { db } = setup();
  try {
    const before = new World({ db });
    const screen = [msg("今晚吃啥", { y: 400 }), msg("测试群甲", { y: 500 })];
    assert.equal(before.ingest("群", screen, 10_000).length, 2);

    // 模拟重启：新 World，内存里没有 seen（不 load world.json）
    const after = new World({ db });
    assert.equal(after.chat("群").seen.length, 0);
    assert.equal(after.ingest("群", screen, 20_000).length, 0);

    // 真新消息还是要进来
    const fresh = after.ingest("群", [...screen, msg("那就走", { y: 600 })], 21_000);
    assert.deepEqual(fresh.map((m) => m.text), ["那就走"]);
    assert.equal(db.countMessages("群"), 3);
  } finally {
    db.close();
  }
});

test("World+DB：context（最近消息）走 DB —— 内存 reset 后仍能拿到", () => {
  const { db } = setup();
  try {
    const w = new World({ db });
    w.ingest("群", [msg("a", { y: 400 }), msg("b", { y: 500 }), msg("c", { y: 600 })], 1_000);
    assert.deepEqual(w.context("群", 2).map((m) => m.text), ["b", "c"]);

    w.reset(); // 只清内存，不清库
    assert.equal(w.chat("群").seen.length, 0);
    assert.deepEqual(w.context("群", 3).map((m) => m.text), ["a", "b", "c"]);
  } finally {
    db.close();
  }
});

test("World+DB：水位取 messages.at 的最大值（重启不回退）", () => {
  const { db } = setup();
  try {
    const w = new World({ db });
    w.ingest("群", [msg("早", { y: 400, at: 5_000 }), msg("早啊", { y: 500, at: 6_000 })], 10_000);
    assert.equal(w.watermark("群"), 6_000);

    const after = new World({ db }); // 重启，JSON 里没有 watermarkAt
    assert.equal(after.watermark("群"), 6_000);
    // 比水位新的才进来
    const fresh = after.ingest("群", [msg("新消息", { y: 600, at: 7_000 })], 20_000);
    assert.deepEqual(fresh.map((m) => m.text), ["新消息"]);
  } finally {
    db.close();
  }
});

test("World+DB：markReplied 双写 replies（含表情与部分成功）", () => {
  const { db } = setup();
  try {
    const w = new World({ db });
    const [m] = w.ingest("群", [msg("在吗")], 1_000);
    w.markReplied("群", m.id, 2_000, "在的", { sticker: "开心" });
    w.markReplied("群", undefined, 3_000, "哈哈哈");

    const rows = db.recentReplies("群", 0);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].text, "在的");
    assert.equal(rows[0].sticker, "开心");
    assert.equal(rows[0].msgId, m.id);
    assert.equal(rows[1].result, "sent");
  } finally {
    db.close();
  }
});

test("World+DB：addSilence 幂等（5 分钟桶），两类 stage 都落库", () => {
  const { db } = setup();
  try {
    const w = new World({ db });
    const a = w.addSilence({
      chat: "群",
      stage: "engine_gate",
      ruleReason: "同一话题，先听",
      triggerMsgIds: ["m1"],
      createdAt: 1_000,
    });
    const b = w.addSilence({
      chat: "群",
      stage: "engine_gate",
      ruleReason: "同一话题，先听",
      triggerMsgIds: ["m1"],
      createdAt: 1_100,
    });
    assert.equal(a, b); // 同一个 5 分钟桶 → 同一条
    w.addSilence({ chat: "群", stage: "engine_gate", ruleReason: "群里冷清", triggerMsgIds: ["m2"], createdAt: 1_200 });
    w.addSilence({ chat: "群", stage: "model_skip", thought: "聊不上", createdAt: 1_300 });

    assert.equal(db.countSilences({ stage: "engine_gate" }), 2);
    assert.equal(db.countSilences({ stage: "model_skip" }), 1);
    assert.equal(db.listSilences({ stage: "model_skip" })[0].thought, "聊不上");
  } finally {
    db.close();
  }
});

test("World：没开 DB 时行为与 v5 一致（不写库、去重仍走内存）", () => {
  const w = new World();
  assert.equal(w.dbEnabled, false);
  assert.equal(w.ingest("张三", [msg("在吗")], 1_000).length, 1);
  assert.equal(w.ingest("张三", [msg("在吗")], 2_000).length, 0);
  assert.equal(w.context("张三", 5).length, 1);
  assert.equal(w.markReplied("张三", undefined, 3_000, "在的"), undefined);
  assert.equal(w.watermark("张三"), 0);
});