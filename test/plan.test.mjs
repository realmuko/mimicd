/** 4.2 计划：校验 + /pending/plan 执行（多条、延迟、写回状态）。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizePlan } from "../src/daemon/plan.ts";
import { startDaemonServer } from "../src/daemon/server.ts";
import { PendingQueue } from "../src/daemon/pending.ts";
import { World } from "../src/world/state.ts";
import { EventLog, readEvents } from "../src/eventlog.ts";

test("normalizePlan：最多 3 条、第一条不延迟、speak=false 清空消息", () => {
  const r = normalizePlan({
    speak: true,
    messages: [
      { text: "a", afterMs: 999 },
      { text: "b", afterMs: 10 },
      { text: "c", afterMs: 10 },
      { text: "d", afterMs: 10 },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.messages.length, 3, "最多三条");
  assert.equal(r.plan.messages[0].afterMs, 0, "第一条不延迟");
  assert.equal(r.plan.messages[1].afterMs, 10);

  const off = normalizePlan({ speak: false, reason: "不想接", messages: [{ text: "x" }] });
  assert.equal(off.ok, true);
  assert.equal(off.plan.speak, false);
  assert.deepEqual(off.plan.messages, []);

  assert.equal(normalizePlan({ speak: true, messages: [] }).ok, false);
  assert.equal(normalizePlan({ speak: true, messages: [{ text: "" }] }).ok, false);
});

test("normalizePlan：know/intent 透传，非法 know 丢掉", () => {
  const r = normalizePlan({ speak: true, know: "no", intent: "不懂就问", messages: [{ text: "这是啥" }] });
  assert.equal(r.ok, true);
  assert.equal(r.plan.know, "no");
  assert.equal(r.plan.intent, "不懂就问");
  const bad = normalizePlan({ speak: true, know: "maybe", messages: [{ text: "x" }] });
  assert.equal(bad.ok, true);
  assert.equal(bad.plan.know, undefined);
});

test("/pending/plan：按计划发多条、写回 topic/wantToSay、清掉待办", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plan-"));
  const log = new EventLog({ file: join(dir, "run.jsonl"), run: "r-plan" });
  const world = new World();
  const pending = new PendingQueue();
  const sent = [];
  const deps = {
    world,
    pending,
    eventLog: log,
    eventFile: join(dir, "run.jsonl"),
    state: { paused: false, dryRun: false, startedAt: Date.now() },
    control: async () => ({ ok: true, message: "" }),
    probe: async () => ({ focus: "", page: "list", online: true }),
    sendReply: async (_chat, kind) => {
      sent.push(kind.text ?? `表情:${kind.stickerMood}`);
      return kind.text
        ? { ok: true, textSent: true }
        : { ok: true, stickerSent: true };
    },
    onReplied: async () => {},
    perChatCooldownMs: 1000,
    maxReplyChars: 200,
    auto: { async tick() { return { acted: false, reason: "test", ms: 0 }; } },
  };
  const d = await startDaemonServer(deps, { port: 0 });
  try {
    const item = pending.add({ chat: "张三", kind: "dm", messages: [{ from: "other", text: "在吗" }] });
    const res = await fetch(`http://127.0.0.1:${d.port}/pending/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: item.id,
        plan: {
          speak: true,
          topic: "显卡",
          wantToSay: "下次问预算",
          messages: [{ text: "第一条" }, { text: "补一句", afterMs: 5 }, { stickerMood: "无语" }],
        },
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(sent, ["第一条", "补一句", "表情:无语"], "按顺序发三条");

    const state = world.chat("张三");
    assert.equal(state.topic, "显卡", "topic 写回会话状态");
    assert.equal(state.wantToSay, "下次问预算");
    assert.equal(pending.list().length, 0, "待办要出队");

    const executed = readEvents(log.file).filter((e) => e.kind === "plan.executed");
    assert.equal(executed.length, 1);
    assert.equal(executed[0].data.parts, 3);

    // speak=false：直接跳过，不发送
    sent.length = 0;
    const item2 = pending.add({ chat: "张三", kind: "dm", messages: [{ from: "other", text: "又来了" }] });
    const off = await fetch(`http://127.0.0.1:${d.port}/pending/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: item2.id, plan: { speak: false, reason: "这话题不接" } }),
    });
    assert.equal(off.status, 200);
    assert.equal(sent.length, 0, "不说话就不发");
    assert.equal(pending.list().length, 0);
    assert.ok(readEvents(log.file).some((e) => e.kind === "intent.skipped" && e.data.reason === "这话题不接"));
  } finally {
    await d.close();
  }
});