/**
 * v6 Phase 0 数据层：打开/迁移/去重约束/最近消息/replies/silences/只读/维护。
 *
 * 这些测试只碰临时目录里的库，不读 data/ 下的真库。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LATEST_VERSION, openDb, openDbReadOnly } from "../src/db/index.ts";

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-db-"));
  return { dir, file: join(dir, "mimicd.db") };
}

function msg(over = {}) {
  return {
    id: over.id ?? `m-${Math.random().toString(36).slice(2)}`,
    text: over.text ?? "在吗",
    fromMe: over.fromMe ?? false,
    firstSeenAt: over.firstSeenAt ?? 1_000,
    ...over,
  };
}

test("db：新建库自动迁移到最新版本，WAL 打开，表齐全", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    assert.equal(db.version, LATEST_VERSION);
    assert.equal(db.journalMode, "wal");
    const names = db.raw
      .prepare("select name from sqlite_master where type='table'")
      .all()
      .map((r) => r.name);
    for (const t of ["chats", "messages", "replies", "silences", "memories", "messages_fts"]) {
      assert.ok(names.includes(t), `缺表 ${t}`);
    }
    // triggers 也要在：FTS 靠它们同步
    const triggers = db.raw
      .prepare("select name from sqlite_master where type='trigger'")
      .all()
      .map((r) => r.name);
    assert.ok(triggers.includes("messages_ai"));
  } finally {
    db.close();
  }
});

test("db：topics 表迁移 v2 + 多话题卡存取", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    const cols = db.raw.prepare("PRAGMA table_info(topics)").all().map((r) => r.name);
    for (const c of ["title", "participants", "msg_ids", "recent", "heat", "self_involved", "updated_at"]) {
      assert.ok(cols.includes(c), `topics 缺列 ${c}`);
    }
    db.replaceTopics("群", [
      {
        id: "t1",
        title: "显卡",
        keywords: ["显卡", "涨价"],
        participants: ["阿瓜"],
        msgIds: ["m1", "m2"],
        recent: [{ who: "阿瓜", text: "显卡又涨价了" }],
        startAt: 1000,
        endAt: 2000,
        lastAt: 2000,
        heat: 2,
        selfInvolved: false,
        status: "active",
      },
      {
        id: "t2",
        title: "团建",
        keywords: ["团建"],
        participants: ["小李"],
        msgIds: [],
        recent: [],
        startAt: 3000,
        endAt: 3000,
        lastAt: 3000,
        heat: 1,
        selfInvolved: true,
        status: "closed",
      },
    ]);
    const active = db.listTopics("群", { status: "active" });
    assert.equal(active.length, 1);
    assert.equal(active[0].title, "显卡");
    assert.deepEqual(active[0].participants, ["阿瓜"]);
    assert.equal(active[0].heat, 2);
    assert.equal(db.listTopics("群").length, 2);
    // 整份替换：再存一份只剩一个
    db.replaceTopics("群", []);
    assert.equal(db.countTopics("群"), 0);
  } finally {
    db.close();
  }
});

test("db：沉默评分 unscored 查询与 outcome 回填", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    db.insertSilence({ id: "s1", chatId: "群", stage: "model_skip", ruleReason: "先听", createdAt: 1000 });
    assert.equal(db.listSilences({ unscored: true }).length, 1);
    assert.equal(db.setSilenceOutcome("s1", "wrong_missed", 2000), true);
    assert.equal(db.listSilences({ unscored: true }).length, 0);
    const row = db.raw.prepare("SELECT outcome, outcome_at FROM silences WHERE id = 's1'").get();
    assert.equal(row.outcome, "wrong_missed");
    assert.equal(row.outcome_at, 2000);
  } finally {
    db.close();
  }
});

test("db：memories 幂等 upsert 与会话查询", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    const id1 = db.upsertMemory({
      chatId: "群",
      kind: "job",
      subject: "阿瓜",
      key: "工作",
      value: "做后端",
      quote: "我在做后端",
      confidence: 0.9,
      updatedAt: 1000,
    });
    const id2 = db.upsertMemory({
      chatId: "群",
      kind: "job",
      subject: "阿瓜",
      key: "工作",
      value: "换到前端了",
      quote: "我现在写前端",
      confidence: 0.9,
      updatedAt: 2000,
    });
    assert.equal(id1, id2, "同一 subject/key 要覆盖同一行");
    assert.equal(db.countMemories("群"), 1);
    const rows = db.listMemories("群");
    assert.equal(rows[0].value, "换到前端了");
    assert.equal(rows[0].quote, "我现在写前端");
    assert.equal(db.listMemories("群", { kind: "thread" }).length, 0);
  } finally {
    db.close();
  }
});

test("db：回复评分 outcomes/feedback 写入与未评分查询", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    const replyId = db.insertReply({ chatId: "群", text: "显卡又涨了", sentAt: 1000, result: "sent" });
    assert.equal(db.unscoredReplies(0).length, 1);
    const msgs = db.messagesAfter("群", 1000, 700_000);
    assert.equal(msgs.length, 0);
    db.insertMessages("群", [{ id: "m1", text: "真的顶不住", fromMe: false, senderName: "阿瓜", at: 2000, firstSeenAt: 2000 }]);
    assert.equal(db.messagesAfter("群", 1000, 700_000).length, 1);
    db.insertOutcome({
      replyId,
      features: { replies: 1, mentions: 0, quotes: 0 },
      score: 1.5,
      computedAt: 2000,
      detail: "60s 后有人接",
    });
    db.insertFeedback({ replyId, signal: 1, label: "auto_reply", source: "auto", weight: 0.75, createdAt: 2000 });
    assert.equal(db.unscoredReplies(0).length, 0);
    assert.equal(db.countOutcomes(), 1);
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS c FROM feedback").get().c, 1);
  } finally {
    db.close();
  }
});

test("db：重复打开不会重跑迁移", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  db.close();
  const again = openDb({ file });
  try {
    const result = again.migrate();
    assert.equal(result.from, LATEST_VERSION);
    assert.equal(result.to, LATEST_VERSION);
    assert.deepEqual(result.applied, []);
  } finally {
    again.close();
  }
});

test("db：INSERT 去重靠唯一约束（同 id / 同 chat+server_id），重启后仍然生效", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    assert.equal(db.insertMessages("群", [msg({ id: "a1", serverId: "pc:1", localId: 1 })]), 1);
    assert.equal(db.insertMessages("群", [msg({ id: "a1" })]), 0);
    // 不同 id、同一个 PC local_id：唯一约束 (chat_id, server_id) 拦掉
    assert.equal(db.insertMessages("群", [msg({ id: "a1-again", serverId: "pc:1", localId: 1 })]), 0);
    assert.equal(db.countMessages("群"), 1);
  } finally {
    db.close();
  }

  const reopened = openDb({ file });
  try {
    assert.equal(reopened.insertMessages("群", [msg({ id: "a1" })]), 0);
    assert.equal(reopened.countMessages("群"), 1);
  } finally {
    reopened.close();
  }
});

test("db：recentMessages 取最近 N 条并按时间升序；recentSeen 按窗口过滤", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    const now = 10_000;
    for (let i = 0; i < 5; i++) {
      db.insertMessages("群", [
        msg({ id: `m${i}`, text: `第${i}条`, at: now - (5 - i) * 1000, firstSeenAt: now - (5 - i) * 1000 }),
      ]);
    }
    assert.deepEqual(db.recentMessages("群", 3).map((m) => m.text), ["第2条", "第3条", "第4条"]);
    // 只留最近 2 秒内的（第3、4条）
    assert.deepEqual(
      db.recentSeen("群", { limit: 40, since: now - 2_000 }).map((m) => m.text),
      ["第3条", "第4条"],
    );
  } finally {
    db.close();
  }
});

test("db：touchMessage 续去重窗口，maxMessageAt 忽略没有时间戳的消息", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    db.insertMessages("群", [msg({ id: "a1", text: "在吗", at: 1_000, firstSeenAt: 1_000 })]);
    assert.equal(db.maxMessageAt("群"), 1_000);
    db.touchMessage("群", "a1", 50_000);
    const rows = db.recentSeen("群", { limit: 10, since: 40_000 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].lastSeenAt, 50_000);
    // OCR 消息没有 at：不应把水位抬到 first_seen_at
    db.insertMessages("群", [msg({ id: "b1", text: "哈哈", firstSeenAt: 60_000 })]);
    assert.equal(db.maxMessageAt("群"), 1_000);
  } finally {
    db.close();
  }
});

test("db：replies 双写与最近 1 小时查询", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    db.insertReply({ chatId: "群", msgId: "a1", text: "在的", sentAt: 1_000 });
    db.insertReply({ chatId: "群", text: "哈哈", sticker: "开心", sentAt: 2_000, result: "partial" });
    assert.equal(db.countReplies("群"), 2);
    assert.deepEqual(db.recentReplies("群", 1_500).map((r) => r.text), ["哈哈"]);
    assert.equal(db.recentReplies("群", 0)[1].sticker, "开心");
  } finally {
    db.close();
  }
});

test("db：silences 两类 stage、幂等 id、outcome 回填", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    db.insertSilence({
      id: "s-gate",
      chatId: "群",
      stage: "engine_gate",
      ruleReason: "同一话题，先听",
      triggerMsgIds: ["m1", "m2"],
      windowStart: 1_000,
      windowEnd: 2_000,
      createdAt: 2_000,
    });
    // 同 id 重写不新增
    db.insertSilence({ id: "s-gate", chatId: "群", stage: "engine_gate", createdAt: 2_100 });
    db.insertSilence({
      id: "s-skip",
      chatId: "群",
      stage: "model_skip",
      thought: "聊不上",
      createdAt: 3_000,
    });
    assert.equal(db.countSilences({ chatId: "群" }), 2);
    assert.equal(db.countSilences({ chatId: "群", stage: "engine_gate" }), 1);

    const gate = db.listSilences({ stage: "engine_gate" })[0];
    assert.deepEqual(gate.triggerMsgIds, ["m1", "m2"]);
    assert.equal(gate.ruleReason, "同一话题，先听");

    assert.equal(db.setSilenceOutcome("s-gate", "right", 9_000), true);
    assert.equal(db.setSilenceOutcome("没有这条", "right"), false);
    assert.equal(db.listSilences({ stage: "engine_gate" })[0].outcome, "right");
  } finally {
    db.close();
  }
});

test("db：只读打开能查不能写", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  db.insertMessages("群", [msg({ id: "a1" })]);
  db.close();

  const ro = openDbReadOnly(file);
  try {
    assert.equal(ro.countMessages("群"), 1);
    assert.throws(() => ro.insertMessages("群", [msg({ id: "a2" })]), /readonly|read-only/i);
  } finally {
    ro.close();
  }
});

test("db：purgeOldMessages 只清超过保留期的原文；backup 出一份可读的副本", () => {
  const { dir, file } = tempDb();
  const db = openDb({ file });
  try {
    const now = 100 * 24 * 60 * 60 * 1000;
    db.insertMessages("群", [
      msg({ id: "old", text: "很久以前", at: now - 100 * 24 * 60 * 60 * 1000, firstSeenAt: now - 100 * 86400000 }),
      msg({ id: "new", text: "今天", at: now - 1_000, firstSeenAt: now - 1_000 }),
    ]);
    assert.equal(db.purgeOldMessages(90, now), 1);
    assert.equal(db.countMessages("群"), 1);

    const backup = db.backup(join(dir, "backup"));
    assert.ok(existsSync(backup));
    assert.ok(readdirSync(join(dir, "backup")).length >= 1);
    const copy = openDbReadOnly(backup);
    try {
      assert.equal(copy.countMessages("群"), 1);
    } finally {
      copy.close();
    }
  } finally {
    db.close();
  }
});
test("db：历史 engine_gate 沉默统一改 unknown，model_skip 不动", () => {
  const { file } = tempDb();
  const db = openDb({ file });
  try {
    db.insertSilence({ id: "g1", chatId: "群", stage: "engine_gate", outcome: "wrong_missed", createdAt: 1000 });
    db.insertSilence({ id: "m1", chatId: "群", stage: "model_skip", outcome: "right", createdAt: 2000 });
    const changed = db.reclassifyGateSilences(3000);
    assert.equal(changed, 1);
    assert.equal(db.raw.prepare("SELECT outcome FROM silences WHERE id='g1'").get().outcome, "unknown");
    assert.equal(db.raw.prepare("SELECT outcome FROM silences WHERE id='m1'").get().outcome, "right");
  } finally {
    db.close();
  }
});
