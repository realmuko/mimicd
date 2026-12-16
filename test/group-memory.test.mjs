/**
 * v6 Phase 2：群体记忆（整理 / 校验 / 渲染 / 存取 / 注入简报）。
 *
 * 不联网：整理函数注入假 fetch；注入测试预置一份记忆再走 PC tick。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GroupMemoryStore,
  emptyGroupMemory,
  groupMemoryFile,
  renderGroupMemory,
  shouldRefreshGroupMemory,
  summarizeGroup,
} from "../src/memory/group.ts";
import { AutoChat } from "../src/daemon/autochat.ts";
import { Actuator } from "../src/act/actuator.ts";
import { World } from "../src/world/state.ts";
import { ScriptedBrain } from "../src/brain/brain.ts";
import { createRng } from "../src/core/rng.ts";
import { PendingQueue } from "../src/daemon/pending.ts";

function chatSummary(over = {}) {
  return { id: "wxid_z", name: "张三", kind: "dm", unread: 1, lastText: "", lastFrom: "other", lastAt: Date.now(), ...over };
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

const GRAPH = { schema: 1, profile: "wechat", device: { screen: { w: 1080, h: 2160 } }, pages: {} };

function fakeFetch(content, { ok = true } = {}) {
  const calls = [];
  return {
    calls,
    async fetchImpl(url, init) {
      calls.push({ url, init });
      return {
        ok,
        async json() {
          return { choices: [{ message: { content } }] };
        },
      };
    },
  };
}

test("群体记忆：解析模型 JSON，限制条数/长度", async () => {
  const f = fakeFetch(
    JSON.stringify({
      topics: [
        { title: "显卡涨价", summary: "大家在说显卡越来越贵", participants: ["阿瓜"], keywords: ["显卡", "涨价"] },
        { title: "团建改期", summary: "团建改到周末", participants: ["小李"], keywords: ["团建"] },
      ],
      topic: "显卡涨价",
      summary: "大家在说显卡越来越贵，想等降价再买",
      participants: ["阿瓜", "小李"],
      promises: [{ by: "阿瓜", text: "明天发你链接" }, { by: "小李", text: "" }],
      questions: [{ by: "小李", text: "现在到底值不值得买" }],
      memes: [{ text: "等等党", meaning: "等降价的人" }],
      cards: [
        { name: "阿瓜", note: "群里的装机党", topics: ["显卡", "硬盘"], traits: ["爱发链接"] },
        { name: "" },
      ],
    }),
  );
  const gm = await summarizeGroup(
    {
      chat: "家庭群",
      messages: [
        { from: "other", text: "显卡又涨价了", sender: "阿瓜", at: 1000 },
        { from: "other", text: "等等党永不服输", sender: "小李", at: 2000 },
      ],
    },
    { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b", fetchImpl: f.fetchImpl, now: 5000 },
  );
  assert.ok(gm);
  assert.equal(gm.topic, "显卡涨价");
  assert.equal(gm.topics.length, 2);
  assert.equal(gm.topics[0].title, "显卡涨价");
  assert.equal(gm.promises.length, 1, "空 text 的承诺要丢掉");
  assert.equal(gm.cards.length, 1);
  assert.equal(gm.cards[0].name, "阿瓜");
  assert.equal(gm.lastMsgAt, 2000);
  assert.equal(gm.updatedAt, 5000);
  assert.equal(f.calls.length, 1);
  assert.match(String(f.calls[0].init.body), /显卡又涨价了/);
});

test("群体记忆：模型失败 / 坏 JSON / 空消息一律返回 null，不抛错", async () => {
  const opts = { baseUrl: "http://x/v1", model: "m", fetchImpl: fakeFetch("{}").fetchImpl };
  assert.equal(await summarizeGroup({ chat: "群", messages: [] }, opts), null);
  assert.equal(
    await summarizeGroup({ chat: "群", messages: [{ from: "other", text: "在吗" }] }, { ...opts, fetchImpl: fakeFetch("", { ok: false }).fetchImpl }),
    null,
  );
  assert.equal(
    await summarizeGroup({ chat: "群", messages: [{ from: "other", text: "在吗" }] }, { ...opts, fetchImpl: fakeFetch("这不是 JSON").fetchImpl }),
    null,
  );
  assert.equal(
    await summarizeGroup({ chat: "群", messages: [{ from: "other", text: "在吗" }] }, { baseUrl: "", model: "m" }),
    null,
  );
});

test("群体记忆：渲染成紧凑文本（含人物卡 / 承诺 / 梗）", () => {
  const gm = {
    ...emptyGroupMemory("群"),
    topic: "显卡",
    summary: "在聊换显卡",
    participants: ["阿瓜", "小李"],
    promises: [{ by: "阿瓜", text: "发你链接", at: 1 }],
    questions: [{ by: "小李", text: "值不值", at: 1 }],
    memes: [{ text: "等等党", meaning: "等降价的人" }],
    cards: [{ name: "阿瓜", note: "装机党", topics: ["显卡"], traits: ["爱发链接"] }],
    updatedAt: 1,
  };
  const text = renderGroupMemory(gm);
  assert.match(text, /这个群最近在聊「显卡」：在聊换显卡/);
  assert.match(text, /阿瓜答应过：发你链接/);
  assert.match(text, /小李问的「值不值」还没人答/);
  assert.match(text, /等等党（等降价的人）/);
  assert.match(text, /阿瓜：装机党/);
  assert.ok(text.length <= 600);
});

test("群体记忆：刷新判断（首次 / 到点 / 换话题）", () => {
  const gm = { ...emptyGroupMemory("群"), updatedAt: 1000, lastTopicHash: "aaa" };
  assert.equal(shouldRefreshGroupMemory(emptyGroupMemory("群"), "aaa", 2000, 900_000), true, "首次要整理");
  assert.equal(shouldRefreshGroupMemory(gm, "aaa", 1000 + 800_000, 900_000), false, "没到点");
  assert.equal(shouldRefreshGroupMemory(gm, "aaa", 1000 + 900_000, 900_000), true, "到点");
  assert.equal(shouldRefreshGroupMemory(gm, "bbb", 2000, 900_000, true), true, "换话题提前整理");
  assert.equal(shouldRefreshGroupMemory(gm, "bbb", 2000, 900_000, false), false, "关掉换话题触发");
});

test("群体记忆：存取往返（坏文件当没有）", () => {
  const dir = mkdtempSync(join(tmpdir(), "group-mem-"));
  const store = new GroupMemoryStore(dir);
  assert.equal(store.load("群").updatedAt, 0);
  store.put("群", {
    ...emptyGroupMemory("群"),
    topic: "显卡",
    promises: [{ by: "阿瓜", text: "发链接", at: 1 }],
    updatedAt: 1234,
  });
  const again = new GroupMemoryStore(dir);
  const loaded = again.load("群");
  assert.equal(loaded.topic, "显卡");
  assert.equal(loaded.promises[0].text, "发链接");
  assert.ok(groupMemoryFile(dir, "群").endsWith(".json"));
});

test("群体记忆：注入简报（PC tick）+ PendingQueue 透传", async () => {
  const dir = mkdtempSync(join(tmpdir(), "group-inject-"));
  const store = new GroupMemoryStore(dir);
  const now = Date.now();
  store.put("张三", {
    ...emptyGroupMemory("张三"),
    topic: "显卡",
    summary: "在聊换显卡",
    participants: ["阿瓜"],
    promises: [{ by: "阿瓜", text: "明天发你链接", at: now }],
    memes: [],
    cards: [{ name: "阿瓜", note: "装机党", topics: ["显卡"] }],
    updatedAt: now,
  });

  const world = new World();
  const messages = [
    { localId: 1, text: "显卡又涨了", from: "other", at: now - 2000 },
    { localId: 2, text: "等等党永不服输", from: "other", at: now - 1000 },
  ];
  const device = makeDevice();
  let ctx = null;
  const auto = new AutoChat({
    device,
    actuator: new Actuator(device, { rng: createRng(7) }),
    ocr: { async recognize() { return { lines: [], text: "", ms: 1 }; } },
    graph: GRAPH,
    world,
    brain: new ScriptedBrain({ template: "收到" }),
    pc: fakePc({ chats: [chatSummary()], messages }),
    config: {
      pc: { mode: "pc" },
      styleLearn: { enabled: false },
      policy: { quietHours: null, whitelist: [], mergeWindowMs: 0 },
      groupMemory: { enabled: true, dir },
      handoff: async (c) => {
        ctx = c;
        return "pending-group-mem";
      },
    },
    sendReply: async () => ({ ok: true }),
  });

  const r = await auto.tick();
  assert.equal(r.acted, true, r.reason);
  assert.ok(ctx, "应该挂给主模型");
  assert.match(String(ctx.groupMemory), /这个群最近在聊「显卡」/);
  assert.match(String(ctx.groupMemory), /阿瓜答应过：明天发你链接/);

  const item = new PendingQueue().add(ctx);
  assert.match(String(item.groupMemory), /装机党/);
});