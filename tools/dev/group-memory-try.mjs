#!/usr/bin/env node
/**
 * 真机上试一次「群体记忆」整理（只读：不写群记忆、不发消息）。
 *
 *   node tools/dev/group-memory-try.mjs --chat 测试群甲
 *   node tools/dev/group-memory-try.mjs --chat 群名 --model qwen3-vl:4b-instruct \
 *     --base-url http://127.0.0.1:11434/v1
 *
 * 做三件事：
 *  1. 用 PC 本地库读这个会话最近 N 条（和引擎同一条读路径）；
 *  2. 调本机/兼容接口的模型整理成 JSON（GroupMemory）；
 *  3. 打印原始 JSON + 渲染后的简报文本 + 耗时。
 *
 * 用于「开会话之前先看看这个本机模型够不够用」。不会写 data/memory/groups。
 */

import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { createPcSource } from "../../src/pc/source.ts";
import { summarizeGroup, renderGroupMemory } from "../../src/memory/group.ts";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const dataDir = resolve(arg("data", "data"));
const chatName = arg("chat", "测试群甲");
const baseUrl = arg("base-url", "http://127.0.0.1:11434/v1");
const model = arg("model", "qwen3-vl:4b-instruct");
const limit = Math.max(6, Math.min(200, Number(arg("limit", "80")) || 80));
const timeoutMs = Math.max(5000, Number(arg("timeout", "60000")) || 60000);
const apiKey = (() => {
  const direct = arg("api-key", process.env.BAILIAN_API_KEY || "");
  if (direct) return direct;
  try {
    const f = join(dataDir, "bailian-key.txt");
    return existsSync(f) ? readFileSync(f, "utf8").trim() : "";
  } catch {
    return "";
  }
})();

function loadConfig() {
  try {
    return JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

const cfg = loadConfig();
const pc = createPcSource({ mode: "pc", ...(cfg.pc ?? {}) });
const health = await pc.health();
if (!health.ok) {
  console.error(`PC 数据源不可用：${health.reason ?? "未知原因"}`);
  process.exit(2);
}
const chats = await pc.listChats(50);
const target =
  chats.find((c) => c.name === chatName) ??
  chats.find((c) => c.name.includes(chatName) || chatName.includes(c.name));
if (!target) {
  console.error(`PC 会话列表里找不到「${chatName}」。现有：${chats.map((c) => c.name).slice(0, 15).join("、")}`);
  process.exit(3);
}

const read = await pc.readChat({ id: target.id, name: target.name, ...(target.table ? { table: target.table } : {}), ...(target.db ? { db: target.db } : {}) }, limit);
const messages = read.messages
  .filter((m) => String(m.text ?? "").trim())
  .map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}), ...(m.at ? { at: m.at } : {}) }))
  .slice(-limit);
if (messages.length < 6) {
  console.error(`消息太少（${messages.length} 条），先等群里聊聊再来。`);
  process.exit(4);
}

console.error(`[try] ${target.name}：${messages.length} 条 · model=${model} · base=${baseUrl}`);
const t0 = Date.now();
const result = await summarizeGroup({ chat: target.name, messages }, { baseUrl, model, timeoutMs, ...(apiKey ? { apiKey } : {}) });
const ms = Date.now() - t0;
if (!result) {
  console.error(`[try] 整理失败（${ms}ms）。检查模型是否在跑、是否支持 /v1/chat/completions、是否输出了 JSON。`);
  process.exit(5);
}

if (flag("json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`耗时：${ms}ms · 模型：${model}`);
  console.log("--- 渲染后的简报文本 ---");
  console.log(renderGroupMemory(result));
  console.log("--- 原始 JSON ---");
  console.log(JSON.stringify(result, null, 2));
}