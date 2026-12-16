import test from "node:test";
import assert from "node:assert/strict";

import { renderTopicCards, updateTopics } from "../src/context/topics.ts";

function m(text, over = {}) {
  return { text, from: "other", sender: "阿瓜", at: 1000, ...over };
}

test("话题跟踪：同时在聊的两条线会分成两个话题", () => {
  const now = 10_000;
  const topics = updateTopics(
    [],
    [
      m("显卡又涨价了", { at: 1000 }),
      m("团建改到周末了", { sender: "小李", at: 2000 }),
      m("显卡什么时候降价", { at: 3000 }),
      m("团建预算砍了", { sender: "小李", at: 4000 }),
    ],
    { now },
  );
  const active = topics.filter((t) => t.status === "active");
  assert.equal(active.length, 2, JSON.stringify(active.map((t) => t.title)));
  assert.ok(active.some((t) => t.title.includes("显卡")), JSON.stringify(active.map((t) => t.title)));
  assert.ok(active.some((t) => t.title.includes("团建")), JSON.stringify(active.map((t) => t.title)));
  assert.equal(active.find((t) => t.title.includes("显卡"))?.heat, 2);
});

test("话题跟踪：引用话题里的原话，换个人也能归到同一话题", () => {
  const now = 10_000;
  let topics = updateTopics([], [m("显卡又涨价了", { at: 1000 })], { now });
  topics = updateTopics(
    topics,
    [m("[引用 阿瓜：显卡又涨价了] 真的顶不住", { sender: "小李", at: 5000 })],
    { now },
  );
  const active = topics.filter((t) => t.status === "active");
  assert.equal(active.length, 1);
  assert.equal(active[0].participants.sort().join(","), "小李,阿瓜");
  assert.equal(active[0].heat, 2);
});

test("话题跟踪：短反应并到 2 分钟内最近的话题，不单独开一条", () => {
  const now = 10_000;
  let topics = updateTopics([], [m("今晚打刀塔吗", { at: 1000 })], { now });
  topics = updateTopics(topics, [m("好", { sender: "小李", at: 2000 })], { now });
  assert.equal(topics.filter((t) => t.status === "active").length, 1);
  assert.equal(topics[0].heat, 2);
});

test("话题跟踪：她自己开的话题会记 selfStarted/followUp，别人接了才清", () => {
  const now = 2000;
  let topics = updateTopics([], [m("今晚开黑吗", { from: "me", at: 1000 })], { now, followUpMs: 600_000 });
  assert.equal(topics[0].selfStarted, true);
  assert.equal(topics[0].followUpAt, 601_000);
  assert.match(renderTopicCards(topics, now), /你开的头，还没人接/);

  topics = updateTopics(topics, [m("来啊", { sender: "小李", at: 3000 })], { now: 4000, followUpMs: 600_000 });
  assert.equal(topics[0].followUpAt, 0, "有人接了就不该再按「没人接」提醒");
});

test("话题跟踪：45 分钟没消息就关掉；新话题另开", () => {
  const now = 60 * 60_000;
  let topics = updateTopics([], [m("显卡又涨价了", { at: 1000 })], { now: 2000 });
  topics = updateTopics(topics, [m("团建改周末", { sender: "小李", at: now })], { now });
  const active = topics.filter((t) => t.status === "active");
  assert.equal(active.length, 1, JSON.stringify(topics.map((t) => [t.title, t.status])));
  assert.ok(active[0].title.includes("团建"));
  assert.ok(topics.some((t) => t.status === "closed"));
});

test("话题跟踪：旧话题被重新提起会重新打开并标记", () => {
  const t0 = 1000;
  let topics = updateTopics([], [m("显卡又涨价了", { at: t0 })], { now: t0 + 1000, idleCloseMs: 10_000 });
  // 放到过期，关闭
  topics = updateTopics(topics, [], { now: t0 + 60_000, idleCloseMs: 10_000 });
  assert.equal(topics[0].status, "closed");

  const t1 = t0 + 2 * 60 * 60_000;
  topics = updateTopics(topics, [m("显卡现在多少钱", { at: t1 })], { now: t1, idleCloseMs: 10_000 });
  const active = topics.filter((t) => t.status === "active");
  assert.equal(active.length, 1, JSON.stringify(topics.map((t) => [t.title, t.status])));
  assert.equal(active[0].reopenedAt, t1);
  assert.match(renderTopicCards(topics, t1), /旧话题重新提起/);
});

test("话题跟踪：聊太久且已安静的话题会结束", () => {
  const now = 5 * 60 * 60_000;
  const topics = updateTopics(
    [
      {
        id: "old",
        title: "老话题",
        keywords: ["老话题"],
        participants: ["阿瓜"],
        msgIds: [],
        recent: [],
        startAt: now - 4 * 60 * 60_000,
        endAt: now - 6 * 60_000,
        lastAt: now - 6 * 60_000,
        heat: 3,
        selfInvolved: false,
        status: "active",
      },
    ],
    [],
    { now, maxAgeMs: 3 * 60 * 60_000 },
  );
  assert.equal(topics[0].status, "closed");
});

test("话题跟踪：高度重合的碎片话题会合并", () => {
  const now = 10_000;
  const base = {
    title: "显卡涨价",
    keywords: ["显卡", "涨价"],
    participants: ["阿瓜"],
    msgIds: [],
    recent: [],
    startAt: 1000,
    endAt: 2000,
    lastAt: 2000,
    heat: 2,
    selfInvolved: false,
    status: "active",
  };
  const topics = updateTopics(
    [
      { ...base, id: "a" },
      { ...base, id: "b", title: "显卡又涨", keywords: ["显卡", "又涨", "涨价"], participants: ["小李"], lastAt: 3000, heat: 3 },
    ],
    [],
    { now },
  );
  const active = topics.filter((t) => t.status === "active");
  assert.equal(active.length, 1, JSON.stringify(topics.map((t) => [t.title, t.status])));
  assert.equal(active[0].heat, 5);
  assert.ok(active[0].participants.includes("小李"));
});

test("话题跟踪：活跃话题不超过 maxActive", () => {
  const now = 100_000;
  const msgs = Array.from({ length: 8 }, (_, i) =>
    m(`完全无关的新词${i}${i}${i}`, { sender: `人${i}`, at: i * 1000 + 1000 }),
  );
  const topics = updateTopics([], msgs, { now, maxActive: 3 });
  assert.ok(topics.filter((t) => t.status === "active").length <= 3);
});

test("话题卡渲染：带标题/参与人/最近原文", () => {
  const now = 10_000;
  const topics = updateTopics(
    [],
    [m("显卡又涨价了", { at: 1000 }), m("团建改到周末", { sender: "小李", at: 2000 })],
    { now },
  );
  const text = renderTopicCards(topics, now);
  assert.match(text, /群里现在同时在聊/);
  assert.match(text, /显卡/);
  assert.match(text, /团建/);
  assert.match(text, /阿瓜/);
  assert.match(text, /先选一个话题/);
});