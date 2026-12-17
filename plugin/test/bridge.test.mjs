import test from "node:test";
import assert from "node:assert/strict";

import { PendingBridge, formatPendingPrompt, pickNewItems, resolveChatSession, sessionErrorStreak } from "../lib/bridge.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pendingItem(id, extra = {}) {
  const now = Date.now();
  return {
    id,
    chat: "摸鱼闲聊群",
    kind: "group",
    createdAt: now,
    expiresAt: now + 300000,
    needsJudgment: true,
    messages: [
      { from: "other", text: "在吗", sender: "阿瓜" },
      { from: "me", text: "在" },
      { from: "other", text: "你看这个", sender: "BX" },
    ],
    ...extra,
  };
}

function fakeEngine(items, moods = { 无语: 2, 开心: 1 }) {
  const calls = { pending: 0, stickers: 0 };
  return {
    calls,
    async pending() {
      calls.pending++;
      const list = typeof items === "function" ? items() : items;
      return { ok: true, items: list };
    },
    async stickers() {
      calls.stickers++;
      return { ok: true, moods };
    },
  };
}

function fakeSchedule({ fail = false, hang = false } = {}) {
  const calls = [];
  return {
    calls,
    create(...args) {
      calls.push(args);
      if (hang) return new Promise(() => {});
      if (fail) return Promise.reject(new Error("schedule down"));
      return Promise.resolve({ ok: true });
    },
  };
}

test("prompt：群聊显示「昵称：内容」、不要求 @、带工具和待办 id", () => {
  const item = pendingItem("id-123");
  const prompt = formatPendingPrompt(item, { 无语: 2 });

  assert.match(prompt, /其他人名字就是发这句话的人/);
  assert.match(prompt, /别把别的群\/私聊里的事带进来/, "要写明不串话题");
  assert.match(prompt, /阿瓜：在吗/);
  assert.match(prompt, /BX：你看这个/);
  assert.match(prompt, /我：在/);
  assert.match(prompt, /不用等 @/);
  assert.match(prompt, /完全插不上、或者会打断别人正事时才跳过/);
  assert.doesNotMatch(prompt, /必须 ?@/);
  assert.match(prompt, /wechat_reply_pending/);
  assert.match(prompt, /wechat_skip_pending/);
  assert.match(prompt, /id-123/);
  assert.match(prompt, /无语 2 张/);
});

test("prompt：身份契约进提示词，明确「普通状态可以、答应联机不行」", () => {
  const prompt = formatPendingPrompt(pendingItem("id-contract"));
  assert.match(prompt, /身份契约/);
  assert.match(prompt, /普通的个人状态\/经历可以说/);
  assert.match(prompt, /不能声称自己真的能和群里人一起活动/);
  assert.match(prompt, /不能答应「算我一个」/);
  assert.match(prompt, /是不是在答应\/声称参加我做不到的活动/);
});

test("prompt：把引擎的局面包渲染出来（时间轴/谁在回谁/你上一句）", () => {
  const item = pendingItem("id-ctx", { context: "现在是 12-12 22:10。\n22:01 阿瓜：今晚还打么\n22:03 我：打，等我十分钟\n22:05 阿瓜：〔回 我「打」〕行" });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /这段对话的局面/);
  assert.match(prompt, /谁在回谁/);
  assert.match(prompt, /22:03 我：打，等我十分钟/);
  assert.match(prompt, /最新的几条原文/);
});

test("prompt：对话态 active 走正常回合，不再「默认不说」", () => {
  const item = pendingItem("id-act", {
    conversation: "active",
    briefing: true,
    briefingGapMin: 1,
    newMessageCount: 1,
    lastOwn: "打，等我十分钟",
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /对话态：进行中/);
  assert.match(prompt, /接着你上一句的一来一回/);
  assert.match(prompt, /一次只回一个回合/);
  assert.match(prompt, /别用放之四海而皆准的俏皮话/);
  assert.match(prompt, /不超过 100 字/);
  assert.doesNotMatch(prompt, /1\) 不说话（默认）/);
});

