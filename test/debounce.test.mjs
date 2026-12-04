/**
 * 防抖四档（v4.1 P1.5）：同人续发 / 换人 / 安静开批 / 整批上限。
 *
 * 用 firstSeenAt 当时间轴（PC 分支 4 秒一拍，等的是"下一拍能不能看全"）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { DEBOUNCE_PRESETS, debounceWait } from "../src/policy/debounce.ts";
import { decide } from "../src/policy/policy.ts";

const T = 1_700_000_000_000;

function m(text, sender, seenAt, from = "other") {
  return { from, text, sender, firstSeenAt: seenAt };
}

test("natural：同一个人续发 → 等 2.5s", () => {
  const w = debounceWait([m("我先说", "阿瓜", T), m("再补一句", "阿瓜", T + 5000)], T + 6000, "natural");
  assert.ok(w);
  assert.equal(w.until, T + 7500);
  assert.equal(w.waitMs, 1500);
  assert.match(w.reason, /同一个人还在续发/);
});

test("natural：换人 → 只等 1s（别插嘴打断别人）", () => {
  const w = debounceWait([m("阿瓜说的", "阿瓜", T), m("小李说的", "小李", T + 5000)], T + 5000, "natural");
  assert.ok(w);
  assert.equal(w.until, T + 6000);
  assert.match(w.reason, /换人/);
});

test("natural：空了很久之后的第一条 → 安静档 2.5s", () => {
  const w = debounceWait([m("在吗", "阿瓜", T)], T, "natural");
  assert.ok(w);
  assert.equal(w.until, T + DEBOUNCE_PRESETS.natural.quietMs);
});

test("整批上限：一直有人说，也不能无限等", () => {
  const msgs = [
    m("第一条", "阿瓜", T),
    m("第二条", "阿瓜", T + 3000),
    m("第三条", "阿瓜", T + 6000),
    m("第四条", "阿瓜", T + 9500),
  ];
  const w = debounceWait(msgs, T + 9600, "natural");
  assert.ok(w);
  assert.equal(w.until, T + DEBOUNCE_PRESETS.natural.capMs, "到 10s 上限必须放行");
});

test("已经等够 → null（可以处理了）", () => {
  const msgs = [m("在吗", "阿瓜", T)];
  assert.equal(debounceWait(msgs, T + 3000, "natural"), null);
});

test("只算对方的消息：自己刚发的那条不拖住下一句", () => {
  const msgs = [m("我说的", undefined, T, "me"), m("对方说的", "阿瓜", T)];
  const w = debounceWait(msgs, T + 100, "natural");
  assert.ok(w);
  assert.equal(w.until, T + DEBOUNCE_PRESETS.natural.quietMs);
});

test("policy：配了 debounce 就用四档，不再走老的 6s 窗口", () => {
  function chatState(over = {}) {
    return {
      name: "家庭群",
      kind: "group",
      unread: 1,
      lastText: "在吗",
      lastFrom: "other",
      lastSeenAt: 0,
      replies: [],
      cooldownUntil: 0,
      seen: [],
      ...over,
    };
  }
  function fresh(text, seenAt) {
    return { id: "id-" + text, text, from: "other", sender: "阿瓜", firstSeenAt: seenAt, source: "pc", y: 500 };
  }
  const base = {
    quietHours: null,
    whitelist: [],
    mergeWindowMs: 0,
    selfNames: [],
    debounce: { mode: "natural" },
  };
  const now = T + 1000;
  const early = decide({ now, chat: chatState(), fresh: [fresh("在吗", T)], config: base });
  assert.equal(early.reply, false);
  assert.match(early.reason, /防抖/);

  const late = decide({ now: T + 3000, chat: chatState(), fresh: [fresh("在吗", T)], config: base });
  assert.equal(late.reply, true, late.reason);
});

test("policy：没配 debounce 时，老 mergeWindow 行为不变", () => {
  const chat = {
    name: "家庭群",
    kind: "group",
    unread: 1,
    lastText: "在吗",
    lastFrom: "other",
    lastSeenAt: 0,
    replies: [],
    cooldownUntil: 0,
    seen: [],
  };
  const d = decide({
    now: T + 1000,
    chat,
    fresh: [{ id: "a", text: "在吗", from: "other", sender: "阿瓜", firstSeenAt: T, source: "pc", y: 1 }],
    config: { quietHours: null, whitelist: [], mergeWindowMs: 6000, selfNames: [] },
  });
  assert.equal(d.reply, false);
  assert.match(d.reason, /合并窗口/);
});