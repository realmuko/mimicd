/**
 * v4.0 主感知：AutoChat 的 PC 本地库路径。
 *
 * 这里只用内存里的假 PcSource，不碰真实 SQLCipher / 手机：
 *  - PC 健康 + 对方新消息 → 判要不要回 → sendReply（手机那一步）→ 世界记账；
 *  - PC health 失败（auto）→ 整轮退回 OCR，绝不读消息表；
 *  - 群聊 needsJudgment 原样交给 handoff；
 *  - 同一句话先由 PC 再被 OCR 读到 → 不产生 fresh（跨来源去重）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AutoChat } from "../src/daemon/autochat.ts";
import { startDaemonServer } from "../src/daemon/server.ts";
import { Actuator } from "../src/act/actuator.ts";
import { World } from "../src/world/state.ts";
import { EventLog, readEvents } from "../src/eventlog.ts";
import { ScriptedBrain } from "../src/brain/brain.ts";
import { createRng } from "../src/core/rng.ts";
import { encode } from "../src/image/image.ts";

// ---------- 假 PcSource（内存对象） ----------

function fakePc({ health = { ok: true }, chats = [], messages = [] } = {}) {
  const calls = { health: 0, listChats: [], readChat: [] };
  return {
    calls,
    async health() {
      calls.health++;
      return health;
    },
    async listChats(limit) {
      calls.listChats.push(limit);
      return chats;
    },
    async readChat(chat, limit) {
      calls.readChat.push({ chat, limit });
      const summary = chats.find((c) => c.id === chat.id) ?? chat;
      return { chat: summary, messages, cursor: messages.at(-1)?.localId ?? 0 };
    },
  };
}

function chatSummary(over = {}) {
  return {
    id: "wxid_zhangsan",
    name: "张三",
    kind: "dm",
    unread: 2,
    lastText: "出来吃饭",
    lastFrom: "other",
    lastAt: Date.now(),
    ...over,
  };
}

// ---------- 假设备（只有 PC 失败退回 OCR 的那个用例会真的用上） ----------

function blank(w, h, rgb) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}
function fill(bmp, rect, rgb) {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const p = (y * bmp.width + x) * 4;
      bmp.data[p] = rgb[0];
      bmp.data[p + 1] = rgb[1];
      bmp.data[p + 2] = rgb[2];
    }
  }
}

function listScreen() {
  const bmp = blank(1080, 2160, [237, 237, 237]);
  fill(bmp, { x: 120, y: 240, w: 36, h: 36 }, [230, 60, 60]); // 未读红点
  for (let i = 0; i < 4; i++) {
    fill(bmp, { x: Math.round(1080 * (0.06 + i * 0.25)), y: 2045, w: 100, h: 40 }, [40, 40, 40]);
  }
  return bmp;
}
const LIST_PNG = encode(listScreen());

function makeDevice() {
  const state = { page: "list" };
  const adb = {
    async exec() {
      return Buffer.alloc(0);
    },
    async shell() {
      return "";
    },
    async screencap() {
      return { png: LIST_PNG, width: 1080, height: 2160, ms: 5 };
    },
    async focus() {
      return {
        raw: "",
        pkg: "com.tencent.mm",
        activity: "com.tencent.mm.ui.LauncherUI",
        component: "",
      };
    },
    async forward() {},
    async push() {},
  };
  const injector = {
    async tap() {},
    async hold() {},
    async swipe() {},
    async path() {},
    async press() {},
    async info() {
      return "ok";
    },
    async ping() {},
  };
  const ime = {
    async ping() {
      return "ok ime=true";
    },
    async readClipboard() {
      return "";
    },
    async readInput() {
      return { before: "", after: "" };
    },
    async type() {},
    async setClipboard() {},
    async clear() {},
  };
  return { device: { adb, injector, ime }, state };
}

const GRAPH = {
  schema: 1,
  profile: "wechat",
  device: { screen: { w: 1080, h: 2160 } },
  pages: {
    list: { elements: { list_area: { x: 0, y: 0.06, w: 1, h: 0.86 } } },
    chat: {
      elements: {
        header: { x: 0, y: 0.03, w: 1, h: 0.05 },
        title_strip: { x: 0.25, y: 0.03, w: 0.5, h: 0.05 },
        message_area: { x: 0, y: 0.08, w: 1, h: 0.86 },
      },
    },
  },
};

/** OCR 只用来证明「退回了 OCR」：列表里一个字都没有 → 正常空转。 */
const EMPTY_OCR = {
  async recognize() {
    return { lines: [], text: "", ms: 1 };
  },
};

