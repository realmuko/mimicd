/**
 * v7.0：PC 引用回复的 UI 编辑流程（全假 UI / 假 OCR）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PcWechatTextSender, composerRegion, titleRegion } from "../src/act/pc-ui.ts";
import { quoteBubbleRegion } from "../src/act/pc-quote.ts";

function setup({ quoteText = "被引用的话", bubbleExists = true, menuHasQuote = true, menuClipped = false, emptyMenu = false, armedText = "好友：被引用的话" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-pc-ui-quote-"));
  const state = { actions: [], menuOpen: false, composer: "", typed: "", escCount: 0, scrolls: 0 };
  const ui = {
    async focus() { state.actions.push("focus"); return { ok: true, x:390, y:119, w:1102, h:801 }; },
    async screenshot(path) {
      state.actions.push("screenshot");
      writeFileSync(path, Buffer.from("fake"));
      return { ok: true, path, x:390, y:119, w:1102, h:801 };
    },
    async click(x, y) {
      state.actions.push(`click:${x},${y}`);
      if (state.menuOpen) {
        state.menuOpen = false;
        state.composer = armedText; // 「引用」菜单项被点中
        return { ok: true };
      }
      return { ok: true };
    },
    async rightClick(x, y) {
      state.actions.push(`right:${x},${y}`);
      state.menuOpen = true;
      return { ok: true };
    },
    async scroll(x, y, notches) {
      state.actions.push(`scroll:${notches}`);
      state.scrolls++;
      return { ok: true };
    },
    async typeText(text) {
      state.actions.push(`type:${text}`);
      state.typed = text;
      state.composer += text;
      return { ok: true };
    },
    async key(k) {
      state.actions.push(`key:${k}`);
      if (k === "ESC") { state.escCount++; state.menuOpen = false; }
      if (k === "ENTER") state.composer = "";
      return { ok: true };
    },
    async clearInput() { state.actions.push("clear"); state.composer = ""; return { ok: true }; },
  };
  const ocr = {
    async recognize(png, region) {
      if (!region) {
        return {
          text: "",
          lines: state.menuOpen && !emptyMenu ? [
            { text: "复制", x: 600, y: 355, w: 40, h: 20 },
            { text: "转发...", x: 600, y: 530, w: 70, h: 20 },
            ...(menuHasQuote && !menuClipped ? [{ text: "引用", x: 600, y: 690, w: 50, h: 20 }] : []),
            { text: "删除", x: 600, y: 744, w: 40, h: 20 },
          ] : [],
        };
      }
      // quoteBubbleRegion 比 titleRegion/composerRegion 高得多（h>200）
      if (region.h > 200) {
        return { text: "", lines: bubbleExists ? [{ text: "好友：被引用的话", x: 479, y: 320, w: 315, h: 20 }] : [] };
      }
      if (region.y < 100) return { text: "测试群（23）", lines: [] }; // title
      return { text: state.composer, lines: [] }; // composer
    },
  };
  const verifyCalls = [];
  const sender = new PcWechatTextSender({
    ui,
    ocr,
    workDir: dir,
    quoteText,
    sleep: async () => undefined,
    verifySent: async (ctx) => { verifyCalls.push(ctx); return "sent"; },
  });
  return { sender, state, verifyCalls };
}

test("引用 happy path：右键收到的气泡 → 点引用 → 确认引用条 → 输入正文 → Enter → verifySent", async () => {
  const { sender, state, verifyCalls } = setup();
  const r = await sender.sendText("测试群", "回复正文");
  assert.equal(r.status, "sent");
  assert.ok(state.actions.includes("right:637,330"), "在气泡中心右键");
  assert.ok(state.actions.includes("click:625,700"), "点 OCR 找到的引用菜单项");
  assert.ok(state.actions.includes("type:回复正文"));
  assert.ok(state.actions.includes("key:ENTER"));
  assert.equal(state.actions.filter((a) => a === "key:ENTER").length, 1);
  assert.equal(state.escCount, 0);
  assert.equal(verifyCalls.length, 1);
});

test("引用原文不在当前屏 → not_sent，不右键、不输入、不按 Enter", async () => {
  const { sender, state } = setup({ bubbleExists: false });
  const r = await sender.sendText("测试群", "回复正文");
  assert.equal(r.status, "not_sent");
  assert.equal(state.actions.some((a) => a.startsWith("right:")), false);
  assert.equal(state.actions.includes("key:ENTER"), false);
  assert.equal(state.actions.some((a) => a.startsWith("type:")), false);
});

test("右键菜单里既没引用项也没有复制锚点 → ESC 关菜单，not_sent，不输入不按 Enter", async () => {
  const { sender, state } = setup({ emptyMenu: true });
  const r = await sender.sendText("测试群", "回复正文");
  assert.equal(r.status, "not_sent");
  assert.ok(state.escCount >= 1);
  assert.equal(state.actions.includes("key:ENTER"), false);
  assert.equal(state.actions.some((a) => a.startsWith("type:")), false);
});

test("点了引用但 OCR 没确认到引用条 → unknown，不输入不按 Enter", async () => {
  const { sender, state } = setup({ armedText: "完全无关的文字" });
  const r = await sender.sendText("测试群", "回复正文");
  assert.equal(r.status, "unknown");
  assert.equal(state.actions.includes("key:ENTER"), false);
  assert.equal(state.actions.some((a) => a.startsWith("type:")), false);
});

test("右键菜单被窗口底边截断（OCR 读不到引用）→ 由「复制」锚点推断并点击，发送成功", async () => {
  const { sender, state, verifyCalls } = setup({ menuClipped: true });
  const r = await sender.sendText("测试群", "回复正文");
  assert.equal(r.status, "sent");
  // 复制行 y=355，推断引用项 y=688，中心 y=698；x=620。
  assert.ok(state.actions.includes("click:620,698"), "点由复制锚点推出来的引用项");
  assert.equal(state.actions.includes("key:ENTER"), true);
  assert.equal(verifyCalls.length, 1);
});
