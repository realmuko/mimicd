/**
 * v7.0 第二阶段：PC 微信搜索框切会话（纯逻辑 + 假 UI），不碰真微信。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chatRowScore, createOcrChatSwitcher, pickChatRow, searchBoxPoint, searchResultRegion } from "../src/act/pc-switcher.ts";

function row(text, x = 160, y = 100, w = 140, h = 18) {
  return { text, x, y, w, h };
}

test("搜索框点击点/结果区域随窗口尺寸缩放", () => {
  assert.deepEqual(searchBoxPoint(1102, 801), { x: 180, y: 71 });
  const r = searchResultRegion(1102, 801);
  assert.ok(r.x < 100 && r.x + r.w > 490);
  assert.ok(r.y <= 100 && r.y + r.h > 680);
});

test("chatRowScore：精确/包含命中；OCR 认残和搜索结果噪声仍能过阈值", () => {
  assert.equal(chatRowScore("测试群甲", "测试群甲"), 1);
  assert.ok(chatRowScore("测试群甲", "测试群甲") >= 0.9);
  assert.ok(chatRowScore("alice", "alice") === 1);
  assert.ok(chatRowScore("包含 :alice", "alice") >= 0.9);
  // 实际 OCR：搜索「alice」时把测试群乙读成带等号/错字的一行。
  assert.ok(chatRowScore("= 测试群已", "测试群乙") >= 0.72);
  assert.equal(chatRowScore("alice", "测试群乙") < 0.72, true);
  assert.equal(chatRowScore("包含 :alice", "测试群甲") < 0.72, true);
});

test("pickChatRow：精确标题优先于「包含:xxx」摘要；同分取更靠上", () => {
  const lines = [
    row("包含 :alice", 161, 120, 66, 16),
    row("alice", 161, 162, 38, 18),
    row("alice", 161, 50, 38, 18),
  ];
  const picked = pickChatRow(lines, "alice");
  assert.equal(picked.score, 1);
  assert.equal(picked.row.y, 50);
});

test("pickChatRow：群聊搜索时选最上面的真实会话行，不被下方搜索网络结果的查询词抢走", () => {
  // 实际 OCR：会话行把「灭」读成「火」(0.875)，下方链接里的查询词却读对 (0.95)。
  const lines = [
    { text: "群聊", x: 106, y: 104, w: 30, h: 14 },
    { text: "测试群已", x: 161, y: 160, w: 140, h: 18 },
    { text: "搜索网络结果", x: 138, y: 224, w: 90, h: 14 },
    { text: "《 0 测试群甲", x: 90, y: 262, w: 164, h: 22 },
  ];
  const picked = pickChatRow(lines, "测试群甲");
  assert.equal(picked.row.y, 160);
  assert.ok(picked.score >= 0.72 && picked.score < 1);
});

function uiFake({ searchLines = [row("alice", 161, 162, 38, 18)] } = {}) {
  const calls = [];
  return {
    calls,
    ui: {
      async screenshot(path) {
        calls.push(["screenshot", path]);
        writeFileSync(path, Buffer.from("fake"));
        return { ok: true, path, w: 1102, h: 801 };
      },
      async click(x, y) {
        calls.push(["click", x, y]);
        return { ok: true };
      },
      async typeText(text) {
        calls.push(["type", text]);
        return { ok: true };
      },
      async clearInput() {
        calls.push(["clear"]);
        return { ok: true };
      },
      async key(k) {
        calls.push(["key", k]);
        return { ok: true };
      },
    },
    ocr: {
      async recognize(_png, region) {
        // 只有搜索结果的识别会给我们目标行；不受区域参数影响（测试假 OCR）。
        assert.ok(region.x < 100);
        return { text: "", lines: searchLines };
      },
    },
  };
}

test("switcher：点搜索框 → 清空 → 输入目标 → OCR 结果 → 点结果行中心", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-pc-switch-"));
  const f = uiFake();
  const sw = createOcrChatSwitcher({ ui: f.ui, ocr: f.ocr, workDir: dir, sleep: async () => undefined });
  const r = await sw("alice");
  assert.equal(r.ok, true);
  const clicks = f.calls.filter((c) => c[0] === "click");
  assert.deepEqual(clicks, [["click", 180, 71], ["click", 180, 171]]);
  assert.ok(f.calls.some((c) => c[0] === "clear"));
  assert.ok(f.calls.some((c) => c[0] === "type" && c[1] === "alice"));
  assert.equal(f.calls.some((c) => c[0] === "key"), false, "成功切到目标后不该按 ESC");
});

test("switcher：结果找不到 → 清搜索框 + ESC，返回 ok:false，不点结果行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mimicd-pc-switch-"));
  const f = uiFake({ searchLines: [row("别人", 160, 160, 40, 18)] });
  const sw = createOcrChatSwitcher({ ui: f.ui, ocr: f.ocr, workDir: dir, sleep: async () => undefined });
  const r = await sw("alice");
  assert.equal(r.ok, false);
  assert.match(r.reason, /找不到目标会话/);
  assert.equal(f.calls.filter((c) => c[0] === "click").length, 1, "只点了搜索框，没点结果行");
  assert.ok(f.calls.some((c) => c[0] === "key" && c[1] === "ESC"));
  assert.ok(f.calls.filter((c) => c[0] === "clear").length >= 2);
});
