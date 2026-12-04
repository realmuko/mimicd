/**
 * DSH 叫醒挂掉时的独立兜底：不经过 DSH，直接看引擎的待办，自己写一句、交给引擎发。
 *
 * 2026-12-03：DSH 桌面端起不来（schedule 存储损坏/工作区空），群里没人接话。
 * 这个进程和 DSH 无关，只依赖引擎 65480 + 百炼 API。
 *
 * 运行：node tools/dev/pending-fallback.mjs
 */

import { readFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENGINE = "http://127.0.0.1:65480";
const BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const MODEL = process.env.FALLBACK_MODEL ?? "qwen3.6-flash";
const MIN_AGE_MS = Number(process.env.FALLBACK_MIN_AGE_MS ?? 25000);
const PER_CHAT_GAP_MS = Number(process.env.FALLBACK_GAP_MS ?? 90000);
const LOG = join(ROOT, "data", "fallback.log");

const SENSITIVE = /航母|军舰|战舰|补给舰|导弹|核弹|军事|战争|开战|军队|部队|解放军|美军|日军|政治|政府|政权|主席|总统|共产党|国民党|大选|选举|新闻联播|记者|示威|游行|镇压|色情|裸|嫖|卖淫/;

function key() {
  try {
    return readFileSync(join(ROOT, "data", "bailian-key.txt"), "utf8").trim();
  } catch {
    return "";
  }
}

function log(msg) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* ignore */
  }
}

function clean(t) {
  return String(t ?? "")
    .replace(/<msg>[\s\S]*?<\/msg>/g, "[卡片]")
    .replace(/<\/?[a-z][^>]{0,200}>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function personaText() {
  try {
    return readFileSync(join(ROOT, "data", "style", "人设.md"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2))
      .join("\n");
  } catch {
    return "升天肥鱼，说话短、像群友。";
  }
}

function styleSamples(chat) {
  try {
    const raw = readFileSync(join(ROOT, "data", "style", `说话方式.${chat}.md`), "utf8");
    const lines = [];
    let inBlock = false;
    for (const line of raw.split(/\r?\n/)) {
      if (/^```/.test(line.trim())) {
        inBlock = !inBlock;
        continue;
      }
      if (inBlock && line.trim()) lines.push(line.trim());
    }
    return lines.slice(0, 24);
  } catch {
    return [];
  }
}

async function generate(item) {
  const apiKey = key();
  if (!apiKey) return null;
  const rows = (item.messages || [])
    .slice(-12)
    .map((m) => ({ who: m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方", text: clean(m.text) }))
    .filter((r) => r.text && !SENSITIVE.test(r.text));
  if (rows.length === 0) return null;
  if (rows[rows.length - 1].who === "我") return { skip: true };

  const samples = styleSamples(item.chat);
  const body = [
    "你是谁：",
    personaText(),
    "",
    samples.length ? "群里平时是这么说话的（学口气，别照抄）：\n" + samples.map((s) => "- " + s).join("\n") : "",
    "",
    "最近的对话：",
    ...rows.map((r) => `${r.who}：${r.text}`),
    "",
    "规则：只写一句群友会说的话，短（大多 10 字内），不要总结、不要点评别人、不要命令别人（别说“报主题/接活/直接说”这种），不要用“笑死/啊这”开头。",
    "不想接就输出 [SKIP]。只输出那句话本身。",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: MODEL, temperature: 0.9, max_tokens: 300, messages: [{ role: "user", content: body }] }),
  });
  if (!res.ok) {
    log(`model HTTP ${res.status}`);
    return null;
  }
  const j = await res.json();
  const text = String(j?.choices?.[0]?.message?.content ?? "").trim();
  if (!text || text.includes("[SKIP]")) return { skip: true };
  const line = text.split("\n").map((x) => x.trim()).filter(Boolean).pop() ?? "";
  return line ? { text: line.slice(0, 200) } : null;
}

const attempted = new Map();
const lastSentAt = new Map();

async function once() {
  let items = [];
  try {
    const res = await fetch(`${ENGINE}/pending`, { signal: AbortSignal.timeout(5000) });
    items = (await res.json())?.items ?? [];
  } catch {
    return;
  }
  for (const item of items) {
    const age = Date.now() - Number(item.createdAt ?? 0);
    if (!Number.isFinite(age) || age < MIN_AGE_MS) continue;
    const lastChat = lastSentAt.get(item.chat) ?? 0;
    if (Date.now() - lastChat < PER_CHAT_GAP_MS) continue;
    const last = attempted.get(item.id) ?? 0;
    if (Date.now() - last < 60_000) continue;
    attempted.set(item.id, Date.now());
    const out = await generate(item).catch((err) => {
      log(`generate err ${err?.message ?? err}`);
      return null;
    });
    if (!out) continue;
    try {
      if (out.text) {
        await fetch(`${ENGINE}/pending/plan`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: item.id, plan: { speak: true, messages: [{ text: out.text }], reason: "DSH掉线兜底" } }),
        });
        lastSentAt.set(item.chat, Date.now());
        log(`sent ${item.chat}: ${out.text.slice(0, 40)}`);
      } else if (out.skip) {
        await fetch(`${ENGINE}/pending/skip`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: item.id, reason: "兜底判断不接" }),
        });
        log(`skip ${item.chat}`);
      }
    } catch (err) {
      log(`post err ${err?.message ?? err}`);
    }
  }
  for (const id of attempted.keys()) if (!items.some((i) => i.id === id)) attempted.delete(id);
}

log("fallback watcher started");
while (true) {
  await once().catch((err) => log(`loop err ${err?.message ?? err}`));
  await new Promise((r) => setTimeout(r, 8000));
}