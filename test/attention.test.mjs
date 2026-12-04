/**
 * 注意力（v4.1 P1）：三档判定 + 1/16 衰减。
 *
 * 这里钉三件事：
 *  1) 点名/引用/私聊是 must，预算用完也挡不住；
 *  2) 没点名的群聊在预算用完时 skip，而且理由要能落进事件流；
 *  3) 预算的加减夹在 0..1，开关关着时 policy 行为逐字不变。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { scoreAttention, callsMe } from "../src/policy/attention.ts";
import { decide } from "../src/policy/policy.ts";
import { World } from "../src/world/state.ts";

const NOON = new Date(2026, 10, 30, 12, 0, 0).getTime();

function chatState(overrides = {}) {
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
    ...overrides,
  };
}

function fresh(text, from = "other", sender = "阿瓜") {
  return { id: "id-" + text, text, from, firstSeenAt: 0, source: "pc", y: 500, sender };
}

test("callsMe：@ / 名字 / 引用我 都能认出来", () => {
  assert.deepEqual(callsMe("@阿鱼 在吗", ["阿鱼"]), ["at", "name:阿鱼"]);
  assert.deepEqual(callsMe("阿鱼呢", ["阿鱼"]), ["name:阿鱼"]);
  assert.ok(callsMe("[引用 阿鱼：早] 嗯", ["阿鱼"]).includes("quote-me"));
  assert.deepEqual(callsMe("今天吃啥", ["阿鱼"]), []);
});

test("scoreAttention：私聊 / 点名是 must", () => {
  assert.equal(scoreAttention({ kind: "dm", messages: [], selfNames: [], now: NOON }).action, "must");
  const r = scoreAttention({
    kind: "group",
    messages: [{ from: "other", text: "@阿鱼 在吗" }],
    selfNames: ["阿鱼"],
    budget: 0,
    now: NOON,
  });
  assert.equal(r.action, "must", "预算用完，被点名也要看");
  assert.match(r.reason, /被点名/);
});

test("scoreAttention：没点名 + 预算见底 → skip；有预算 → may", () => {
  const base = { kind: "group", messages: [{ from: "other", text: "今天好热" }], selfNames: ["阿鱼"], now: NOON };
  assert.equal(scoreAttention({ ...base, budget: 0 }).action, "skip");
  assert.equal(scoreAttention({ ...base, budget: 0.5 }).action, "may");
});

test("policy：attention 关着 → 行为和以前一样", () => {
  const d = decide({
    now: NOON,
    chat: chatState({ talkBudget: 0 }),
    fresh: [fresh("今天好热")],
    config: { quietHours: null, whitelist: [], mergeWindowMs: 0, attention: { enabled: false } },
  });
  assert.equal(d.reply, true, "没开就不该被预算拦");
});

test("policy：attention 开着 + 预算见底 + 没点名 → skip，并带 attentionSkip", () => {
  const d = decide({
    now: NOON,
    chat: chatState({ talkBudget: 0 }),
    fresh: [fresh("今天好热")],
    config: { quietHours: null, whitelist: [], mergeWindowMs: 0, attention: { enabled: true, talkValue: 1 } },
  });
  assert.equal(d.reply, false, d.reason);
  assert.equal(d.attentionSkip, true);
  assert.match(d.reason, /歇/);
  assert.equal(d.attention?.action, "skip");
});

test("policy：attention 开着 + 被 @ → 预算见底也放行，且不交判断", () => {
  const d = decide({
    now: NOON,
    chat: chatState({ talkBudget: 0 }),
    fresh: [fresh("@阿鱼 在吗")],
    config: {
      quietHours: null,
      whitelist: [],
      mergeWindowMs: 6000,
      selfNames: ["阿鱼"],
      attention: { enabled: true, talkValue: 1 },
    },
  });
  assert.equal(d.reply, true, d.reason);
  assert.equal(d.needsJudgment, undefined, "被点名不需要再判断");
});

test("World：预算扣到 0 就停住，恢复不超过 1", () => {
  const w = new World();
  w.patch("群", { kind: "group" });
  assert.equal(w.chat("群").talkBudget, undefined);
  for (let i = 0; i < 20; i++) w.spendBudget("群", 1 / 16);
  assert.equal(w.chat("群").talkBudget, 0);
  for (let i = 0; i < 20; i++) w.recoverBudget("群", 1 / 16);
  assert.equal(w.chat("群").talkBudget, 1);
});
test("World：预算见底后先歇 16 轮，歇完才恢复；歇着时 policy 直接 skip", () => {
  const w = new World();
  w.patch("群", { kind: "group", talkBudget: 0 });
  assert.equal(w.restBudget("群", 16, 1), 16, "第一轮进入休息");
  for (let i = 0; i < 15; i++) w.restBudget("群", 16, 1);
  assert.equal(w.chat("群").talkRest, 1);
  assert.equal(w.chat("群").talkBudget, 0, "歇着期间预算不涨");
  w.restBudget("群", 16, 1);
  assert.equal(w.chat("群").talkRest, 0);
  assert.equal(w.chat("群").talkBudget, 1, "歇完恢复满预算");

  const d = decide({
    now: NOON,
    chat: chatState({ talkBudget: 1, talkRest: 5 }),
    fresh: [fresh("今天好热")],
    config: { quietHours: null, whitelist: [], mergeWindowMs: 0, attention: { enabled: true } },
  });
  assert.equal(d.reply, false);
  assert.equal(d.attentionSkip, true);
  assert.match(d.reason, /还剩 5 轮/);
});

test("policy：最后一条是我，但这条里有 @我 → 不能拒", () => {
  const now = Date.now();
  const mention = {
    id: "m1",
    text: "@阿鱼 收录一下",
    from: "other",
    sender: "👾",
    firstSeenAt: now - 2000,
    source: "pc",
    y: 1,
  };
  const mine = { id: "m2", text: "我刚说了一句", from: "me", firstSeenAt: now - 1000, source: "pc", y: 2 };
  const d = decide({
    now: NOON,
    chat: chatState({ kind: "group", lastFrom: "me", replies: [] }),
    fresh: [mine],
    unsent: [mention],
    config: {
      quietHours: null,
      whitelist: [],
      mergeWindowMs: 0,
      selfNames: ["阿鱼"],
      attention: { enabled: true, talkValue: 1 },
    },
  });
  assert.equal(d.reply, true, d.reason);
  assert.equal(d.needsJudgment, undefined);
});