function makeAuto({ device, pc, world, log, brain, config, handoff, sendReply, ocr, pendingOpen }) {
  // 默认关掉 v5 风格库：它每轮会多读一次 300 条，老用例的 readChat 计数按"一拍一次"写的
  const cfg = { styleLearn: { enabled: false }, ...(config ?? {}) };
  return new AutoChat({
    device,
    actuator: new Actuator(device, { rng: createRng(7), eventLog: log }),
    ocr: ocr ?? EMPTY_OCR,
    graph: GRAPH,
    world,
    brain: brain ?? new ScriptedBrain({ template: "收到「{last}」" }),
    ...(pc ? { pc } : {}),
    ...(handoff ? { config: { ...cfg, handoff } } : { config: cfg }),
    eventLog: log,
    ...(pendingOpen ? { pendingOpen } : {}),
    sendReply: sendReply ?? (async () => ({ ok: true })),
  });
}

// ---------- 1. PC 主路径：读到新消息 → 回 → 世界记账 ----------

test("AutoChat/PC：健康 + 对方新消息 → 回一句（PC 文本、手机发送）→ markReplied 生效", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    chats: [chatSummary()],
    messages: [
      { localId: 101, text: "在吗", from: "other", at: Date.now() - 60_000 },
      { localId: 102, text: "出来吃饭", from: "other", at: Date.now() - 30_000 },
    ],
  });
  const sent = [];
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: ["张三"], mergeWindowMs: 0 },
      pc: { mode: "auto" },
    },
    sendReply: async (text, chat) => {
      sent.push({ text, chat });
      return { ok: true };
    },
  });

  const result = await auto.tick();

  assert.equal(result.acted, true, result.reason);
  assert.equal(result.replied, true, result.reason);
  assert.equal(result.source, "pc");
  assert.equal(result.chat, "张三");
  assert.deepEqual(sent, [{ text: "收到「出来吃饭」", chat: "张三" }], "文本与会话名要对，且只发一次");
  assert.equal(pc.calls.readChat.length, 1, "只读一个会话");
  assert.equal(pc.calls.readChat[0].chat.id, "wxid_zhangsan");
  assert.equal(pc.calls.readChat[0].limit, 80);

  const state = world.chat("张三");
  assert.equal(state.replies.length, 1, "回复时间要记进世界");
  assert.ok(state.cooldownUntil > Date.now(), "回复后要进会话冷却");
  const repliedMsg = state.seen.find((m) => m.text === "出来吃饭");
  assert.ok(repliedMsg, "PC 读到的消息要进世界");
  assert.equal(repliedMsg.source, "pc");
  assert.equal(state.repliedTo, repliedMsg.id, "repliedTo 要指向最后一条对方消息");

  const events = readEvents(log.file);
  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes("pc.tick"), "PC 每轮要落 pc.tick");
  assert.ok(kinds.includes("intent.decided"));
  assert.ok(kinds.includes("send.succeeded"));

  const seen = events.filter((e) => e.kind === "message.seen");
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((e) => e.data.source === "pc"), "message.seen 要标来源 pc");

  const pcTick = events.find((e) => e.kind === "pc.tick");
  assert.equal(pcTick.data.chat, "张三");
  assert.equal(pcTick.data.fresh, 2);

  const decided = events.find((e) => e.kind === "intent.decided");
  assert.equal(decided.data.psource, "pc");

  const sentEvent = events.find((e) => e.kind === "send.succeeded");
  assert.equal(sentEvent.data.via, "pc");
});

