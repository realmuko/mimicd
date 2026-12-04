/**
 * 用真实的 PC 微信库渲染一份「情景包」，看新老两版上下文差多少。
 *
 *   node tools/dev/render-pack.mjs                 # 自动挑消息最多的会话
 *   node tools/dev/render-pack.mjs --chat 某群名   # 按名字/备注过滤
 *   node tools/dev/render-pack.mjs --limit 120 --keep 60
 *
 * 只读：不写库、不发消息、不改世界模型。
 */

import { createPcSource } from "../../src/pc/source.ts";
import { buildContextPack, renderContextPack } from "../../src/context/pack.ts";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? String(process.argv[i + 1] ?? fallback) : fallback;
}

const limit = Math.max(20, Math.min(2000, Number(arg("limit", "120")) || 120));
const keep = Math.max(5, Math.min(200, Number(arg("keep", "60")) || 60));
const want = arg("chat");

const src = createPcSource({ mode: "auto" });
const health = await src.health().catch((e) => ({ ok: false, reason: String(e?.message ?? e) }));
if (!health.ok) {
  console.error(`PC 源不可用：${health.reason ?? "未知原因"}`);
  process.exit(1);
}

const chats = (await src.listChats(60)).filter((c) => c.readable !== false);
let chat = want ? chats.find((c) => c.name.includes(want) || c.id.includes(want)) : null;
if (!chat) {
  // 没有指定就挑消息最多的那个（挨个读尾部，取条数最多的）
  let best = null;
  for (const c of chats.slice(0, 20)) {
    const r = await src.readChat(c, limit);
    if (!r.messages.length) continue;
    if (!best || r.messages.length > best.n) best = { c, n: r.messages.length };
  }
  chat = best?.c ?? null;
}
if (!chat) {
  console.error("没找到可读的会话");
  process.exit(1);
}

const res = await src.readChat(chat, limit);
const messages = res.messages.map((m) => ({
  at: m.at,
  from: m.from,
  text: m.text,
  ...(m.sender ? { sender: m.sender } : {}),
  ...(m.type ? { type: m.type } : {}),
}));

const now = Date.now();
const pack = buildContextPack(messages, {
  now,
  chat: chat.name,
  kind: chat.kind,
  maxMessages: keep,
});

console.log(`# ${chat.name}（${chat.kind === "group" ? "群聊" : "私聊"}）· 读了 ${res.messages.length} 条 · 用了 ${pack.entries.length} 条\n`);
console.log("## 旧的做法（这拍只给模型这批最后 12 条，没有时间、没有我上一句）\n");
const oldRows = res.messages.slice(-12).map((m) => `${m.from === "me" ? "我" : m.sender || "对方"}：${m.text}`);
console.log(oldRows.join("\n"));

console.log("\n## 新的情景包\n");
console.log(renderContextPack(pack));