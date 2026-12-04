/**
 * 「AI 味体检」：拿事件日志里的真实发言，算出一组可以对比的数。
 *
 * 为什么要有它：改人设/换提示词最容易自嗨——看着"好多了"，其实长度方差、逗号率一个没动。
 * 这里把调研里那几条硬指标固化成脚本，改之前跑一遍、改之后跑一遍，数字说话。
 *
 * 用法：
 *   node tools/ai-taste-report.mjs                     # 今天
 *   node tools/ai-taste-report.mjs 2026-11-23          # 指定日期
 *   node tools/ai-taste-report.mjs 2026-11-21 2026-11-23   # 日期区间
 *
 * 只看 `data/events/<日期>/*.jsonl`，不碰手机、不联网。
 */

import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVENTS = path.join(ROOT, "data", "events");

/** OCR 把汉字拆成部首的残片：这些不该进统计。 */
const RADICAL = /[丨冫亻丶丿氵灬囗卩阝刂廾忄扌钅饣纟牜丬丩乁爰甴凵〗亠爻屮彳攵殳疒癶皿罒礻禾籴耒聿肀臾舛艮色虍虫衤覀讠贝走足身釆隹雨靑韦韭页风飞食首马骨髟鬥鬯鬲鬼鱼鸟鹿麦麻黄黹黾鼎鼓鼠鼻]/;
const PLACEHOLDER = /^\[(链接|表情|图片|视频)\]/;

function cleanGroupText(t) {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  if (!s || PLACEHOLDER.test(s) || RADICAL.test(s)) return null;
  if (/^[0-9\s:：.，、!！?？%％+\-=~/\\|]+$/.test(s)) return null;
  return s;
}

function readRange(days) {
  const out = { bot: [], group: [], runs: 0, days: [] };
  for (const day of days) {
    const dir = path.join(EVENTS, day);
    if (!existsSync(dir)) continue;
    out.days.push(day);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
      out.runs++;
      for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.kind === "send.succeeded") {
          const t = String(e.data?.text ?? "").replace(/\s+/g, " ").trim();
          if (t) out.bot.push({ text: t, at: e.t, withSticker: Boolean(e.data?.stickerMood) });
        } else if (e.kind === "message.seen" && e.data?.from === "other") {
          const t = cleanGroupText(e.data?.text);
          if (t) out.group.push({ text: t, at: e.t });
        }
      }
    }
  }
  // 同一屏会被重复读回来，按文本去重（顺序无关紧要）
  const seen = new Set();
  out.group = out.group.filter((x) => (seen.has(x.text) ? false : (seen.add(x.text), true)));
  return out;
}

const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);
const sd = (a) => {
  if (!a.length) return 0;
  const m = a.reduce((x, y) => x + y, 0) / a.length;
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length);
};
const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : "-");

function stats(rows) {
  const n = rows.length;
  const len = rows.map((r) => r.text.length);
  return {
    n,
    中位长度: median(len),
    均值: n ? (len.reduce((a, b) => a + b, 0) / n).toFixed(1) : "-",
    长度标准差: sd(len).toFixed(1),
    "≤5字": pct(rows.filter((r) => r.text.length <= 5).length, n),
    问句: pct(rows.filter((r) => /[?？]/.test(r.text)).length, n),
    带逗号: pct(rows.filter((r) => /[，,]/.test(r.text)).length, n),
    "「这X」": pct(rows.filter((r) => /这(话|词|名|剧本|操作|自由度|进度|东西|版本|剧情|事儿)/.test(r.text)).length, n),
    "AI套话": pct(rows.filter((r) => /确实|属实是|不得不说|说白了|首先|其次|总之|总结/.test(r.text)).length, n),
  };
}

const args = process.argv.slice(2);
const today = new Date().toISOString().slice(0, 10);
let days;
if (args.length === 0) days = [today];
else if (args.length === 1) days = [args[0]];
else {
  days = [];
  const d = new Date(args[0]);
  const end = new Date(args[1]);
  while (d <= end) {
    days.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() + 1);
  }
}

const data = readRange(days);
const bot = stats(data.bot);
const group = stats(data.group);

const stickerRate = data.bot.length
  ? pct(data.bot.filter((r) => r.withSticker).length, data.bot.length)
  : "-";

console.log(`\n范围：${data.days.join(" ~ ") || "(没有数据)"} · ${data.runs} 个 run · 不重复发言\n`);

const keys = ["n", "中位长度", "均值", "长度标准差", "≤5字", "问句", "带逗号", "「这X」", "AI套话"];
const pad = (s, w) => String(s).padEnd(w);
const w1 = 12;
const w2 = 14;
console.log(pad("指标", w1) + pad("群友真人", w2) + pad("鱼", w2) + "差距");
console.log("-".repeat(w1 + w2 * 2 + 10));
for (const k of keys) {
  console.log(pad(k, w1) + pad(group[k] ?? "-", w2) + pad(bot[k] ?? "-", w2));
}
console.log("-".repeat(w1 + w2 * 2 + 10));
console.log(pad("文字+表情同发", w1) + pad("-", w2) + pad(stickerRate, w2));

console.log(`
参考（2026-11-23 采集的测试群甲基线）：中位 8 字、标准差 7.9、≤5 字 31.6%、带逗号 12.6%、问句 5.2%
改造前（146 条）：中位 15 字、标准差 3.2、≤5 字 0%、带逗号 71%、问句 0%
`);