// ---------- 1b. 白名单规范名 vs PC 显示名：世界/发送用规范名，PC 名只进事件 ----------

test("AutoChat/PC：PC 显示名与白名单不完全一样时，按 sameChatName 对齐、发送用规范名", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-name-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-name" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    // PC 备注名比用户配置里多了「同学」两个字
    chats: [chatSummary({ id: "wxid_zsf", name: "张三丰同学", unread: 1, lastText: "在吗" })],
    messages: [{ localId: 111, text: "在吗", from: "other", at: Date.now() - 5_000 }],
  });
  const sent = [];
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: ["张三丰"], mergeWindowMs: 0 },
      pc: { mode: "auto" },
    },
    sendReply: async (text, chat) => {
      sent.push({ text, chat });
      return { ok: true };
    },
  });

  const result = await auto.tick();

  assert.equal(result.replied, true, result.reason);
  assert.equal(result.chat, "张三丰", "世界与 policy 按白名单规范名走");
  assert.deepEqual(sent.map((s) => s.chat), ["张三丰"], "发送用用户配置里的规范名");
  assert.equal(world.chat("张三丰").seen.length, 1);
  assert.equal(world.chat("张三丰同学").seen.length, 0, "不能因为 PC 名字不同就多开一个会话");

  const pcTick = readEvents(log.file).find((e) => e.kind === "pc.tick");
  assert.equal(pcTick.data.pcName, "张三丰同学", "PC 原名要留在事件里，方便排错");
});

// ---------- 2. PC 不可用（auto）：整轮退回 OCR ----------

test("AutoChat/PC：health 失败且 mode=auto → 退回 OCR（不读消息表，不让整轮空转）", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-down-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-down" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({ health: { ok: false, reason: "库被锁（密钥过期）" } });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [] }, pc: { mode: "auto" } },
  });

  const result = await auto.tick();

  assert.equal(result.source, "ocr", "PC 不可用时要如实报 ocr");
  assert.match(result.reason, /PC 不可用/, `reason 要说清为什么退回：${result.reason}`);
  assert.match(result.reason, /没有未读/, "退回后 OCR 照常空转");
  assert.equal(pc.calls.health, 1);
  assert.equal(pc.calls.listChats.length, 0, "health 没过就不该读会话列表");
  assert.equal(pc.calls.readChat.length, 0, "health 没过就绝不该读消息表");

  const unavailable = readEvents(log.file).filter((e) => e.kind === "note" && e.data.stage === "pc-unavailable");
  assert.equal(unavailable.length, 1, "要落 pc-unavailable，方便回放「为什么这一轮不是 PC」");
  assert.match(String(unavailable[0].data.reason), /库被锁/);
});

// ---------- 3. 群聊 needsJudgment → handoff ----------

test("AutoChat/PC：群聊没 @ 的 needsJudgment 原样交给 handoff，不自己发", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-judge-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-judge" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    chats: [chatSummary({ id: "123456@chatroom", name: "家庭群", kind: "group", unread: 1, lastText: "今天谁做饭" })],
    messages: [{ localId: 201, text: "今天谁做饭", from: "other", sender: "阿瓜", at: Date.now() - 10_000 }],
  });
  let ctx = null;
  let sent = 0;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      // 合并窗口关掉：这个用例只看 judge 是否放行
      // 这个用例只验证 judge 放行，简报条数门槛调成 1
      briefing: { minNewMessages: 1, minGapMs: 0 },
      policy: { quietHours: null, whitelist: [], groupStrategy: "judge", mergeWindowMs: 0 },
      pc: { mode: "auto" },
    },
    handoff: async (c) => {
      ctx = c;
      return "pending-pc-judge";
    },
    sendReply: async () => {
      sent++;
      return { ok: true };
    },
  });

  const result = await auto.tick();

  assert.equal(result.acted, true, result.reason);
  assert.equal(result.source, "pc");
  assert.equal(result.replied, false);
  assert.ok(ctx, "群聊没 @ 也要挂给主模型判断");
  assert.equal(ctx.chat, "家庭群");
  assert.equal(ctx.kind, "group");
  assert.equal(ctx.needsJudgment, true, "群聊 needsJudgment 要透传");
  assert.ok(ctx.messages.some((m) => m.text === "今天谁做饭" && m.sender === "阿瓜"));
  assert.equal(sent, 0, "交接模式不该自己发");
  assert.match(result.reason, /已挂起等主模型/);

  const pending = readEvents(log.file).filter((e) => e.kind === "intent.pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].data.via, "pc");
});

