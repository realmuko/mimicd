/**
 * v6 Phase 1：低频简报（一次简报 = 一次唤醒）。
 *
 * 只走 PC 分支（假 PcSource），不碰手机：
 *  - 第一次有新消息 → 挂一条简报（briefing=true，带 lastOwn / 间隔 / 条数）；
 *  - 间隔内又来新消息 → 不再叫醒，消息进欠账；
 *  - 间隔到了 → 把欠账和新的合成一份简报再叫；
 *  - 被点名 → 不排队，立刻简报；
 *  - briefing.enabled=false → 退回 v5（每批一个待办）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AutoChat } from "../src/daemon/autochat.ts";
import { Actuator } from "../src/act/actuator.ts";
import { World } from "../src/world/state.ts";
import { EventLog, readEvents } from "../src/eventlog.ts";
import { ScriptedBrain } from "../src/brain/brain.ts";
import { createRng } from "../src/core/rng.ts";
import { PendingQueue } from "../src/daemon/pending.ts";

const GRAPH = { schema: 1, profile: "wechat", device: { screen: { w: 1080, h: 2160 } }, pages: {} };

function makeDevice() {
  return {
    adb: {
      async exec() { return Buffer.alloc(0); },
      async shell() { return ""; },
      async screencap() { return { png: Buffer.alloc(0), width: 1080, height: 2160, ms: 1 }; },
      async focus() { return { raw: "", pkg: "com.tencent.mm", activity: "", component: "" }; },
      async forward() {},
      async push() {},
    },
    injector: { async tap() {}, async hold() {}, async swipe() {}, async path() {}, async press() {}, async info() { return "ok"; }, async ping() {} },
    ime: {
      async ping() { return "ok"; },
      async readClipboard() { return ""; },
      async readInput() { return { before: "", after: "" }; },
      async type() {},
      async setClipboard() {},
      async clear() {},
    },
  };
}

function chatSummary(over = {}) {
  return {
    id: "wxid_zhangsan",
    name: "张三",
    kind: "dm",
    unread: 1,
    lastText: "",
    lastFrom: "other",
    lastAt: Date.now(),
    ...over,
  };
}

function fakePc({ chats, messages }) {
  return {
    async health() {
      return { ok: true };
    },
    async listChats() {
      return chats;
    },
    async readChat(chat) {
      const summary = chats.find((c) => c.id === chat.id) ?? chat;
      return { chat: summary, messages, cursor: messages.at(-1)?.localId ?? 0 };
    },
  };
}

function makeAuto({ world, pc, config, handoff, log }) {
  const device = makeDevice();
  return new AutoChat({
    device,
    actuator: new Actuator(device, { rng: createRng(7), ...(log ? { eventLog: log } : {}) }),
    ocr: { async recognize() { return { lines: [], text: "", ms: 1 }; } },
    graph: GRAPH,
    world,
    brain: new ScriptedBrain({ template: "收到" }),
    pc,
    ...(log ? { eventLog: log } : {}),
    config: {
      pc: { mode: "pc" },
      styleLearn: { enabled: false },
      // 老测试默认测固定间隔模式；话题模式的用例自己传 mode:"topic"
      briefing: { mode: "interval" },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      ...(config ?? {}),
      briefing: { mode: "interval", ...((config ?? {}).briefing ?? {}) },
      handoff,
    },
    sendReply: async () => ({ ok: true }),
  });
}

test("简报：第一次有新消息挂一份简报，带 lastOwn / 间隔 / 条数", async () => {
  const root = mkdtempSync(join(tmpdir(), "brief-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-brief" });
  const world = new World();
  const messages = [{ localId: 1, text: "今天加班吗", from: "other", at: Date.now() - 1000 }];
  const pc = fakePc({ chats: [chatSummary()], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    log,
    handoff: async (c) => {
      ctxs.push(c);
      return "pending-1";
    },
  });

  const r = await auto.tick();
  assert.equal(r.acted, true, r.reason);
  assert.equal(ctxs.length, 1);
  assert.equal(ctxs[0].briefing, true, "要标记成简报，桥接才会把第一步改成选择");
  assert.equal(ctxs[0].conversation, "active", "私聊是对话态");
  assert.equal(ctxs[0].newMessageCount, 1);
  assert.equal(ctxs[0].briefingGapMin, 1, "私聊是对话态，用 activeGapMs（45 秒→1 分钟）");
  assert.ok(world.chat("张三").lastBriefingAt > 0, "要记下这次简报的时间");
  assert.match(r.reason, /已挂起等主模型/);

  const ev = readEvents(log.file).filter((e) => e.kind === "intent.pending");
  assert.equal(ev.length, 1);
});

test("简报：间隔内的新消息不再叫醒，进欠账；间隔到了再合成一份", async () => {
  const root = mkdtempSync(join(tmpdir(), "brief-gap-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-gap" });
  const world = new World({ file: join(root, "world.json") });
  const messages = [{ localId: 1, text: "今天加班吗", from: "other", at: Date.now() - 1000 }];
  const pc = fakePc({ chats: [chatSummary()], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    log,
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });
  assert.equal((await auto.tick()).acted, true);
  assert.equal(ctxs.length, 1);

  // 1 分钟后又来一条：间隔没到，不能叫醒
  messages.push({ localId: 2, text: "回个话", from: "other", at: Date.now() });
  const r2 = await auto.tick();
  assert.equal(ctxs.length, 1, "间隔内不能再挂待办");
  assert.match(r2.reason, /距上次简报不足|简报间隔/);
  assert.deepEqual(world.peekUnsent("张三").map((m) => m.text), ["回个话"], "消息要先攒着，不能丢");

  const waitEvents = () =>
    readEvents(log.file).filter((e) => e.kind === "note" && e.data.stage === "briefing-wait").length;
  assert.equal(waitEvents(), 1, "真的加了新消息才记一条 briefing-wait");
  await auto.tick(); // 没有新消息的一拍
  assert.equal(waitEvents(), 1, "没有新消息时不能每拍重复记事件/写盘");

  // 模拟 6 分钟过去 + 又一条新消息：这次放行，欠账一起带上
  world.patch("张三", { lastBriefingAt: Date.now() - 6 * 60_000 });
  messages.push({ localId: 3, text: "在吗", from: "other", at: Date.now() + 1000 });
  const r3 = await auto.tick();
  assert.equal(ctxs.length, 2, "间隔到了要再叫一次");
  assert.match(r3.reason, /已挂起等主模型/);
  assert.ok(ctxs[1].messages.some((m) => m.text === "回个话"), "攒下的欠账要并进下一份简报");
});

test("简报：被点名不排队，间隔内也立刻简报", async () => {
  const root = mkdtempSync(join(tmpdir(), "brief-at-"));
  const world = new World();
  const messages = [{ localId: 1, text: "今天谁做饭", from: "other", sender: "阿瓜", at: Date.now() - 1000 }];
  const pc = fakePc({
    chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })],
    messages,
  });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      // 这个用例只看「点名绕过间隔」，条数限制调到 1
      briefing: { minNewMessages: 1 },
      policy: {
        quietHours: null,
        whitelist: [],
        mergeWindowMs: 0,
        groupStrategy: "judge",
        selfNames: ["测试账号"],
      },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  assert.equal((await auto.tick()).acted, true);
  assert.equal(ctxs.length, 1);
  assert.equal(ctxs[0].briefingGapMin, 10, "第一拍还没进入对话态，按群聊 10 分钟");
  world.patch("家庭群", { lastBriefingAt: Date.now() });

  messages.push({ localId: 2, text: "@测试账号 周末回来吗", from: "other", sender: "阿瓜", at: Date.now() + 1000 });
  const r2 = await auto.tick();
  assert.equal(ctxs.length, 2, "点名就是必须给个回合，不该被简报间隔挡住");
  assert.equal(ctxs[1].directed, true);
  assert.equal(ctxs[1].conversation, "active", "被点名是对话态，允许正常回合");
  assert.match(r2.reason, /已挂起等主模型/);
});

test("简报：间隔没到时先攒着（条数不够/间隔未到都不叫醒）", async () => {
  const world = new World();
  const ctxs = [];
  const now = Date.now();
  world.patch("家庭群", { lastBriefingAt: now - 60_000 }); // 1 分钟前刚简报过
  const messages = [
    { localId: 1, text: "今天谁做饭", from: "other", sender: "阿瓜", at: now - 2000 },
    { localId: 2, text: "又点外卖吧", from: "other", sender: "小李", at: now - 1000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { minNewMessages: 3 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge" },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r1 = await auto.tick();
  assert.equal(ctxs.length, 0, "2 条还不够 3 条、间隔也没到，不能叫醒");
  assert.match(r1.reason, /还没攒够|距上次简报/);
  assert.equal(world.peekUnsent("家庭群").length, 2, "消息要攒着");

  messages.push({ localId: 3, text: "那还是点吧", from: "other", sender: "阿瓜", at: now + 1000 });
  const r2 = await auto.tick();
  assert.equal(ctxs.length, 0, "3 条够了但间隔没到，仍然要等");
  assert.match(r2.reason, /距上次简报/);
});

test("简报：间隔到了哪怕只有 1 条也放行（防零散消息永远饿死）", async () => {
  const world = new World();
  const ctxs = [];
  const now = Date.now();
  world.patch("家庭群", { lastBriefingAt: now - 11 * 60_000 }); // 距上次简报 11 分钟
  const messages = [{ localId: 1, text: "只有这一句", from: "other", sender: "阿瓜", at: now - 1000 }];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { minNewMessages: 3 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge" },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(ctxs.length, 1, "间隔到了，1 条也要放行，否则会一直憋到没人说话");
  assert.match(r.reason, /已挂起等主模型/);
});

test("简报：每小时上限对被点名的也算（防热群刷屏）", async () => {
  const world = new World();
  const ctxs = [];
  const messages = [{ localId: 1, text: "今天谁做饭", from: "other", sender: "阿瓜", at: Date.now() - 1000 }];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { minNewMessages: 1, minGapMs: 0, maxPerHour: 1, activeMaxPerHour: 1 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", selfNames: ["测试账号"] },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  assert.equal((await auto.tick()).acted, true);
  assert.equal(ctxs.length, 1);

  messages.push({ localId: 2, text: "第二句", from: "other", sender: "小李", at: Date.now() + 1000 });
  const r2 = await auto.tick();
  assert.equal(ctxs.length, 1, "这一小时已经简报过 1 次，不能再叫");
  assert.match(r2.reason, /上限/);

  messages.push({ localId: 3, text: "@测试账号 你说呢", from: "other", sender: "阿瓜", at: Date.now() + 2000 });
  const r3 = await auto.tick();
  assert.equal(ctxs.length, 1, "点名也要受每小时上限约束");
  assert.match(r3.reason, /上限/);
});

test("简报：对话态——有人引用她的话，1 条也能接（不再要求攒 3 条）", async () => {
  const world = new World();
  const now = Date.now();
  // 她一分钟前说过一句
  world.markReplied("家庭群", undefined, now - 60_000, "你们打哪张图");
  const messages = [
    { localId: 1, text: "[引用 测试账号：你们打哪张图] 就打这张", from: "other", sender: "阿瓜", at: now - 40_000 },
    { localId: 2, text: "这张好打", from: "other", sender: "小李", at: now - 30_000 },
    { localId: 3, text: "对，先清小怪", from: "other", sender: "阿瓜", at: now - 20_000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      // 默认群聊要攒 3 条；对话态应该只按 1 条算
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", selfNames: ["测试账号"], minGapMs: 0, quietAfterOwnMs: 0 },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(r.acted, true, r.reason);
  assert.equal(ctxs.length, 1, `引用她的话是接着聊，不该被 3 条门槛挡住：${r.reason}`);
  assert.equal(ctxs[0].conversation, "active", "要标成对话态");
  assert.match(r.reason, /已挂起等主模型/);
});

test("简报：对话态——同一个群友接着她的话说，也算正常一来一回", async () => {
  const world = new World();
  const now = Date.now();
  world.markReplied("家庭群", undefined, now - 4 * 60_000, "先清左边");
  const messages = [
    { localId: 1, text: "打左边", from: "other", sender: "阿瓜", at: now - 5 * 60_000 },
    { localId: 2, text: "然后呢", from: "other", sender: "阿瓜", at: now - 2 * 60_000 },
    { localId: 3, text: "先清小怪", from: "other", sender: "小李", at: now - 90_000 },
    { localId: 4, text: "好", from: "other", sender: "阿瓜", at: now - 60_000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      // 即便全局闭麦 8 分钟、最小间隔 5 分钟，正常对话也应该能接
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", minGapMs: 300000, quietAfterOwnMs: 480000 },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(ctxs.length, 1, r.reason);
  assert.equal(ctxs[0].conversation, "active", "同一个群友接着她说，应该算对话态");
});

test("简报：对话态——换个人但还在同一话题，也算对话在继续", async () => {
  const world = new World();
  const now = Date.now();
  world.markReplied("家庭群", undefined, now - 3 * 60_000, "团建又改周末了");
  const messages = [
    { localId: 1, text: "团建改周末了", from: "other", sender: "阿瓜", at: now - 5 * 60_000 },
    { localId: 2, text: "团建预算砍了", from: "other", sender: "阿瓜", at: now - 4 * 60_000 },
    { localId: 3, text: "团建地点定哪", from: "other", sender: "小李", at: now - 2 * 60_000 },
    { localId: 4, text: "团建预算还够吗", from: "other", sender: "小戴", at: now - 90_000 },
    { localId: 5, text: "团建就听领导的", from: "other", sender: "小李", at: now - 60_000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", minGapMs: 0, quietAfterOwnMs: 0 },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(ctxs.length, 1, r.reason);
  assert.equal(ctxs[0].conversation, "active", "换人但话题没断，应该算对话态");
});

test("多话题：DB 里的独立话题会进简报，模型先选话题再回", async () => {
  const { openDb } = await import("../src/db/index.ts");
  const root = mkdtempSync(join(tmpdir(), "topic-auto-"));
  const db = openDb({ file: join(root, "mimicd.db") });
  const world = new World({ db });
  const now = Date.now();
  const messages = [
    { localId: 1, text: "显卡又涨价了", from: "other", sender: "阿瓜", at: now - 4000 },
    { localId: 2, text: "团建改到周末了", from: "other", sender: "小李", at: now - 3000 },
    { localId: 3, text: "显卡什么时候降价", from: "other", sender: "阿瓜", at: now - 2000 },
    { localId: 4, text: "团建预算砍了", from: "other", sender: "小李", at: now - 1000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { minNewMessages: 1, minGapMs: 0 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge" },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(r.acted, true, r.reason);
  assert.equal(ctxs.length, 1);
  assert.match(String(ctxs[0].topics), /显卡/);
  assert.match(String(ctxs[0].topics), /团建/);
  assert.match(String(ctxs[0].topics), /先选一个话题/);
  const topics = db.listTopics("家庭群", { status: "active" });
  assert.ok(topics.length >= 2, JSON.stringify(topics.map((t) => t.title)));
  db.close();
});

test("话题模式：话题有新进展就叫醒，不再受 10 分钟硬间隔约束", async () => {
  const { openDb } = await import("../src/db/index.ts");
  const root = mkdtempSync(join(tmpdir(), "topic-mode-"));
  const db = openDb({ file: join(root, "mimicd.db") });
  const world = new World({ db });
  const now = Date.now();
  // 两分钟前她在另一个话题里说过话：旧 policy 会「静默 8 分钟」把这一拍拒掉
  world.markReplied("家庭群", undefined, now - 120_000, "显卡好贵");
  world.saveTopics("家庭群", [
    {
      id: "t1",
      title: "显卡涨价",
      keywords: ["显卡", "涨价"],
      participants: ["阿瓜"],
      msgIds: [],
      recent: [{ who: "阿瓜", text: "显卡又涨了" }],
      startAt: now - 120_000,
      endAt: now - 60_000,
      lastAt: now - 60_000,
      heat: 3,
      selfInvolved: false,
      status: "active",
    },
  ]);
  // 1 分钟前刚简报过：旧规则会卡 10 分钟
  world.patch("家庭群", { lastBriefingAt: now - 60_000, topicsProcessedAt: now - 90_000 });
  const messages = [
    { localId: 1, text: "显卡又涨了", from: "other", sender: "阿瓜", at: now - 30_000 },
    { localId: 2, text: "真的买不起", from: "other", sender: "小李", at: now - 20_000 },
  ];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { mode: "topic", settleMs: 5000 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", quietAfterOwnMs: 480000, minGapMs: 300000, maxPerHour: 6 },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  const r = await auto.tick();
  assert.equal(r.acted, true, r.reason);
  assert.equal(ctxs.length, 1, `话题有进展时必须绕过静默/最小间隔：${r.reason}`);
  assert.match(String(ctxs[0].topics), /显卡涨价/);
  db.close();
});

test("回复评分：发送 10 分钟后自动写 outcomes/feedback", async () => {
  const { openDb } = await import("../src/db/index.ts");
  const root = mkdtempSync(join(tmpdir(), "outcome-auto-"));
  const db = openDb({ file: join(root, "mimicd.db") });
  const world = new World({ db });
  const now = Date.now();
  world.markReplied("家庭群", undefined, now - 11 * 60_000, "显卡又涨了");
  db.insertMessages("家庭群", [
    { id: "m1", text: "真的顶不住", fromMe: false, senderName: "阿瓜", at: now - 10 * 60_000, firstSeenAt: now - 10 * 60_000 },
  ]);
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 0 })], messages: [] });
  const auto = makeAuto({
    world,
    pc,
    config: { scoring: { enabled: true, waitMs: 10 * 60_000, windowMs: 10 * 60_000 } },
    handoff: async () => "p",
  });
  await auto.tick();
  assert.equal(db.countOutcomes(), 1);
  const row = db.raw.prepare("SELECT signal, label, weight FROM feedback LIMIT 1").get();
  assert.ok(row);
  assert.equal(Number(row.signal), 1);
  assert.ok(Number(row.weight) > 0);
  db.close();
});

test("记忆：noteMemory 成功后镜像进 DB memories", async () => {
  const { openDb } = await import("../src/db/index.ts");
  const root = mkdtempSync(join(tmpdir(), "memory-db-"));
  const db = openDb({ file: join(root, "mimicd.db") });
  const world = new World({ db });
  world.ingest("家庭群", [{ text: "我在做后端", from: "other", sender: "阿瓜" }]);
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 0 })], messages: [] });
  const auto = makeAuto({
    world,
    pc,
    config: { memory: { enabled: true, dir: join(root, "memory") }, styleLearn: { enabled: false } },
    handoff: async () => "p",
  });
  const r = auto.noteMemory("家庭群", {
    topic: "工作",
    summary: "阿瓜在聊工作",
    facts: [{ subject: "阿瓜", key: "工作", value: "做后端", quote: "我在做后端", confidence: 0.9 }],
  });
  assert.equal(r.facts, 1);
  const rows = db.listMemories("家庭群");
  assert.ok(rows.length >= 1);
  const fact = rows.find((r) => r.kind !== "thread");
  assert.ok(fact);
  assert.equal(fact.value, "做后端");
  assert.equal(fact.quote, "我在做后端");
  db.close();
});

test("话题模式：同一话题刚叫过，新消息先不接（防每句都接）", async () => {
  const { openDb } = await import("../src/db/index.ts");
  const root = mkdtempSync(join(tmpdir(), "topic-cool-"));
  const db = openDb({ file: join(root, "mimicd.db") });
  const world = new World({ db });
  const now = Date.now();
  world.saveTopics("家庭群", [
    {
      id: "t1",
      title: "显卡涨价",
      keywords: ["显卡"],
      participants: ["阿瓜"],
      msgIds: [],
      recent: [],
      startAt: now - 600_000,
      endAt: now - 10_000,
      lastAt: now - 10_000,
      lastBriefedAt: now - 30_000,
      heat: 5,
      selfInvolved: false,
      status: "active",
    },
  ]);
  world.patch("家庭群", { lastBriefingAt: now - 60_000, topicsProcessedAt: now });
  const messages = [{ localId: 1, text: "显卡又涨了", from: "other", sender: "阿瓜", at: now - 5000 }];
  const pc = fakePc({ chats: [chatSummary({ id: "123@chatroom", name: "家庭群", kind: "group", unread: 1 })], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: {
      briefing: { mode: "topic", settleMs: 5000 },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, groupStrategy: "judge", minGapMs: 0, quietAfterOwnMs: 0 },
    },
    handoff: async (c) => {
      ctxs.push(c);
      return `p-${ctxs.length}`;
    },
  });
  const r = await auto.tick();
  assert.equal(ctxs.length, 0, r.reason);
  assert.match(r.reason, /同一话题刚叫过/);
  db.close();
});

test("简报：enabled=false 退回 v5（间隔内也照挂待办）", async () => {
  const world = new World();
  const messages = [{ localId: 1, text: "第一句", from: "other", at: Date.now() - 1000 }];
  const pc = fakePc({ chats: [chatSummary()], messages });
  const ctxs = [];
  const auto = makeAuto({
    world,
    pc,
    config: { briefing: { enabled: false } },
    handoff: async (c) => {
      ctxs.push(c);
      return `pending-${ctxs.length}`;
    },
  });

  assert.equal((await auto.tick()).acted, true);
  messages.push({ localId: 2, text: "第二句", from: "other", at: Date.now() });
  assert.equal((await auto.tick()).acted, true);
  assert.equal(ctxs.length, 2, "关掉简报后应该恢复 v5 行为");
  assert.equal(ctxs[1].briefing, undefined);
});

test("简报：PendingQueue 把 briefing 字段带给桥接", () => {
  const queue = new PendingQueue();
  const item = queue.add({
    chat: "张三",
    kind: "dm",
    messages: [{ from: "other", text: "在吗" }],
    briefing: true,
    lastOwn: "我上一条",
    briefingGapMin: 5,
    newMessageCount: 7,
  });
  assert.equal(item.briefing, true);
  assert.equal(item.lastOwn, "我上一条");
  assert.equal(item.briefingGapMin, 5);
  assert.equal(item.newMessageCount, 7);
});