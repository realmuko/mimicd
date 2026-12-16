import test from "node:test";
import assert from "node:assert/strict";

import { PendingBridge } from "../lib/bridge.js";

test("自动识图：唤醒前先读最后一张图，把描述写进提示词", async () => {
  let readArgs = null;
  let prompt = "";
  const engine = {
    async pending() {
      return { items: [] };
    },
    async stickers() {
      return { moods: {} };
    },
    async readImage(chat, args) {
      readArgs = { chat, ...args };
      return { ok: true, text: "一张截图：群里在聊显卡涨价，阿瓜发了价格表。" };
    },
  };
  const schedule = {
    async create(arg) {
      if (arg && typeof arg === "object" && arg.prompt) {
        prompt = arg.prompt;
      } else {
        prompt = String(arg?.prompt ?? "");
      }
      return { ok: true };
    },
  };
  const bridge = new PendingBridge({
    engine,
    sessionId: "session-test",
    schedule,
    intervalMs: 8000,
    log: () => {},
  });
  const item = {
    id: "p1",
    chat: "家庭群",
    kind: "group",
    briefing: true,
    briefingMode: "topic",
    pcHash: "hash",
    messages: [{ from: "other", text: "[图片]", sender: "阿瓜", localId: 42, at: 1000 }],
  };
  await bridge.wake(item);
  assert.deepEqual(readArgs, { chat: "家庭群", which: 1, localId: 42, at: 1000, hash: "hash" });
  assert.match(prompt, /图片内容（引擎已经先看了/);
  assert.match(prompt, /显卡涨价/);
  assert.doesNotMatch(prompt, /必须先调用 wechat_read_image/);
});

test("自动识图失败：提示词明确说没读出，不让模型猜", async () => {
  let prompt = "";
  const engine = {
    async pending() {
      return { items: [] };
    },
    async stickers() {
      return { moods: {} };
    },
    async readImage() {
      return { ok: false, reason: "这一屏没看到对方发的图片" };
    },
  };
  const schedule = {
    async create(arg) {
      prompt = typeof arg === "object" ? arg.prompt : String(arg?.prompt ?? "");
      return { ok: true };
    },
  };
  const bridge = new PendingBridge({ engine, sessionId: "s", schedule, log: () => {} });
  await bridge.wake({
    id: "p2",
    chat: "家庭群",
    kind: "group",
    messages: [{ from: "other", text: "[图片]", sender: "阿瓜" }],
  });
  assert.match(prompt, /图片没读出来/);
  assert.match(prompt, /别猜图里是什么/);
});
test("自动读链接：唤醒前先读，标题/正文进提示词", async () => {
  let prompt = "";
  const engine = {
    async pending() {
      return { items: [] };
    },
    async stickers() {
      return { moods: {} };
    },
    async readLink(chat, which) {
      assert.equal(chat, "家庭群");
      assert.equal(which, 1);
      return { ok: true, title: "显卡为什么涨价", text: "文章说显存和算力需求一起涨。" };
    },
  };
  const schedule = {
    async create(arg) {
      prompt = typeof arg === "object" ? arg.prompt : String(arg?.prompt ?? "");
      return { ok: true };
    },
  };
  const bridge = new PendingBridge({ engine, sessionId: "s", schedule, log: () => {} });
  await bridge.wake({
    id: "l1",
    chat: "家庭群",
    kind: "group",
    messages: [{ from: "other", text: "[链接] 显卡为什么涨价", sender: "阿瓜" }],
  });
  assert.match(prompt, /链接内容（引擎已经先读了/);
  assert.match(prompt, /显卡为什么涨价/);
  assert.match(prompt, /显存和算力需求一起涨/);
  assert.doesNotMatch(prompt, /想读就调用工具 wechat_read_link/);
});

test("自动读链接失败：提示词说没打开，不让猜正文", async () => {
  let prompt = "";
  const engine = {
    async pending() {
      return { items: [] };
    },
    async stickers() {
      return { moods: {} };
    },
    async readLink() {
      return { ok: false, reason: "没找到这张卡片" };
    },
  };
  const schedule = {
    async create(arg) {
      prompt = typeof arg === "object" ? arg.prompt : String(arg?.prompt ?? "");
      return { ok: true };
    },
  };
  const bridge = new PendingBridge({ engine, sessionId: "s", schedule, log: () => {} });
  await bridge.wake({
    id: "l2",
    chat: "家庭群",
    kind: "group",
    messages: [{ from: "other", text: "[文章] 一篇长文", sender: "阿瓜" }],
  });
  assert.match(prompt, /链接没读出来/);
  assert.match(prompt, /别猜文章内容/);
});

test("唤醒回执：schedule 成功后调用 engine.markWoken", async () => {
  let woke = "";
  const engine = {
    async pending() {
      return { items: [] };
    },
    async stickers() {
      return { moods: {} };
    },
    async markWoken(id) {
      woke = id;
      return { ok: true };
    },
  };
  const schedule = { async create() { return { ok: true }; } };
  const bridge = new PendingBridge({ engine, sessionId: "s", schedule, log: () => {} });
  await bridge.wake({ id: "w1", chat: "家庭群", kind: "group", messages: [{ from: "other", text: "在吗" }] });
  assert.equal(woke, "w1");
});