// ---------- 4. 跨来源去重：PC → OCR 同一句话不算新 ----------

test("World：同一句话先由 PC ingest、再被 OCR 读到 → 不产生 fresh", () => {
  const world = new World();
  const first = world.ingest("张三", [{ text: "今晚一起吃饭吗", from: "other", y: 1201, source: "pc" }]);
  assert.equal(first.length, 1);
  assert.equal(first[0].source, "pc");

  // OCR 读到的是同一句，但 y（屏幕坐标）完全不同 —— 不能因为位置变了就当新消息
  const again = world.ingest("张三", [{ text: "今晚一起吃饭吗", from: "other", y: 500, source: "ocr" }]);
  assert.equal(again.length, 0, "跨来源的同一句话不能再触发一次回复");

  // 反向也一样：先 OCR 后 PC
  const world2 = new World();
  world2.ingest("张三", [{ text: "路上慢点", from: "other", y: 500, source: "ocr" }]);
  assert.equal(
    world2.ingest("张三", [{ text: "路上慢点", from: "other", y: 42, source: "pc" }]).length,
    0,
  );
});

// ---------- 5. PC 读失败：连续失败到上限后冷却，不再每轮试 ----------

test("AutoChat/PC：读消息连续失败 → auto 退回 OCR；到 fallbackAfter 后冷却，本轮不再探 PC", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-fail-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-fail" });
  const world = new World();
  const { device } = makeDevice();
  let healthCalls = 0;
  const pc = {
    async health() {
      healthCalls++;
      return { ok: true };
    },
    async listChats() {
      throw new Error("database is locked");
    },
    async readChat() {
      throw new Error("不该走到 readChat");
    },
  };
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [] }, pc: { mode: "auto", fallbackAfter: 3 } },
  });

  for (let i = 0; i < 3; i++) {
    const r = await auto.tick();
    assert.equal(r.source, "ocr", `第 ${i + 1} 轮失败后要退回 OCR`);
    assert.match(r.reason, /PC 出错/);
  }
  assert.equal(healthCalls, 3);

  // 第 4 轮：冷却期内连 health 都不该探
  const cooled = await auto.tick();
  assert.equal(cooled.source, "ocr");
  assert.match(cooled.reason, /PC 冷却中/);
  assert.equal(healthCalls, 3, "冷却期内不该再试 PC");

  const fallbacks = readEvents(log.file).filter((e) => e.kind === "note" && e.data.stage === "pc-fallback");
  assert.equal(fallbacks.length, 1, "达到上限时要落一条 pc-fallback");
  assert.equal(fallbacks[0].data.cooldownMs, 30_000);

  // 冷却状态也要能从 /health 看到（source.pc.cooldownUntil / fails）
  const d = await startDaemonServer(
    {
      world,
      auto,
      registry: { issues: [], skills: new Map() },
      runner: { async run() { return { ok: true, outputs: {} }; } },
      eventLog: log,
      eventFile: log.file,
      state: { paused: false, dryRun: false, startedAt: Date.now() },
      control: async (action) => ({ ok: true, message: action }),
      probe: async () => ({ focus: "", page: "list", online: true }),
    },
    { port: 0 },
  );
  try {
    const health = await (await fetch(`http://127.0.0.1:${d.port}/health`)).json();
    assert.equal(health.source.active, "ocr", "冷却期整轮走 OCR");
    assert.equal(health.source.pc.fails, 3);
    assert.ok(health.source.pc.cooldownUntil > Date.now(), "冷却到期时间要可见");
    assert.ok(health.source.pc.cooldownLeftMs > 0);
  } finally {
    await d.close();
  }
});

