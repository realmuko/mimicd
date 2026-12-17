/**
 * v7.0 PC UI 操作器：标题保护、输入确认、Enter 之后不下安全结论。
 * 全是假 UI/假 OCR，不碰真微信。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PcWechatTextSender, normalizeChatTitle, composerLooksLike, titleRegion, composerRegion } from "../src/act/pc-ui.ts";

test("normalizeChatTitle：去空白、去群人数后缀、大小写归一", () => {
  assert.equal(normalizeChatTitle("测试群甲（23）"), "测试群甲");
  assert.equal(normalizeChatTitle("测试群甲 (23)"), "测试群甲");
  assert.equal(normalizeChatTitle("  A l i c e  "), "alice");
  assert.notEqual(normalizeChatTitle("测试群甲（23）"), normalizeChatTitle("测试群乙（9）"));
});

test("normalizeChatTitle：Windows OCR 把群人数 (101) 认成「 0 01）」也能还原", () => {
  assert.equal(normalizeChatTitle("测试群甲 0 01）"), "测试群甲");
  assert.equal(normalizeChatTitle("测试群甲 001)"), "测试群甲");
});

test("composerLooksLike：占位符不算输入；OCR 漏几个字仍可确认是同一句", () => {
  assert.equal(composerLooksLike("长按鼠标语音输入", "PC 操作层测试"), false);
  assert.equal(composerLooksLike("PC 操 作 层", "PC 操作层测试"), true);
  assert.equal(composerLooksLike("P C 操作层测试", "PC 操作层测试"), true);
  assert.equal(composerLooksLike("囟端已纟刭妾上了 0", "电脑端已经接上了"), true);
  assert.equal(composerLooksLike("完全无关", "PC 操作层测试"), false);
  assert.equal(composerLooksLike("", "PC 操作层测试"), false);
});

test("标题/输入框的 OCR 区域随窗口尺寸缩放", () => {
  const tr = titleRegion(1102, 801);
  assert.equal(tr.x, 364);
  assert.ok(tr.x < 396 && tr.x + tr.w > 570);
  assert.ok(tr.y < 60 && tr.y + tr.h > 80);
  const cr = composerRegion(1102, 801);
  assert.ok(cr.x < 404 && cr.x + cr.w > 800 && cr.y <= 646 && cr.y + cr.h > 750);
});

function harness({ title = "测试群（23）", focusOk = true, switchTo = null, typeOk = true, composerOverride = null, verifyResult = "sent", enterOk = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-pc-ui-"));
  const state = { title, typed: "", actions: [], screenshotCount: 0 };
  const ui = {
    async focus() {
      state.actions.push("focus");
      return focusOk ? { ok: true, x: 390, y: 119, w: 1102, h: 801 } : { ok: false, error: "FOREGROUND_DENIED" };
    },
    async screenshot(path) {
      state.actions.push("screenshot");
      state.screenshotCount++;
      writeFileSync(path, Buffer.from("fake-png"));
      return { ok: true, path, x: 390, y: 119, w: 1102, h: 801 };
    },
    async click(x, y) {
      state.actions.push(`click:${x},${y}`);
      return { ok: true };
    },
    async typeText(text) {
      state.actions.push(`type:${text}`);
      if (!typeOk) return { ok: false, error: "clipboard failed" };
      state.typed = text;
      return { ok: true };
    },
    async key(k) {
      state.actions.push(`key:${k}`);
      if (!enterOk) return { ok: false, error: "key failed" };
      if (k === "ENTER") state.typed = "";
      return { ok: true };
    },
  };
  const ocr = {
    async recognize(_png, region) {
      // 上面是标题区域，下面是输入框区域。
      if (region && region.y < 200) return { text: state.title, lines: [] };
      const text = composerOverride !== null ? composerOverride : state.typed;
      return { text, lines: [] };
    },
  };
  const verifyCalls = [];
  const sender = new PcWechatTextSender({
    ui,
    ocr,
    workDir: dir,
    sleep: async () => undefined,
    ...(switchTo
      ? {
          switchChat: async () => {
            state.actions.push("switchChat");
            if (switchTo === false) return { ok: false, reason: "search no result" };
            state.title = switchTo;
            return { ok: true };
          },
        }
      : {}),
    verifySent: async (ctx) => {
      verifyCalls.push(ctx);
      return verifyResult;
    },
  });
  return { sender, state, verifyCalls };
}

test("happy path：focus → 标题核对 → 点击输入框 → 输入 → 确认输入框 → 一次 Enter → verifySent", async () => {
  const { sender, state, verifyCalls } = harness();
  const r = await sender.sendText("测试群", "PC 操作层测试");
  assert.equal(r.status, "sent");
  assert.deepEqual(state.actions, [
    "focus",
    "screenshot",
    "click:520,650",
    "type:PC 操作层测试",
    "screenshot",
    "key:ENTER",
    "screenshot",
  ]);
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].chat, "测试群");
  assert.equal(verifyCalls[0].text, "PC 操作层测试");
});

test("标题不是目标会话且没有切换器：not_sent，绝不点击/输入/Enter", async () => {
  const { sender, state } = harness({ title: "别的群（9）" });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "not_sent");
  assert.match(r.reason, /不是目标/);
  assert.deepEqual(state.actions, ["focus", "screenshot"]);
});

test("可切换会话：切完重新截图+OCR核对标题，再发送", async () => {
  const { sender, state } = harness({ title: "别的群（9）", switchTo: "测试群（23）" });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "sent");
  assert.deepEqual(state.actions.slice(0, 4), ["focus", "screenshot", "switchChat", "screenshot"]);
  assert.ok(state.actions.includes("key:ENTER"));
});

test("切会话失败 → not_sent，不输入不 Enter", async () => {
  const { sender, state } = harness({ title: "别的群（9）", switchTo: false });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "not_sent");
  assert.equal(state.actions.includes("key:ENTER"), false);
  assert.equal(state.actions.some((a) => a.startsWith("type:")), false);
});

test("切了会话但标题仍不对 → not_sent，不输入不 Enter", async () => {
  const { sender, state } = harness({ title: "别的群（9）", switchTo: "还是别的群（9）" });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "not_sent");
  assert.match(r.reason, /切会话后标题仍是/);
  assert.equal(state.actions.includes("key:ENTER"), false);
});

test("前台切不过去 → not_sent，不截图不点击", async () => {
  const { sender, state } = harness({ focusOk: false });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "not_sent");
  assert.deepEqual(state.actions, ["focus"]);
});

test("粘贴命令失败 → unknown，不按 Enter", async () => {
  const { sender, state } = harness({ typeOk: false });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "unknown");
  assert.equal(state.actions.includes("key:ENTER"), false);
});

test("输入后 OCR 没确认到文字 → unknown，不按 Enter", async () => {
  const { sender, state } = harness({ composerOverride: "长按鼠标语音输入" });
  const r = await sender.sendText("测试群", "PC 操作层测试");
  assert.equal(r.status, "unknown");
  assert.equal(state.actions.includes("key:ENTER"), false);
});

test("Enter 命令失败 → unknown（已输入过，不能回退手机）", async () => {
  const { sender } = harness({ enterOk: false });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "unknown");
});

test("Enter 后 verifySent=sent 才返回 sent", async () => {
  const { sender } = harness({ verifyResult: "sent" });
  assert.equal((await sender.sendText("测试群", "hi")).status, "sent");
  for (const ev of ["not_sent", "unknown"]) {
    const { sender: s } = harness({ verifyResult: ev });
    const r = await s.sendText("测试群", "hi");
    assert.equal(r.status, "unknown", `verifySent=${ev} 时不能说自己已发`);
  }
});

test("识别标题用完整群名+人数后缀，不误配相似群", async () => {
  const { sender, state } = harness({ title: "测试群二（23）" });
  const r = await sender.sendText("测试群", "hi");
  assert.equal(r.status, "not_sent");
  assert.equal(state.actions.includes("key:ENTER"), false);
});
