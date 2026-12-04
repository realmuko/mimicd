/**
 * 4.3 离线 A/B：同一批真实群聊上下文，用几种不同的「提示条件」生成回复，再让评委模型打分。
 *
 * 目的：不要再凭感觉往提示词里加规则；用数据决定角色卡/示例/意图/温度哪个真的让回复更像人。
 *
 *   node tools/eval/reply-eval.mjs --chat 毁灭菇翘嘴软饭群 --n 12
 *
 * 只读 PC 微信库；生成与打分都走百炼 MaaS（key: data/bailian-key.txt）。
 * 输出：data/eval/report-<ts>.md + .json
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createPcSource } from "../../src/pc/source.ts";
import { buildContextPack, renderContextPack } from "../../src/context/pack.ts";
import { formatPendingPrompt } from "../../plugin/lib/bridge.js";

const ROOT = resolve(import.meta.dirname, "../..");
const BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const MODEL = "deepseek-v4.1-flash-1017";
const JUDGE = "qwen3.7-plus";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? String(process.argv[i + 1] ?? fallback) : fallback;
}

const CHAT = arg("chat", "");
const N = Math.max(4, Math.min(40, Number(arg("n", "12")) || 12));
const WINDOW = 18;

function readKey() {
  for (const p of [join(ROOT, "data/bailian-key.txt"), process.env.USERPROFILE + "/.dsh/speak-key.txt"]) {
    try {
      const t = readFileSync(p, "utf8").trim();
      if (t.length > 20) return t;
    } catch {}
  }
  return process.env.DASHSCOPE_API_KEY || process.env.BAILIAN_API_KEY || "";
}

const KEY = readKey();
if (!KEY) {
  console.error("没有百炼 key（data/bailian-key.txt）");
  process.exit(1);
}

async function chat(messages, { model = MODEL, temperature = 0.7, maxTokens = 400 } = {}) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, temperature, max_tokens: maxTokens, messages }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return String(j?.choices?.[0]?.message?.content ?? "").trim();
}

// ---------------------------------------------------------------------------
// 四种条件
// ---------------------------------------------------------------------------

/** A. 现在的规则版（负向禁令为主） */
const RULES = [
  "你在群里用自己的号聊天，不是助手，不是 AI。",
  "规则：",
  "- 不是每条都要回；大部分消息看看就行。",
  "- 优先接最新那句；也可以接更早那句、接着自己上一条说，或者不回。",
  "- 别当问答机；别人问你不一定答，可以反问。",
  "- 大部分时候是反应：笑死 / 啊？ / 真的假的 / 骂两句 / 自嘲 / 追问，不是发表看法。",
  "- 别当评论员：不评价别人说得对不对、好不好，不总结气氛，不下结论。",
  "- 不确定就别说：不用可能 / 应该 / 好像 / 感觉 / 大概 / 也许 / 听说 / 据说这类词。",
  "- 别自己脑补指责：别人没说你，就别先喊冤、自证、解释「别赖我 / 我也没办法」。",
  "- 大多数时候不到 10 个字，偶尔 20~30 字；不写句号。",
].join("\n");