// ---------- 6. mode=pc：失败不偷偷回退 ----------

test("AutoChat/PC：mode=pc 且 health 失败 → 直接报错，不偷偷退回 OCR", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-only-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-only" });
  const world = new World();
  const { device } = makeDevice();
  let ocrCalls = 0;
  const ocr = {
    async recognize() {
      ocrCalls++;
      return { lines: [], text: "", ms: 1 };
    },
  };
  const pc = fakePc({ health: { ok: false, reason: "密钥文件不存在" } });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    ocr,
    config: { policy: { quietHours: null, whitelist: [] }, pc: { mode: "pc" } },
  });

  const result = await auto.tick();

  assert.equal(result.acted, false);
  assert.equal(result.source, "pc", "调试模式要如实说「这一轮试图用 PC」");
  assert.match(result.reason, /PC 数据源不可用/);
  assert.match(result.reason, /密钥文件不存在/);
  assert.equal(ocrCalls, 0, "pc 模式绝不能偷偷退回 OCR");
  assert.equal(pc.calls.health, 1);
  assert.equal(pc.calls.listChats.length, 0);
});

// ---------- 7. /health 的 source 段 ----------

test("daemon /health：source.active 反映最近一轮用的源，pc 段带 health 快照", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-health-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-health" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    health: { ok: true, account: "wxid_me", dataDir: "C:\\db_storage", lastOkAt: Date.now(), decryptMs: 42 },
    chats: [], // 没有会话 → 这一轮空转，但 health/active 已经确定
  });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [] }, pc: { mode: "auto" } },
  });

  const d = await startDaemonServer(
    {
      world,
      auto,
      registry: { issues: [], skills: new Map() },
      runner: { async run() { return { ok: true, outputs: {} }; } },
      eventLog: log,
      eventFile: log.file,
      state: { paused: false, dryRun: false, startedAt: Date.now() },
      control: async (action) => ({ ok: true, message: action }),
      probe: async () => ({ focus: "", page: "list", online: true }),
    },
    { port: 0 },
  );
  try {
    // 还没跑过 tick：按 v3 默认报 ocr，并且不假装 PC 可用
    const before = await (await fetch(`http://127.0.0.1:${d.port}/health`)).json();
    assert.equal(before.source.active, "ocr");
    assert.equal(before.source.pc.ok, false);

    await auto.tick();

    const after = await (await fetch(`http://127.0.0.1:${d.port}/health`)).json();
    assert.equal(after.source.active, "pc");
    assert.equal(after.source.pc.ok, true);
    assert.equal(after.source.pc.account, "wxid_me");
    assert.equal(after.source.pc.dataDir, "C:\\db_storage");
    assert.equal(after.source.pc.decryptMs, 42);
  } finally {
    await d.close();
  }
});
// ---------- 8. 读不出消息的会话不能霸占队首（真机：服务号 unread=2 永远轮不到群） ----------

test("AutoChat/PC：没有消息表的会话（readable=false）不选，且 reason 说清楚", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-empty-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-empty" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    chats: [
      chatSummary({ id: "brandsessionholder", name: "brandsessionholder", unread: 2, readable: false, lastText: "" }),
    ],
  });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 }, pc: { mode: "pc" } },
  });

  const result = await auto.tick();
  assert.equal(result.acted, false);
  assert.match(result.reason, /读不出消息的会话/);
  assert.equal(pc.calls.readChat.length, 0, "不可读的会话一次都不该读");
  assert.equal(result.source, "pc");
});