test("prompt：有图片时提示调 wechat_read_image，并说清 which 用法", () => {
  const item = pendingItem("id-img", {
    messages: [{ from: "other", text: "[图片]", sender: "阿瓜" }],
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /wechat_read_image/);
  assert.match(prompt, /默认看最后一张/);
  assert.match(prompt, /别猜内容/);
});

test("prompt：多话题卡进提示词，要求先选话题再回", () => {
  const item = pendingItem("id-topics", {
    topics: "群里现在同时在聊这些：\n[1] 显卡涨价（阿瓜 · 2 条）\n    阿瓜：显卡又涨价了\n[2] 团建改期（小李 · 1 条）\n    小李：团建改到周末",
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /群里正在聊（可能同时有好几个话题/);
  assert.match(prompt, /显卡涨价/);
  assert.match(prompt, /团建改期/);
  assert.match(prompt, /先选一个话题/);
  assert.match(prompt, /不要在一个回复里挨个接/);
});

test("prompt：话题模式不写死 10 分钟，按话题进展接", () => {
  const item = pendingItem("id-tmode", {
    briefing: true,
    briefingMode: "topic",
    topics: "群里现在同时在聊这些：\n[1] 显卡涨价（阿瓜 · 2 条）",
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /话题有新进展/);
  assert.match(prompt, /不按固定间隔/);
  assert.match(prompt, /不要复述\/同义改写/);
  assert.match(prompt, /复述\/同义改写不算推进/);
  assert.doesNotMatch(prompt, /引擎大约每 10 分钟/);
});

test("prompt：引擎预读的图片描述会直接给模型，不再要求它自己调工具", () => {
  const item = pendingItem("id-img2", {
    messages: [{ from: "other", text: "[图片]", sender: "阿瓜" }],
    imageNote: "一张微信聊天截图：群里在聊显卡涨价，阿瓜发了一张价格表。",
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /图片内容（引擎已经先看了/);
  assert.match(prompt, /显卡涨价/);
  assert.doesNotMatch(prompt, /必须先调用 wechat_read_image/);
});

test("prompt：自动识图失败时明确说没读出，不让模型猜", () => {
  const item = pendingItem("id-img3", {
    messages: [{ from: "other", text: "[图片]", sender: "阿瓜" }],
    imageError: "这一屏没看到对方发的图片",
  });
  const prompt = formatPendingPrompt(item);
  assert.match(prompt, /图片没读出来/);
  assert.match(prompt, /别猜图里是什么/);
});

test("prompt：私聊用「对方」，不出现群聊接话引导", () => {
  const prompt = formatPendingPrompt(
    pendingItem("id-9", { kind: "dm", chat: "阿杰", needsJudgment: false, messages: [{ from: "other", text: "hi" }] }),
  );
  assert.match(prompt, /「对方」是聊天对象/);
  assert.match(prompt, /对方：hi/);
  assert.doesNotMatch(prompt, /不用等 @/);
});

test("prompt：简报模式第一动作是「不说（默认）/ 接一句」，且不再劝她别沉默", () => {
  const item = pendingItem("id-brief", {
    briefing: true,
    lastOwn: "刚刚说过一句",
    briefingGapMin: 5,
    newMessageCount: 6,
  });
  const prompt = formatPendingPrompt(item, { 无语: 2 });

  assert.match(prompt, /这次是「简报」，不是必须回的消息/);
  assert.match(prompt, /1\) 不说话（默认）/);
  assert.match(prompt, /直接结束本轮，不调用任何工具/);
  assert.match(prompt, /2\) 接一句/);
  assert.match(prompt, /你上一条发的是：「刚刚说过一句」/);
  assert.match(prompt, /6 条新消息/);
  assert.match(prompt, /直接结束本轮，不用调任何工具/);
  assert.doesNotMatch(prompt, /但也别反过来一直不吭声/, "简报模式不能再给「必须接」的推力");
  assert.match(prompt, /id-brief/);
});

test("prompt：非简报模式保持 v5 的接话引导", () => {
  const prompt = formatPendingPrompt(pendingItem("id-old"));
  assert.match(prompt, /但也别反过来一直不吭声/);
  assert.match(prompt, /不想回就调用 wechat_skip_pending/);
});

test("pickNewItems 跳过见过的 id", () => {
  const seen = new Set(["a"]);
  const fresh = pickNewItems(seen, [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(fresh.map((i) => i.id), ["b"]);
});

test("同一批待办只叫醒一次，消失的 id 会被清掉", async () => {
  let items = [pendingItem("a1"), pendingItem("a2")];
  const engine = fakeEngine(() => items);
  const schedule = fakeSchedule();
  const bridge = new PendingBridge({ engine, sessionId: "session-1", schedule, intervalMs: 99999 });

  assert.equal(await bridge.pollOnce(), 2);
  assert.equal(schedule.calls.length, 2);
  assert.equal(await bridge.pollOnce(), 0);
  assert.equal(schedule.calls.length, 2);

  items = [];
  await bridge.pollOnce();
  assert.equal(bridge.status().pendingSeen, 0);
});

test("叫醒失败会重试，最多 3 次后放弃（不会每拍刷一辈子）", async () => {
  const engine = fakeEngine([pendingItem("bad")]);
  const schedule = fakeSchedule({ fail: true });
  const logs = [];
  const bridge = new PendingBridge({
    engine,
    sessionId: "session-1",
    schedule,
    wakeTimeoutMs: 500,
    log: (m) => logs.push(m),
  });

  await bridge.pollOnce(); // 第 1 次：现代签名 + 旧签名各失败一次
  await bridge.pollOnce(); // 第 2 次
  await bridge.pollOnce(); // 第 3 次：达到上限，放弃
  const callsAfterThree = schedule.calls.length;
  assert.equal(callsAfterThree, 6);

  await bridge.pollOnce(); // 已放弃：不再叫
  assert.equal(schedule.calls.length, callsAfterThree);
  assert.equal(bridge.status().wakes, 0);
  assert.match(logs.join("\n"), /走直连兜底|放弃这条/);
  assert.match(logs.join("\n"), /3 次/);
});

test("叫醒超时算失败，不会再拿旧签名重复唤醒", async () => {
  const engine = fakeEngine([pendingItem("slow")]);
  const schedule = fakeSchedule({ hang: true });
  const bridge = new PendingBridge({ engine, sessionId: "session-1", schedule, wakeTimeoutMs: 40 });

  await bridge.pollOnce();
  assert.equal(schedule.calls.length, 1);

  await bridge.pollOnce();
  await bridge.pollOnce();
  assert.equal(schedule.calls.length, 3); // 超时路径每次都只调一次

  await bridge.pollOnce();
  assert.equal(schedule.calls.length, 3); // 放弃
});

test("看门狗：超过 stallMs 才复位，复位后下一轮能照常跑", async () => {
  const resolvers = [];
  const engine = {
    async pending() {
      return await new Promise((resolve) => resolvers.push(resolve));
    },
    async stickers() {
      return { moods: {} };
    },
  };
  const logs = [];
  const bridge = new PendingBridge({
    engine,
    sessionId: "session-1",
    schedule: fakeSchedule(),
    stallMs: 40,
    log: (m) => logs.push(m),
  });

  const first = bridge.pollOnce();
  assert.equal(bridge.unstick(), false); // 还没到 40ms
  await sleep(60);
  assert.equal(bridge.unstick(), true);
  assert.equal(bridge.status().watchdogResets, 1);
  assert.match(logs.join("\n"), /看门狗/);

  const second = bridge.pollOnce(); // 复位后可以重新进来
  resolvers[1]({ ok: true, items: [] });
  await second;
  assert.equal(bridge.status().busy, false);

  resolvers[0]({ ok: true, items: [] });
  await first;
  assert.equal(bridge.status().busy, false);
});

test("没配 sessionId 时 wake 给出明确错误", async () => {
  const bridge = new PendingBridge({ engine: fakeEngine([]), sessionId: "", schedule: fakeSchedule() });
  await assert.rejects(() => bridge.wake(pendingItem("x")), /唤醒会话/);
});

test("会话对齐：精确 / 前缀 / 取最长命中，没有命中就是空", () => {
  const map = {
    "摸鱼闲聊群": "session-aaa",
    "周末爬山小分队": "session-bbb",
    "周末爬山小分队摸鱼": "session-ccc",
  };
  assert.equal(resolveChatSession(map, "摸鱼闲聊群"), "session-aaa");
  // 手机上群名被截断（OCR 只到前面几个字）也要能对上
  assert.equal(resolveChatSession(map, "周末爬山小分队红包"), "session-bbb");
  // 两个都包含时取更长的那个
  assert.equal(resolveChatSession(map, "周末爬山小分队摸鱼群"), "session-ccc");
  assert.equal(resolveChatSession(map, "陌生群"), "");
  assert.equal(resolveChatSession({ "周末爬山小分队": "" }, "周末爬山小分队"), "");
});

test("wake 按会话对齐表选目标会话；没配专属会话就用默认", async () => {
  const schedule = fakeSchedule();
  const bridge = new PendingBridge({
    engine: fakeEngine([]),
    sessionId: "session-default",
    chatSessions: { "周末爬山小分队": "session-zhihu" },
    schedule,
  });

  await bridge.wake(pendingItem("a", { chat: "周末爬山小分队红包" }));
  await bridge.wake(pendingItem("b", { chat: "摸鱼闲聊群" }));

  const targets = schedule.calls.map((args) => JSON.stringify(args[0]));
  assert.match(targets[0], /session-zhihu/, "有专属会话就发给它");
  assert.match(targets[1], /session-default/, "没有专属会话用默认");
});

test("启动日志写明轮询间隔、叫醒超时、看门狗", async () => {
  const logs = [];
  const bridge = new PendingBridge({
    engine: fakeEngine([]),
    sessionId: "session-1",
    schedule: fakeSchedule(),
    intervalMs: 11000,
    log: (m) => logs.push(m),
  });

  bridge.start();
  await sleep(10);
  bridge.stop();

  assert.match(logs[0], /11000ms/);
  assert.match(logs[0], /叫醒超时 (8|25)s/);
  assert.match(logs[0], /看门狗 60s/);
});

test("sessionErrorStreak：连续 INVALID_REQUEST/CONTEXT_WINDOW_EXCEEDED 才算会话坏了", () => {
  const end = (reason) => JSON.stringify({ type: "turn/end", data: { reason } });
  const bad = end({ kind: "error", error: { code: "INVALID_REQUEST" } });
  const ctx = end({ kind: "error", error: { code: "CONTEXT_WINDOW_EXCEEDED" } });
  const server = end({ kind: "error", error: { code: "SERVER" } });
  const ok = end({ kind: "completed" });
  assert.equal(sessionErrorStreak(`${ok}\n${bad}\n${bad}`), 2);
  assert.equal(sessionErrorStreak(`${bad}\n${ctx}`), 2);
  assert.equal(sessionErrorStreak(`${bad}\n${ok}`), 0);
  assert.equal(sessionErrorStreak(`${bad}\n${server}`), 0, "临时 5xx 不应触发换会话");
});