/** B/C 用的角色卡（从 data/style/人设.md 读） */
function readPersona() {
  try {
    return readFileSync(join(ROOT, "data/style/人设.md"), "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2))
      .join("\n");
  } catch {
    return "";
  }
}

const PERSONA = readPersona() || "我叫升天肥鱼，主人是升天；说话短，爱接梗。";

/** 从真实历史里挑「别人说一句 → 某人回一句」的短对当示例（不用模型，纯取样）。 */
function pickFewShot(rows, k = 5) {
  const pairs = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    if (prev.from !== "other" || cur.from !== "other") continue;
    const a = String(prev.text ?? "").trim();
    const b = String(cur.text ?? "").trim();
    if (!a || !b) continue;
    if (a.length > 40 || b.length > 24 || b.length < 2) continue;
    if (/^\[/.test(a) || /^\[/.test(b)) continue;
    if (/https?:|www\./.test(a + b)) continue;
    pairs.push(`- 「${a}」→「${b}」`);
    if (pairs.length >= k) break;
  }
  return pairs;
}

const VARIANT_TEMP = { A: 0.7, B: 0.9, C: 0.9, D: 1.0, P: 0.9 };

function buildPrompt(variant, ctxText, fewShot, intent, item = null) {
  if (variant === "P" && item) {
    // 真的生产提示词（规则 + 人设 + 记忆 + 工具说明 + 局面），只在末尾加一句调试约束
    return formatPendingPrompt(item, null, null) + "\n\n（调试：只输出你打算发的那句话；不想接输出 [SKIP]；不要调用工具、不要解释。）";
  }
  const head = [];
  if (variant === "A") {
    head.push(RULES);
    head.push("", "最近的对话：", ctxText);
    head.push("", "只输出要发出去的那句；不想接就输出 [SKIP]；不要解释。");
    return head.join("\n");
  }

  head.push("## 你是谁", PERSONA, "");
  if (fewShot.length) {
    head.push("## 群里的人是这么说话的（学口气，别照抄）");
    head.push(...fewShot.map((x) => `  ${x}`));
    head.push("");
  }
  head.push("## 最近的对话", ctxText, "");
  if (variant === "C" || variant === "D") {
    head.push("## 先选一个意图，再说话");
    head.push("意图只能选一个：接梗 / 附和+补充 / 问回去 / 说自己的事 / 只发表情 / 不接");
    head.push("先在心里选，然后只输出要说的话（不要输出意图名）。不想接就输出 [SKIP]。");
  } else {
    head.push("只输出要发出去的话；不想接就输出 [SKIP]；不要解释。");
  }
  void intent;
  return head.join("\n");
}

// ---------------------------------------------------------------------------
// 采样
// ---------------------------------------------------------------------------

function pickChats(chats) {
  const want = CHAT.trim();
  return want ? chats.filter((c) => c.name.includes(want) || c.id.includes(want)) : chats.filter((c) => c.kind === "group").slice(0, 1);
}

function buildContexts(rows) {
  const out = [];
  for (let end = rows.length - 2; end >= WINDOW && out.length < N; end -= Math.max(3, Math.floor(WINDOW / 3))) {
    const slice = rows.slice(end - WINDOW, end);
    if (!slice.some((m) => m.from === "other")) continue;
    const pack = buildContextPack(slice, { now: Date.now(), chat: "群", kind: "group", maxMessages: WINDOW, breakMs: 6 * 3600_000 });
    const ctx = renderContextPack(pack);
    if (!ctx || ctx.length < 60) continue;
    out.push({ ctx, slice, lastAt: slice[slice.length - 1]?.at ?? 0 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 评委
// ---------------------------------------------------------------------------

const JUDGE_SYS = [
  "你是聊天质量评委。看一段群聊上下文和一条由同一个角色写出的回复，按 1-5 打分。",
  "只输出 JSON：{\"natural\":1-5,\"coherent\":1-5,\"voice\":1-5,\"antiComment\":1-5,\"overall\":1-5,\"why\":\"一句话\"}",
  "natural=像群友随手打的一句话（不像 AI、不像客服/助手）；",
  "coherent=接得上这段话，指代/情绪对得上，不是自己脑补出来的靶子；",
  "voice=像这个群的人（口气、长度、梗），不是通用网友；",
  "antiComment=不像‘点评/分析/总结/评价别人’——越高越不像。",
].join("\n");

async function judge(ctx, reply) {
  const raw = await chat(
    [
      { role: "system", content: JUDGE_SYS },
      { role: "user", content: `上下文：\n${ctx}\n\n回复：${reply}\n\n打分。` },
    ],
    { model: JUDGE, temperature: 0.2, maxTokens: 1500 },
  );
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return {
      natural: Number(j.natural) || 0,
      coherent: Number(j.coherent) || 0,
      voice: Number(j.voice) || 0,
      antiComment: Number(j.antiComment) || 0,
      overall: Number(j.overall) || 0,
      why: String(j.why ?? "").slice(0, 120),
    };
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------------------

const src = createPcSource({ mode: "auto" });
const health = await src.health();
if (!health.ok) {
  console.error(`PC 不可用：${health.reason ?? ""}`);
  process.exit(1);
}
const chats = await src.listChats(40);
const picked = pickChats(chats)[0];
if (!picked) {
  console.error("没找到群");
  process.exit(1);
}
const read = await src.readChat({ id: picked.id, name: picked.name, ...(picked.table ? { table: picked.table } : {}) }, 300);
const rows = read.messages.filter((m) => typeof m.text === "string" && m.text.trim());
console.log(`群：${picked.name}  历史 ${rows.length} 条`);

const contexts = buildContexts(rows).slice(0, N);
const fewShot = pickFewShot(rows.slice(0, 120), 5);
console.log(`上下文 ${contexts.length} 个，示例 ${fewShot.length} 条`);

const variants = ["A", "B", "C", "P"];
const results = [];
for (const v of variants) {
  const items = contexts.map((c) => ({ c, v }));
  const got = await mapLimit(items, 4, async ({ c }) => {
    const item = {
      id: "eval",
      chat: picked.name,
      kind: "group",
      needsJudgment: false,
      messages: (c.slice ?? []).slice(-12).map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
      context: c.ctx,
    };
    const prompt = buildPrompt(v, c.ctx, fewShot, null, item);
    let text = "";
    try {
      text = await chat([{ role: "user", content: prompt }], { temperature: VARIANT_TEMP[v], maxTokens: 1200 });
    } catch (e) {
      return { ctx: c.ctx, reply: "", err: String(e?.message ?? e) };
    }
    const reply = text.replace(/^["「『]|["」』]$/g, "").trim();
    if (!reply || reply === "[SKIP]" || /^skip$/i.test(reply)) return { ctx: c.ctx, reply: "[SKIP]" };
    const score = await judge(c.ctx, reply).catch(() => null);
    return { ctx: c.ctx, reply, score };
  });
  results.push({ variant: v, temperature: VARIANT_TEMP[v], got });
  const skipped = got.filter((x) => x.reply === "[SKIP]").length;
  const scored = got.filter((x) => x.score);
  const avg = (k) => (scored.length ? (scored.reduce((s, x) => s + x.score[k], 0) / scored.length).toFixed(2) : "-");
  console.log(
    `${v}: 生成 ${got.length}，跳过 ${skipped}，打分 ${scored.length} | 自然 ${avg("natural")} 接得上 ${avg("coherent")} 群味 ${avg("voice")} 不点评 ${avg("antiComment")} 总 ${avg("overall")}`,
  );
}

// 两两对比：强制选更像真人群友的一条（避免单条打分全 5 分）
const pairs = [["A", "B"], ["A", "P"], ["B", "P"]];
async function pairJudge(ctx, one, two) {
  const flip = Math.random() < 0.5;
  const [first, second] = flip ? [two, one] : [one, two];
  const raw = await chat(
    [
      {
        role: "system",
        content:
          "你是群聊质量评委。给两条回复，选更像这个群里一个真人随手打的一句。不要选更礼貌、更完整、更像助手的。只输出 JSON：{\"pick\":\"1\"或\"2\",\"why\":\"一句话\"}",
      },
      { role: "user", content: `上下文：\n${ctx}\n\n回复1：${first}\n回复2：${second}\n\n选哪条更像真人？` },
    ],
    { model: JUDGE, temperature: 0.1, maxTokens: 1200 },
  );
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const pick = String(j.pick ?? "").trim();
    if (pick !== "1" && pick !== "2") return null;
    const chose = pick === "1" ? first : second;
    return { winner: chose === one ? "one" : "two", why: String(j.why ?? "").slice(0, 100) };
  } catch {
    return null;
  }
}

const heads = [];
for (const [x, y] of pairs) {
  const rx = results.find((r) => r.variant === x)?.got ?? [];
  const ry = results.find((r) => r.variant === y)?.got ?? [];
  let wx = 0;
  let wy = 0;
  let tie = 0;
  for (let i = 0; i < Math.min(rx.length, ry.length); i++) {
    const a = rx[i]?.reply;
    const b = ry[i]?.reply;
    if (!a || !b || a === "[SKIP]" || b === "[SKIP]") continue;
    const v = await pairJudge(rx[i].ctx, a, b).catch(() => null);
    if (!v) {
      tie++;
      continue;
    }
    if (v.winner === "one") wx++;
    else wy++;
  }
  heads.push({ pair: `${x} vs ${y}`, x, y, wx, wy, tie });
  console.log(`对比 ${x} vs ${y}: ${x} ${wx} : ${y} ${wy}（无效 ${tie}）`);
}

// 报告
const dir = join(ROOT, "data/eval");
mkdirSync(dir, { recursive: true });
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const lines = [`# 回复 A/B 评测 · ${picked.name}`, `时间：${new Date().toISOString()}`, "", "| 版本 | 温度 | 跳过 | 自然 | 接得上 | 群味 | 不点评 | 总 |", "|---|---|---|---|---|---|---|---|"];
for (const r of results) {
  const scored = r.got.filter((x) => x.score);
  const avg = (k) => (scored.length ? (scored.reduce((s, x) => s + x.score[k], 0) / scored.length).toFixed(2) : "-");
  lines.push(`| ${r.variant} | ${r.temperature} | ${r.got.filter((x) => x.reply === "[SKIP]").length} | ${avg("natural")} | ${avg("coherent")} | ${avg("voice")} | ${avg("antiComment")} | ${avg("overall")} |`);
}
lines.push("", "## 两两对比（强制选更像真人的一条）", "", "| 对比 | 胜-负（无效） |", "|---|---|");
for (const h of heads) lines.push(`| ${h.pair} | ${h.wx} : ${h.wy}（${h.tie}） |`);

for (const r of results) {
  lines.push("", `## ${r.variant}（温度 ${r.temperature}）`);
  for (const x of r.got.slice(0, 6)) {
    lines.push("", `> ${x.reply || "(空)"}`);
    if (x.score) lines.push(`  ${x.score.overall}/5 · ${x.score.why}`);
  }
}
writeFileSync(join(dir, `report-${ts}.md`), lines.join("\n"), "utf8");
writeFileSync(join(dir, `report-${ts}.json`), JSON.stringify({ chat: picked.name, contexts: contexts.length, results }, null, 2), "utf8");
console.log(`报告：${join(dir, `report-${ts}.md`)}`);