test("AutoChat/PC：读空一次 → 该会话短期让位，下一轮去读下一个未读", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-skip-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-skip" });
  const world = new World();
  const { device } = makeDevice();
  const chats = [
    chatSummary({ id: "wxid_empty", name: "空会话", unread: 3, lastText: "" }),
    chatSummary({ id: "wxid_real", name: "真会话", unread: 1, lastText: "在吗" }),
  ];
  const calls = [];
  const pc = {
    async health() {
      return { ok: true };
    },
    async listChats() {
      return chats;
    },
    async readChat(chat) {
      calls.push(chat.id);
      const messages =
        chat.id === "wxid_real"
          ? [{ localId: 7, text: "在吗", from: "other", at: Date.now() - 1000 }]
          : [];
      const summary = chats.find((c) => c.id === chat.id) ?? chat;
      return { chat: summary, messages, cursor: messages.at(-1)?.localId ?? 0 };
    },
  };
  const sent = [];
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 }, pc: { mode: "pc" } },
    sendReply: async (text, chat) => {
      sent.push({ text, chat });
      return { ok: true };
    },
  });

  const first = await auto.tick();
  assert.equal(first.acted, false);
  assert.match(first.reason, /没有新消息/);
  assert.deepEqual(calls, ["wxid_empty"], "第一轮读空会话");

  const second = await auto.tick();
  assert.equal(second.replied, true, second.reason);
  assert.equal(second.chat, "真会话");
  assert.deepEqual(calls, ["wxid_empty", "wxid_real"], "第二轮跳过刚读空的会话，去读真会话");
  assert.equal(sent.length, 1);

  const events = readEvents(log.file);
  assert.ok(events.some((e) => e.kind === "note" && e.data.stage === "pc-empty-chat"));
});

// ---------- 6. v4.1 情景包 ----------

test("AutoChat/PC：情景包带时间轴、「我上一句」「最新这句」", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-ctx-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-ctx" });
  const world = new World();
  const { device } = makeDevice();
  const now = Date.now();
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "几点集合" })],
    messages: [
      { localId: 301, text: "周末那个展去吗", from: "me", at: now - 40 * 60_000 },
      { localId: 302, text: "去啊", from: "other", at: now - 39 * 60_000 },
      { localId: 303, text: "几点集合", from: "other", at: now - 2 * 60_000 },
    ],
  });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      pc: { mode: "pc" },
      context: { pack: true, maxMessages: 30, breakMs: 6 * 60 * 60 * 1000 },
    },
    handoff: async (c) => {
      ctx = c;
      return "pend-ctx";
    },
  });

  const result = await auto.tick();

  assert.equal(result.acted, true, result.reason);
  assert.ok(ctx?.context, "PC 路径必须把情景包交给主模型");
  assert.match(ctx.context, /现在是 /, "要有时间轴");
  assert.match(ctx.context, /我：周末那个展去吗/);
  assert.match(ctx.context, /几点集合   ← 最新这句/);
  assert.match(ctx.context, /你最后说的是「周末那个展去吗」/, "要写出我最后说的是什么");
  assert.doesNotMatch(ctx.context, /之后没人接/, "最后一条是对方说的，我那句被接住了");
});

test("AutoChat/PC：隔了几小时自动断段，并说明「已经断了」", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-break-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-break" });
  const world = new World();
  const { device } = makeDevice();
  const now = Date.now();
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "在吗" })],
    messages: [
      { localId: 401, text: "好", from: "me", at: now - 4 * 60 * 60 * 1000 },
      { localId: 402, text: "在吗", from: "other", at: now - 5_000 },
    ],
  });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      pc: { mode: "pc" },
      context: { pack: true, maxMessages: 30, breakMs: 45 * 60 * 1000 },
    },
    handoff: async (c) => {
      ctx = c;
      return "pend-break";
    },
  });

  const result = await auto.tick();

  assert.equal(result.acted, true, result.reason);
  assert.ok(ctx?.context, "断段也要带情景包");
  assert.match(ctx.context, /已经断了/, "空档超过 45 分钟要说明断过");
  assert.doesNotMatch(ctx.context, /我：好/, "断段之后更早的消息不带进来");
});

