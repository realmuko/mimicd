/**
 * 情景包：切段、时间轴、引用、谁还没被回、渲染。
 *
 * 这些用例就是「接话接不上」的回归网：以后改窗口/改渲染，先把这里的期望对齐。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildContextPack,
  describeNow,
  formatGap,
  looksLikeQuestion,
  parseQuote,
  renderContextPack,
  segment,
} from "../src/context/pack.ts";

const T = (s) => new Date(`2026-11-30T${s}+08:00`).getTime();
const MIN = 60 * 1000;

function msg(at, from, text, sender) {
  return { at, from, text, ...(sender ? { sender } : {}) };
}

test("formatGap：秒/分/时/天", () => {
  assert.equal(formatGap(30 * 1000), "30 秒");
  assert.equal(formatGap(4 * MIN), "4 分钟");
  assert.equal(formatGap(200 * MIN), "3 小时 20 分");
  assert.equal(formatGap(50 * 60 * MIN), "2 天 2 小时");
});

test("looksLikeQuestion：末尾问号/吗/呢/在吗", () => {
  assert.equal(looksLikeQuestion("在吗"), true);
  assert.equal(looksLikeQuestion("周末有空吗"), true);
  assert.equal(looksLikeQuestion("你说呢"), true);
  assert.equal(looksLikeQuestion("这周末我出去玩"), false);
  assert.equal(looksLikeQuestion("哈哈"), false);
});

test("parseQuote：解出被引用的人与原文，普通消息返回 null", () => {
  assert.deepEqual(parseQuote("[引用 张三：晚上吃啥] 火锅"), { who: "张三", text: "晚上吃啥" });
  assert.equal(parseQuote("晚上吃啥"), null);
});

test("segment：45 分钟以上的空档就算换了话题，不再往前带", () => {
  const messages = [
    msg(T("10:00:00"), "other", "早上好"),
    msg(T("10:02:00"), "me", "早"),
    // 空档 3 小时
    msg(T("13:00:00"), "other", "在吗"),
    msg(T("13:01:00"), "other", "问你个事"),
  ];
  const { entries, breakBeforeMs } = segment(messages, { now: T("13:05:00"), chat: "x", breakMs: 45 * MIN });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, "在吗");
  assert.equal(entries[1].latest, true);
  assert.ok(breakBeforeMs >= 170 * MIN, `breakBeforeMs=${breakBeforeMs}`);
});

test("segment：maxMessages 从最老的截断", () => {
  const messages = Array.from({ length: 30 }, (_, i) => msg(T("10:00:00") + i * MIN, "other", `第${i}条`));
  const { entries } = segment(messages, { now: T("11:00:00"), chat: "x", maxMessages: 10 });
  assert.equal(entries.length, 10);
  assert.equal(entries[0].text, "第20条");
});

test("buildContextPack：对方连发两条、我那句被接住了", () => {
  const messages = [
    msg(T("20:00:00"), "me", "看情况"),
    msg(T("20:10:00"), "other", "在吗"),
    msg(T("20:11:00"), "other", "问你个事"),
  ];
  const pack = buildContextPack(messages, { now: T("20:15:00"), chat: "阿明", kind: "dm" });
  assert.equal(pack.myLastWasAnswered, true);
  assert.equal(pack.lastMine.text, "看情况");
  assert.equal(pack.unanswered.count, 2);
  assert.equal(pack.unanswered.asks, true);
});

test("buildContextPack：群聊 speaker 统计 + 群成员昵称", () => {
  const messages = [
    msg(T("20:00:00"), "other", "有人打游戏吗", "张三"),
    msg(T("20:00:30"), "other", "带我一个", "李四"),
    msg(T("20:01:00"), "other", "我也来", "张三"),
  ];
  const pack = buildContextPack(messages, { now: T("20:05:00"), chat: "群", kind: "group" });
  assert.deepEqual(pack.speakers, [
    { who: "张三", count: 2 },
    { who: "李四", count: 1 },
  ]);
  assert.equal(pack.entries[0].who, "张三");
});

test("buildContextPack：没有 me 消息时用 ownRecent 兜底", () => {
  const pack = buildContextPack([msg(T("20:00:00"), "other", "昨天那个链接再发下")], {
    now: T("20:05:00"),
    chat: "阿明",
    ownRecent: ["上次那串"],
  });
  assert.equal(pack.lastMine.text, "上次那串");
  assert.equal(pack.lastMine.at, 0);
});

test("renderContextPack：带时间轴、空档、最新标记、引用", () => {
  const messages = [
    msg(T("09:00:00"), "other", "早上好"),
    msg(T("09:01:00"), "me", "早啊"),
    msg(T("13:00:00"), "other", "[引用 我：早啊] 下午了兄弟"),
  ];
  // 切段把更早的「我：早啊」切掉了 —— 真实链路里这由 ownedRecent/world.ownReplies 兜底
  const pack = buildContextPack(messages, {
    now: T("21:30:00"),
    chat: "阿明",
    kind: "dm",
    breakMs: 45 * MIN,
    ownRecent: ["早啊"],
  });
  const text = renderContextPack(pack);
  assert.match(text, /现在是 11-30 21:30（周一，晚上）/);
  assert.match(text, /上一段对话是 3 小时 59 分前，已经断了/);
  assert.match(text, /13:00 对方：〔回 我「早啊」〕下午了兄弟   ← 最新这句/);
  assert.match(text, /你最后说的是「早啊」/);
});

test("describeNow：时段划分", () => {
  assert.match(describeNow(T("03:00:00")), /凌晨/);
  assert.match(describeNow(T("07:30:00")), /早上/);
  assert.match(describeNow(T("13:00:00")), /中午/);
  assert.match(describeNow(T("23:30:00")), /深夜/);
});
test("renderContextPack：写出「你最后说的」和「再往前你说过」", () => {
  const messages = [
    msg(T("10:00:00"), "me", "先说我自己的事"),
    msg(T("10:01:00"), "other", "听着呢", "阿瓜"),
    msg(T("10:05:00"), "me", "再补一句"),
    msg(T("10:06:00"), "other", "行", "阿瓜"),
  ];
  const pack = buildContextPack(messages, { now: T("10:10:00"), chat: "群", kind: "group", breakMs: 6 * 3600_000 });
  const text = renderContextPack(pack);
  assert.match(text, /你最后说的是「再补一句」/);
  assert.match(text, /再往前你说过「先说我自己的事」/);
  assert.match(text, /这段是连着聊下来的（11-30 10:00 到 11-30 10:06，4 条）/);
});
