/**
 * v7.0：发送后 PC 本地库回查（假 PcSource，不碰真库）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { PcDbSentVerifier, outgoingAfter, outgoingStickerAfter, normalizeMessageText } from "../src/pc/sent-verify.ts";

function msg(over = {}) {
  return { localId: 1, text: "你好", from: "me", at: 1000, ...over };
}

test("outgoingAfter：只看 baseline 之后、from=me、文本完全相等的消息", () => {
  const msgs = [
    msg({ localId: 1, text: "好" }),
    msg({ localId: 2, text: "好", from: "other" }),
    msg({ localId: 3, text: "好呀" }),
    msg({ localId: 4, text: "好" }),
  ];
  assert.equal(outgoingAfter(msgs.slice(0, 3), "好", 1), undefined);
  assert.equal(outgoingAfter(msgs, "好", 1).localId, 4);
  assert.equal(outgoingAfter(msgs, " 好 ", 1).localId, 4);
  assert.equal(outgoingAfter(msgs, "好", 4), undefined);
});

test("normalizeMessageText：行尾/首尾空白归一", () => {
  assert.equal(normalizeMessageText("  a\r\nb  "), "a\nb");
});

test("引用回复：库里文本是「[引用 …] 正文」，quote 模式按正文后缀确认", () => {
  const msgs = [msg({ localId: 5, text: "[引用 群友甲：原消息] 测试引用正文" })];
  assert.equal(outgoingAfter(msgs, "测试引用正文", 1), undefined, "普通精确匹配不认引用前缀");
  assert.equal(outgoingAfter(msgs, "测试引用正文", 1, { quote: true }).localId, 5);
  assert.equal(outgoingAfter(msgs, "不是正文", 1, { quote: true }), undefined);
  assert.equal(outgoingAfter(msgs, "测试引用正文", 5, { quote: true }), undefined);
});

test("表情回查：只认 baseline 之后 from=me 且 type=表情 的新消息", () => {
  const msgs = [
    msg({ localId: 1, text: "[表情]", type: "表情" }),
    msg({ localId: 6, text: "[表情]", type: "表情", from: "other" }),
    msg({ localId: 7, text: "纯文字", type: "文本" }),
    msg({ localId: 8, text: "[表情]", type: "表情" }),
  ];
  assert.equal(outgoingStickerAfter(msgs, 5).localId, 8);
  assert.equal(outgoingStickerAfter(msgs.slice(0, 3), 5), undefined);
  assert.equal(outgoingStickerAfter(msgs, 8), undefined);
});

function fakeSource({ chats = [{ id: "c1", name: "测试群", kind: "group", unread: 0, lastText: "", lastFrom: "other", lastAt: 0 }], messagesByCall, healthOk = true, readReason = null } = {}) {
  let calls = 0;
  const reads = [];
  return {
    calls: () => calls,
    reads,
    async health() { return { ok: healthOk, ...(healthOk ? {} : { reason: "no db" }) }; },
    async listChats() { return chats; },
    async readChat(chat, limit) {
      reads.push({ chat, limit });
      const seq = typeof messagesByCall === "function" ? messagesByCall(calls) : messagesByCall;
      const cur = Array.isArray(seq) ? seq[Math.min(calls, seq.length - 1)] : [];
      calls++;
      return readReason ? { chat, messages: [], cursor: 0, reason: readReason } : { chat, messages: cur, cursor: Math.max(0, ...cur.map((m) => m.localId)) };
    },
  };
}

test("snapshot：找到会话并记录 readChat 的 cursor", async () => {
  const src = fakeSource({ messagesByCall: [[msg({ localId: 10 })]] });
  const v = new PcDbSentVerifier(src);
  const b = await v.snapshot("测试群");
  assert.equal(b.chat.id, "c1");
  assert.equal(b.maxLocalId, 10);
});

test("snapshot：库不健康/找不到会话 → null", async () => {
  assert.equal(await new PcDbSentVerifier(fakeSource({ healthOk: false })).snapshot("测试群"), null);
  assert.equal(await new PcDbSentVerifier(fakeSource({ chats: [] })).snapshot("测试群"), null);
});

test("verify：第二轮才出现新 outgoing → sent", async () => {
  const src = fakeSource({ messagesByCall: [[msg({ localId: 10 })], [msg({ localId: 10 }), msg({ localId: 11, text: "发出去啦" })]] });
  const v = new PcDbSentVerifier(src, { attempts: 4, pollMs: 1, sleep: async () => undefined });
  const b = { chat: { id: "c1", name: "测试群" }, maxLocalId: 10 };
  assert.equal(await v.verify(b, "发出去啦"), "sent");
  assert.equal(src.calls(), 2);
});

test("verify：旧消息/别人的消息/不同文本都不算 sent → unknown", async () => {
  const src = fakeSource({ messagesByCall: [[msg({ localId: 9, text: "发出去啦" }), msg({ localId: 10, text: "发出去啦", from: "other" }), msg({ localId: 12, text: "别的话" })]] });
  const v = new PcDbSentVerifier(src, { attempts: 3, pollMs: 0, sleep: async () => undefined });
  const r = await v.verify({ chat: { id: "c1", name: "测试群" }, maxLocalId: 10 }, "发出去啦");
  assert.equal(r, "unknown");
  assert.equal(src.calls(), 3);
});

test("verify：库不健康/读表报错 → unknown，不判 not_sent", async () => {
  const bad1 = new PcDbSentVerifier(fakeSource({ healthOk: false }), { attempts: 2, pollMs: 0, sleep: async () => undefined });
  assert.equal(await bad1.verify({ chat: { id: "c1", name: "测试群" }, maxLocalId: 0 }, "好"), "unknown");
  const bad2 = new PcDbSentVerifier(fakeSource({ readReason: "镜像分片不存在" }), { attempts: 2, pollMs: 0, sleep: async () => undefined });
  assert.equal(await bad2.verify({ chat: { id: "c1", name: "测试群" }, maxLocalId: 0 }, "好"), "unknown");
});