// ---------- 7. v4.1 记忆 ----------

test("AutoChat/PC：开着记忆时，待办会带一撮跨天事实；recall 能查回来", async () => {
  const { MemoryStore } = await import("../src/memory/store.ts");
  const root = mkdtempSync(join(tmpdir(), "auto-pc-mem-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-mem" });
  const world = new World();
  const { device } = makeDevice();
  const dir = join(root, "memory");
  const store = new MemoryStore(dir);
  store.addFacts("张三", [
    { subject: "张三", key: "喜欢", value: "吃面", kind: "trait", validFrom: Date.now() - 86400_000, confidence: 0.9 },
  ]);
  store.save("张三");

  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "今天吃面吗" })],
    messages: [{ localId: 501, text: "今天吃面吗", from: "other", at: Date.now() - 60_000 }],
  });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      pc: { mode: "pc" },
      memory: { enabled: true, dir },
    },
    handoff: async (c) => {
      ctx = c;
      return "pend-mem";
    },
  });

  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.ok(ctx?.memory, "开着记忆就要把摘录交给主模型");
  assert.match(ctx.memory, /吃面/);

  const recall = auto.recall("张三", "吃面");
  assert.equal(recall.ok, true);
  assert.ok(recall.facts.some((f) => f.value === "吃面"));
  assert.ok(recall.history.some((h) => h.text.includes("吃面")));
});

test("AutoChat/PC：关着记忆时，待办里没有 memory 字段", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-nomem-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-nomem" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "在吗" })],
    messages: [{ localId: 601, text: "在吗", from: "other", at: Date.now() - 60_000 }],
  });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 }, pc: { mode: "pc" } },
    handoff: async (c) => {
      ctx = c;
      return "pend-nomem";
    },
  });
  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.equal(ctx.memory, undefined);
});

test("AutoChat/PC：交接模式也会抽记忆；noteSent 补上我的承诺", async () => {
  const { MemoryStore } = await import("../src/memory/store.ts");
  const root = mkdtempSync(join(tmpdir(), "auto-pc-mem2-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-mem2" });
  const world = new World();
  const { device } = makeDevice();
  const dir = join(root, "memory");
  const now = Date.now();
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "我养了一只猫" })],
    messages: [{ localId: 701, text: "我养了一只猫", from: "other", sender: "阿瓜", at: now - 60_000 }],
  });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      pc: { mode: "pc" },
      memory: { enabled: true, dir },
    },
    handoff: async () => "pend-mem2",
  });

  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);

  const afterHandoff = new MemoryStore(dir).load("张三");
  assert.ok(
    afterHandoff.facts.some((f) => f.subject === "阿瓜" && f.key === "宠物" && f.value === "猫"),
    "交接模式挂待办前也要抽到别人的事实",
  );

  auto.noteSent("张三", "明天发你显卡链接");
  const afterSent = new MemoryStore(dir).load("张三");
  assert.ok(
    afterSent.threads.some((t) => t.promise?.includes("显卡链接")),
    "我答应的事要记成话题线",
  );
});

test("AutoChat/PC：防抖拒绝要进欠账队列（否则这批消息进了 seen 就永远没机会回）", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-deb-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-deb" });
  const world = new World();
  const { device } = makeDevice();
  const pc = fakePc({
    chats: [chatSummary({ unread: 3, lastText: "同一个人还在发", kind: "group" })],
    messages: [
      { localId: 801, text: "我先说一句", from: "other", sender: "阿瓜", at: Date.now() - 1000 },
      { localId: 802, text: "再补一句", from: "other", sender: "阿瓜", at: Date.now() - 500 },
    ],
  });
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0, debounce: { mode: "natural" } },
      pc: { mode: "pc" },
    },
    sendReply: async () => ({ ok: true }),
  });

  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.equal(result.replied, false, "防抖期间不该回");
  assert.match(result.reason, /防抖/);
  assert.ok(world.peekUnsent("张三").length > 0, "必须把这一批挂进欠账，下一拍才能接着判");
});

