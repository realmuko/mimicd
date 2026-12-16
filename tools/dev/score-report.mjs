#!/usr/bin/env node
/**
 * 只读报表：回复评分 / 沉默评分。
 *
 *   node tools/dev/score-report.mjs --days 7 --limit 8
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const days = Math.max(1, Math.min(90, Number(arg("days", "7")) || 7));
const limit = Math.max(1, Math.min(50, Number(arg("limit", "8")) || 8));
const file = arg("db", "data/mimicd.db");
if (!existsSync(file)) {
  console.error(`找不到数据库：${file}`);
  process.exit(1);
}

const db = new DatabaseSync(file, { readOnly: true });
const since = Date.now() - days * 24 * 60 * 60 * 1000;
const fmt = (t) => new Date(Number(t)).toLocaleString("zh-CN", { hour12: false });

const outcomes = db
  .prepare(
    `SELECT o.reply_id, o.score, o.features, o.detail, o.computed_at, r.text, r.chat_id, r.sent_at
       FROM outcomes o LEFT JOIN replies r ON r.id = o.reply_id
      WHERE o.computed_at >= ?
      ORDER BY o.computed_at DESC`,
  )
  .all(since);
const feedback = db.prepare("SELECT label, COUNT(*) AS c FROM feedback WHERE created_at >= ? GROUP BY label").all(since);
const silence = db
  .prepare(
    `SELECT COALESCE(outcome, 'pending') AS outcome, COUNT(*) AS c
       FROM silences WHERE created_at >= ? AND stage = 'model_skip' GROUP BY outcome ORDER BY c DESC`,
  )
  .all(since);
const gateSilence = db
  .prepare(
    `SELECT COALESCE(outcome, 'pending') AS outcome, COUNT(*) AS c
       FROM silences WHERE created_at >= ? AND stage = 'engine_gate' GROUP BY outcome ORDER BY c DESC`,
  )
  .all(since);

const avg = outcomes.length ? outcomes.reduce((s, r) => s + Number(r.score ?? 0), 0) / outcomes.length : 0;
const dist = new Map();
for (const r of outcomes) {
  const k = Number(r.score ?? 0).toFixed(1);
  dist.set(k, (dist.get(k) ?? 0) + 1);
}

console.log(`=== 回复/沉默评分（最近 ${days} 天）===`);
console.log(`回复评分：${outcomes.length} 条 · 平均 ${avg.toFixed(2)} 分`);
console.log(
  `分布：${[...dist.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, v]) => `${k}分 ${v}`)
    .join(" · ")}`,
);
console.log(`标签：${feedback.map((r) => `${r.label} ${r.c}`).join(" · ") || "无"}`);
console.log(`沉默评分（model_skip）：${silence.map((r) => `${r.outcome} ${r.c}`).join(" · ") || "无"}`);
console.log(`gate 沉默（不参与判断，标 unknown）：${gateSilence.map((r) => `${r.outcome} ${r.c}`).join(" · ") || "无"}`);

console.log(`\n--- 最近没人接的回复（最多 ${limit} 条）---`);
for (const r of outcomes.filter((x) => Number(x.score ?? 0) <= 0).slice(0, limit)) {
  console.log(`${fmt(r.sent_at)} ${r.chat_id} | ${JSON.stringify(String(r.text ?? "").slice(0, 80))} | ${r.detail ?? ""}`);
}

console.log(`\n--- 最近有回应的回复（最多 ${limit} 条）---`);
for (const r of outcomes.filter((x) => Number(x.score ?? 0) >= 1).slice(0, limit)) {
  console.log(`${fmt(r.sent_at)} ${r.chat_id} | ${JSON.stringify(String(r.text ?? "").slice(0, 80))} | ${r.detail ?? ""}`);
}

db.close();