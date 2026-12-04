/**
 * OCR 断句体检：一个气泡被 OCR 拆成两条消息的比例。
 *
 * 为什么单独一个脚本（2026-11-23）：用户感觉「OCR 识别率低」，实测字其实认得还行，
 * 真正丢信息的是**断句**——同一气泡的第二行被当成另一条消息，模型看到的是半句话。
 * 修完 mergeBubbles 之后要靠真实样本看还剩多少，不能拍脑袋说好了。
 *
 * 判据（都只看 message.seen 里的正文，不改任何东西）：
 *  1. **开头像接续**：以「了/的/住/着/是/在/就/都/也/又/还/再/把/被/给/让/对/和/或/而/但/然后」开头
 *     ——正常一句话很少这样起头。
 *  2. **结尾没落地**：以「，/、/：/（/「/“」结尾，明显还有下半句。
 *  3. **超短碎片**：≤2 个字符，且不在常见短反应白名单里（嗯/哦/好/对/行/哈…）。
 *
 * 用法：
 *   node tools/ocr-merge-report.mjs                    # 今天
 *   node tools/ocr-merge-report.mjs 2026-11-23         # 指定日期
 *   node tools/ocr-merge-report.mjs 2026-11-23 14:33   # 只看 14:33 之后（对比修复前后）
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVENTS = path.join(ROOT, "data", "events");

/**
 * 判「被拆开」要成对看，不能只看单条——
 * 单看「还真是」「但是成本是…」都是正常句子（第一版就是这么误报的）。
 * 只在**同一发送者、相邻两条、前一条没有句末标点、后一条以接续字开头**时才算。
 */
const CONTINUATION_HEAD = /^[了的住着是就都也又还再把被给让对和或者从而并且如若]|^[个们呢吧啊吧的吗地得]/;
/** 这条已经正常收尾了，后面那条就不是它的下半句。 */
const ENDED = /[。！？!?…~～,，、；;：:）)」』”"]$/;
/** 常见短反应，不算碎片。 */
const OK_SHORT = new Set([
  "嗯", "哦", "噢", "啊", "好", "对", "行", "哈", "哈哈", "草", "6", "？", "?", "是", "不",
  "收到", "笑死", "确实", "好的", "可以", "谢谢", "晚安", "早", "在", "来了",
]);

const day = process.argv[2] ?? new Date().toISOString().slice(0, 10);
/** 可选：只看这个时刻之后的消息（用来对比「修之前 / 修之后」），格式 HH:MM 或 ISO */
const afterArg = process.argv[3] ?? "";
const afterMs = afterArg
  ? (afterArg.includes("T") ? Date.parse(afterArg) : Date.parse(`${day}T${afterArg}+08:00`))
  : 0;
const dir = path.join(EVENTS, day);
if (!existsSync(dir)) {
  console.log(`没有 ${day} 的事件（${dir}）`);
  process.exit(0);
}

const seen = new Set();
const msgs = [];
for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
  for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.kind !== "message.seen") continue;
    const d = e.data ?? {};
    if (d.from !== "other") continue;
    const text = String(d.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (afterMs && (e.t ?? 0) < afterMs) continue;
    if (/^\[(链接|表情|图片|视频)\]/.test(text)) continue;
    const key = `${d.chat}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    msgs.push({ at: e.t, chat: d.chat, sender: d.sender ? String(d.sender) : "", text });
  }
}

// 按会话内的顺序成对检查（去重时保留了首次出现的顺序，足够近似）
const byChat = new Map();
for (const m of msgs) {
  if (!byChat.has(m.chat)) byChat.set(m.chat, []);
  byChat.get(m.chat).push(m);
}
const splitPairs = [];
for (const [chat, list] of byChat) {
  for (let i = 0; i + 1 < list.length; i++) {
    const a = list[i];
    const b = list[i + 1];
    if (ENDED.test(a.text)) continue;          // 前一条收尾了，b 就是新的一句
    // 同一个人才可能被切开；两个人都留了名字且不同，直接跳过
    if (a.sender && b.sender && a.sender !== b.sender) continue;
    if (Math.abs((b.at ?? 0) - (a.at ?? 0)) > 90000) continue;  // 隔了太久就不是一个气泡
    if (a.text.length < 4) continue;           // 太短的前一条判不准
    if (!CONTINUATION_HEAD.test(b.text)) continue;
    splitPairs.push({ chat, a: a.text, b: b.text });
  }
}
const short = msgs.filter((m) => m.text.length <= 2 && !OK_SHORT.has(m.text));
const head = splitPairs;
const tail = [];
const bad = new Set(splitPairs.map((p) => p.a));

const pct = (n) => (msgs.length ? `${((n / msgs.length) * 100).toFixed(1)}%` : "-");
console.log(`\n日期 ${day}${afterArg ? `（只看 ${afterArg} 之后）` : ""} · 去重后群友消息 ${msgs.length} 条\n`);
console.log(`  疑似被拆开   ${String(splitPairs.length).padStart(4)} 处  ${pct(splitPairs.length)}（占消息条数）`);
console.log(`  超短碎片     ${String(short.length).padStart(4)} 条  ${pct(short.length)}`);

if (splitPairs.length) {
  console.log("\n疑似被拆开的例子（最多 8 处）：");
  for (const p of splitPairs.slice(0, 8)) {
    console.log(`   ${JSON.stringify(p.a).slice(0, 40)}\n + ${JSON.stringify(p.b).slice(0, 40)}`);
  }
}
if (short.length) {
  console.log("\n超短碎片（最多 8 条）：");
  for (const m of short.slice(0, 8)) console.log(`   ${JSON.stringify(m.text)}`);
}