test("AutoChat/PC：同一会话已有待办时，不再每拍挂一条新的", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-dup-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-dup" });
  const world = new World();
  const { device } = makeDevice();
  const now = Date.now();
  world.queueUnsent("张三", [
    { id: "pc:801", text: "在吗", from: "other", sender: "阿瓜", firstSeenAt: now - 1000, source: "pc", y: 801 },
  ]);
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "在吗" })],
    messages: [{ localId: 801, text: "在吗", from: "other", sender: "阿瓜", at: now - 1000 }],
  });
  let handoffs = 0;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: { policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 }, pc: { mode: "pc" } },
    handoff: async () => {
      handoffs++;
      return "id-dup";
    },
    pendingOpen: () => true,
  });

  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.equal(handoffs, 0, "已有待办就不该再挂一条");
  assert.match(result.reason, /已有待办/);
});

test("AutoChat/PC：主动搭话——旧话题 + 群里静了才挂 proactive 待办", async () => {
  const { MemoryStore } = await import("../src/memory/store.ts");
  const root = mkdtempSync(join(tmpdir(), "auto-pc-pro-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-pro" });
  const world = new World();
  const { device } = makeDevice();
  const now = Date.now();
  const dir = join(root, "memory");
  const store = new MemoryStore(dir);
  store.upsertThread("张三", {
    topic: "显卡",
    startedAt: now - 3 * 3600_000,
    lastAt: now - 2 * 3600_000,
    status: "open",
    promise: "发你链接",
  });
  store.save("张三");
  world.patch("张三", { kind: "dm", lastSeenAt: now - 3600_000 });

  const pc = fakePc({ health: { ok: true }, chats: [], messages: [] });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [] },
      pc: { mode: "pc" },
      memory: { enabled: true, dir },
      proactive: { enabled: true, hours: [0, 24], minIdleMs: 10 * 60_000, minGapMs: 0, maxPerDay: 4 },
    },
    handoff: async (c) => {
      ctx = c;
      return "pend-pro";
    },
  });

  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.match(result.reason, /主动搭话/);
  assert.ok(ctx?.proactive, "要标记成 proactive，不是回复");
  assert.match(ctx.memory, /显卡|链接/);
  const ev = readEvents(log.file).filter((e) => e.kind === "proactive.pending");
  assert.equal(ev.length, 1);
});

test("AutoChat/PC：v5 风格库会把「群友是这么接的」交给主模型", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-pc-learn-"));
  const log = new EventLog({ file: join(root, "run.jsonl"), run: "r-pc-learn" });
  const world = new World();
  const { device } = makeDevice();
  const now = Date.now();
  const pc = fakePc({
    chats: [chatSummary({ unread: 1, lastText: "周末去爬山吗" })],
    messages: [
      { localId: 901, text: "在吗", from: "other", sender: "阿瓜", at: now - 120_000 },
      { localId: 902, text: "在", from: "other", sender: "小李", at: now - 119_000 },
      { localId: 903, text: "周末去爬山吗", from: "other", sender: "阿瓜", at: now - 60_000 },
      { localId: 904, text: "去啊", from: "other", sender: "小李", at: now - 59_000 },
    ],
  });
  let ctx = null;
  const auto = makeAuto({
    device,
    pc,
    world,
    log,
    config: {
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      pc: { mode: "pc" },
      styleLearn: { enabled: true },
    },
    handoff: async (c) => {
      ctx = c;
      return "pend-learn";
    },
  });
  const result = await auto.tick();
  assert.equal(result.acted, true, result.reason);
  assert.ok(ctx?.styleLearn, "要带接话实录");
  assert.match(ctx.styleLearn, /群友是这么接话的|这个群说话的样子/);
});
