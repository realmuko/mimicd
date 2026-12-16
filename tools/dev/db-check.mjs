#!/usr/bin/env node
/**
 * v6 Phase 0：数据层对账（只读，绝不写库）。
 *
 *   node tools/dev/db-check.mjs                 # 汇总 + 每个会话的 JSON/DB 对账
 *   node tools/dev/db-check.mjs --data data    # 指定数据目录
 *   node tools/dev/db-check.mjs --chat 测试群甲   # 只看一个会话
 *   node tools/dev/db-check.mjs --limit 100    # 抽样条数（默认 50）
 *   node tools/dev/db-check.mjs --json         # 只输出 JSON（给脚本用）
 *
 * 对账口径：
 *  1. world.json 里每个会话的最近 seen（最多 40 条）—— 每条的 id 必须能在 messages 里找到；
 *  2. 每个会话 DB 的最新一条 vs world.json 的 lastText/lastSeenAt（仅提示，不作为失败）；
 *  3. silences 最近 24h 按 stage 计数、replies 最近 24h 计数。
 *
 * 退出码：0 = 没有「消息丢了」级别的问题；1 = 抽样里发现 JSON 有、DB 没有的消息。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { openDbReadOnly } from "../../src/db/index.ts";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const dataDir = resolve(arg("data", "data"));
const dbFile = resolve(arg("db", arg("file", join(dataDir, "mimicd.db"))));
const onlyChat = arg("chat", "");
const limit = Math.max(1, Math.min(2000, Number(arg("limit", "50")) || 50));
const jsonOnly = flag("json");

function readWorld() {
  const file = join(dataDir, "world.json");
  if (!existsSync(file)) return { ok: false, reason: `没有 ${file}` };
  try {
    return { ok: true, snap: JSON.parse(readFileSync(file, "utf8")) };
  } catch (err) {
    return { ok: false, reason: `world.json 解析失败：${err.message}` };
  }
}

function main() {
  if (!existsSync(dbFile)) {
    console.error(`[db-check] 库不存在：${dbFile}（引擎还没用 --db / config.db.enabled 启动过）`);
    process.exit(2);
  }
  const db = openDbReadOnly(dbFile);
  try {
    const stats = db.stats();
    const now = Date.now();
    const since24 = now - 24 * 60 * 60 * 1000;

    const world = readWorld();
    const chats = world.ok ? Object.values(world.snap.chats ?? {}) : [];
    const names = [...new Set([...(onlyChat ? [onlyChat] : []), ...chats.map((c) => c.name)].filter(Boolean))];

    const perChat = [];
    let missing = 0;
    for (const name of names) {
      const state = chats.find((c) => c.name === name);
      const seen = Array.isArray(state?.seen) ? state.seen : [];
      const sample = seen.slice(-limit);
      const notInDb = sample.filter((m) => !db.getMessage(name, m.id));
      missing += notInDb.length;
      const latest = db.recentMessages(name, 1)[0] ?? null;
      const latestState = seen[seen.length - 1] ?? null;
      perChat.push({
        chat: name,
        dbMessages: db.countMessages(name),
        jsonSeen: seen.length,
        sampled: sample.length,
        missingInDb: notInDb.length,
        missingTexts: notInDb.slice(0, 10).map((m) => m.text),
        dbLatest: latest ? { id: latest.id, text: latest.text, at: latest.at ?? latest.firstSeenAt } : null,
        jsonLatest: latestState ? { id: latestState.id, text: latestState.text, at: latestState.lastSeenAt ?? latestState.firstSeenAt } : null,
        dbReplies24h: db.recentReplies(name, since24).length,
        dbSilences24h: db.countSilences({ chatId: name, since: since24 }),
      });
    }

    const silences24h = db.listSilences({ since: since24, limit: 1000 });
    const byStage = silences24h.reduce((acc, s) => ((acc[s.stage] = (acc[s.stage] ?? 0) + 1), acc), {});

    const out = {
      ok: missing === 0,
      db: stats,
      worldFile: world.ok ? join(dataDir, "world.json") : world.reason,
      missingInDb: missing,
      silences24h: { total: silences24h.length, ...byStage },
      perChat,
    };

    if (jsonOnly) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`库：${stats.file}`);
      console.log(
        `版本 ${stats.version} · journal=${stats.journalMode} · messages=${stats.messages} · replies=${stats.replies} · silences=${stats.silences} · chats=${stats.chats}`,
      );
      console.log(
        `最近 24h：replies=${perChat.reduce((n, c) => n + c.dbReplies24h, 0)} · silences=${silences24h.length}（engine_gate=${byStage.engine_gate ?? 0} / model_skip=${byStage.model_skip ?? 0}）`,
      );
      for (const c of perChat) {
        const mark = c.missingInDb === 0 ? "✔" : `✖ 缺 ${c.missingInDb}`;
        console.log(
          `${mark} ${c.chat} · DB ${c.dbMessages} 条 / JSON seen ${c.jsonSeen} 条 · 回复24h ${c.dbReplies24h} · 沉默24h ${c.dbSilences24h}`,
        );
        if (c.missingInDb > 0) console.log(`    JSON 有、DB 没有：${c.missingTexts.map((t) => JSON.stringify(t)).join("、")}`);
        if (c.dbLatest && c.jsonLatest && c.dbLatest.id !== c.jsonLatest.id) {
          console.log(`    最新一条不一致：DB=${JSON.stringify(c.dbLatest.text).slice(0, 40)} JSON=${JSON.stringify(c.jsonLatest.text).slice(0, 40)}`);
        }
      }
      console.log(missing === 0 ? "对账通过：JSON 最近消息都能在 DB 里找到。" : `对账失败：抽样缺 ${missing} 条。`);
    }
    process.exitCode = missing === 0 ? 0 : 1;
  } finally {
    db.close();
  }
}

main();