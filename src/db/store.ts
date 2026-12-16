/**
 * 引擎自己的 SQLite（`data/mimicd.db`，WAL）。
 *
 * 单一写者：**只有引擎进程**以可写方式打开；工具/脚本一律 `readOnly: true`。
 * 双写期：JSON（world.json / memory/*.json）仍是行为真源，这里只镜像；
 * 读路径目前只切了两处 —— 去重池（recentSeen）和最近消息（recentMessages），
 * 目标是「重启不丢已见 / 不再靠待办批次判断最近」。
 *
 * 表结构见 migrations.ts 与 docs/v6-plan.md 0.2。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { LATEST_VERSION, migrate, readUserVersion, type MigrationResult } from "./migrations.ts";

export { LATEST_VERSION, MIGRATIONS, migrate, readUserVersion } from "./migrations.ts";
export type { Migration, MigrationResult } from "./migrations.ts";

/** 默认库文件（相对进程 cwd；daemon 会 resolve 到 data/ 下） */
export const DEFAULT_DB_FILE = "data/mimicd.db";

export interface DbMessage {
  id: string;
  text: string;
  fromMe: boolean;
  senderWxid?: string;
  senderName?: string;
  at?: number;
  source?: string;
  hash?: string;
  firstSeenAt: number;
  lastSeenAt?: number;
  localId?: number;
  serverId?: string;
}

export interface DbReplyInput {
  id?: string;
  chatId: string;
  msgId?: string;
  text?: string;
  sticker?: string;
  sentAt: number;
  /** sent | partial | failed；引擎只在发送成功后写 */
  result?: string;
}

export interface DbSilenceInput {
  id?: string;
  chatId: string;
  stage: "engine_gate" | "model_skip";
  ruleReason?: string;
  thought?: string;
  triggerMsgIds?: string[];
  windowStart?: number;
  windowEnd?: number;
  createdAt?: number;
  outcome?: string;
  outcomeAt?: number;
}

export interface DbSilence extends DbSilenceInput {
  id: string;
  chatId: string;
  stage: "engine_gate" | "model_skip";
  createdAt: number;
}

export interface DbTopicRecent {
  who: string;
  text: string;
}

export interface DbTopic {
  id: string;
  chatId?: string;
  title: string;
  summary?: string;
  keywords: string[];
  participants: string[];
  msgIds: string[];
  recent: DbTopicRecent[];
  startAt: number;
  endAt: number;
  lastAt: number;
  heat: number;
  selfInvolved: boolean;
  selfStarted?: boolean;
  lastSelfAt?: number;
  followUpAt?: number;
  lastBriefedAt?: number;
  reopenedAt?: number;
  status: "active" | "closed";
  updatedAt?: number;
}

export interface ListSilenceOptions {
  chatId?: string;
  stage?: "engine_gate" | "model_skip";
  since?: number;
  /** 只取还没补 outcome 的（沉默评分用） */
  unscored?: boolean;
  limit?: number;
}

export interface DbMemory {
  id: string;
  chatId: string;
  kind: string;
  subject?: string;
  key?: string;
  value?: string;
  quote?: string;
  sourceMsgId?: string;
  confidence?: number;
  updatedAt: number;
}

export interface DbStats {
  file: string;
  version: number;
  journalMode: string;
  chats: number;
  messages: number;
  replies: number;
  silences: number;
  outcomes: number;
  feedback: number;
  memories: number;
}

export interface OpenDbOptions {
  file: string;
  /** 工具/脚本只读打开（引擎进程独占写） */
  readOnly?: boolean;
  /** 打开后不自动迁移（默认自动；任务要求「建 src/db/、加迁移」） */
  skipMigrate?: boolean;
}

type Row = Record<string, unknown>;

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function optNum(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
}

function rowToMessage(r: Row): DbMessage {
  return {
    id: str(r["id"]),
    text: str(r["text"]),
    fromMe: num(r["from_me"]) === 1,
    ...(typeof r["sender_wxid"] === "string" ? { senderWxid: r["sender_wxid"] } : {}),
    ...(typeof r["sender_name"] === "string" ? { senderName: r["sender_name"] } : {}),
    ...(optNum(r["at"]) !== undefined ? { at: optNum(r["at"]) } : {}),
    ...(typeof r["source"] === "string" ? { source: r["source"] } : {}),
    ...(typeof r["hash"] === "string" ? { hash: r["hash"] } : {}),
    firstSeenAt: num(r["first_seen_at"]),
    ...(optNum(r["last_seen_at"]) !== undefined ? { lastSeenAt: optNum(r["last_seen_at"]) } : {}),
    ...(optNum(r["local_id"]) !== undefined ? { localId: optNum(r["local_id"]) } : {}),
    ...(typeof r["server_id"] === "string" ? { serverId: r["server_id"] } : {}),
  };
}

function rowToSilence(r: Row): DbSilence {
  let trigger: string[] | undefined;
  if (typeof r["trigger_msg_ids"] === "string" && r["trigger_msg_ids"]) {
    try {
      const parsed = JSON.parse(r["trigger_msg_ids"]) as unknown;
      if (Array.isArray(parsed)) trigger = parsed.map((x) => String(x));
    } catch {
      /* 坏 JSON 就当没有 */
    }
  }
  return {
    id: str(r["id"]),
    chatId: str(r["chat_id"]),
    stage: str(r["stage"]) === "model_skip" ? "model_skip" : "engine_gate",
    ...(typeof r["rule_reason"] === "string" ? { ruleReason: r["rule_reason"] } : {}),
    ...(typeof r["thought"] === "string" ? { thought: r["thought"] } : {}),
    ...(trigger ? { triggerMsgIds: trigger } : {}),
    ...(optNum(r["window_start"]) !== undefined ? { windowStart: optNum(r["window_start"]) } : {}),
    ...(optNum(r["window_end"]) !== undefined ? { windowEnd: optNum(r["window_end"]) } : {}),
    ...(typeof r["outcome"] === "string" ? { outcome: r["outcome"] } : {}),
    ...(optNum(r["outcome_at"]) !== undefined ? { outcomeAt: optNum(r["outcome_at"]) } : {}),
    createdAt: num(r["created_at"]),
  };
}

function rowToTopic(r: Row): DbTopic {
  const arr = (v: unknown): unknown[] => {
    if (typeof v !== "string" || !v) return [];
    try {
      const parsed = JSON.parse(v) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return {
    id: str(r["id"]),
    chatId: str(r["chat_id"]),
    title: str(r["title"]),
    ...(typeof r["summary"] === "string" && r["summary"] ? { summary: r["summary"] } : {}),
    keywords: arr(r["keywords"]).map((x) => String(x)),
    participants: arr(r["participants"]).map((x) => String(x)),
    msgIds: arr(r["msg_ids"]).map((x) => String(x)),
    recent: arr(r["recent"])
      .map((x) => x as Record<string, unknown>)
      .map((x) => ({ who: String(x?.["who"] ?? ""), text: String(x?.["text"] ?? "") }))
      .filter((x) => x.text),
    startAt: num(r["start_at"]),
    endAt: num(r["end_at"]),
    lastAt: num(r["last_at"] ?? r["end_at"]),
    heat: num(r["heat"]),
    selfInvolved: num(r["self_involved"]) === 1,
    ...(num(r["self_started"]) === 1 ? { selfStarted: true } : {}),
    ...(optNum(r["last_self_at"]) !== undefined ? { lastSelfAt: optNum(r["last_self_at"]) } : {}),
    ...(optNum(r["follow_up_at"]) !== undefined ? { followUpAt: optNum(r["follow_up_at"]) } : {}),
    ...(optNum(r["last_briefed_at"]) !== undefined ? { lastBriefedAt: optNum(r["last_briefed_at"]) } : {}),
    ...(optNum(r["reopened_at"]) !== undefined ? { reopenedAt: optNum(r["reopened_at"]) } : {}),
    status: str(r["status"]) === "closed" ? "closed" : "active",
    ...(optNum(r["updated_at"]) !== undefined ? { updatedAt: optNum(r["updated_at"]) } : {}),
  };
}

export class MimicdDb {
  readonly #db: DatabaseSync;
  readonly #file: string;
  readonly #readOnly: boolean;
  #stmts = new Map<string, StatementSync>();

  private constructor(db: DatabaseSync, file: string, readOnly: boolean) {
    this.#db = db;
    this.#file = file;
    this.#readOnly = readOnly;
  }

  /**
   * 打开（并按需迁移）库。可写模式会自动建目录、开 WAL；
   * 只读模式要求文件已存在，不会创建也不会迁移。
   */
  static open(opts: OpenDbOptions): MimicdDb {
    const file = opts.file;
    const readOnly = opts.readOnly === true;
    if (!readOnly && file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    const raw = new DatabaseSync(file, {
      ...(readOnly ? { readOnly: true } : {}),
      enableForeignKeyConstraints: true,
    });
    const store = new MimicdDb(raw, file, readOnly);
    try {
      raw.exec("PRAGMA busy_timeout = 5000");
      if (!readOnly) {
        raw.exec("PRAGMA journal_mode = WAL");
        raw.exec("PRAGMA synchronous = NORMAL");
        if (opts.skipMigrate !== true) migrate(raw);
      } else {
        raw.exec("PRAGMA query_only = 1");
      }
      return store;
    } catch (err) {
      try {
        raw.close();
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  get file(): string {
    return this.#file;
  }

  get readOnly(): boolean {
    return this.#readOnly;
  }

  get version(): number {
    return readUserVersion(this.#db);
  }

  get journalMode(): string {
    const row = this.#db.prepare("PRAGMA journal_mode").get() as Row | undefined;
    return str(row?.["journal_mode"]);
  }

  /** 手动迁移（open 默认已迁移；测试/工具用） */
  migrate(): MigrationResult {
    return migrate(this.#db);
  }

  close(): void {
    this.#stmts.clear();
    this.#db.close();
  }

  /** 测试/排障：拿底层句柄（不要交给业务代码） */
  get raw(): DatabaseSync {
    return this.#db;
  }

  #st(sql: string): StatementSync {
    let st = this.#stmts.get(sql);
    if (!st) {
      st = this.#db.prepare(sql);
      this.#stmts.set(sql, st);
    }
    return st;
  }

  #tx<T>(fn: () => T): T {
    if (this.#db.isTransaction) return fn();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.#db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // chats
  // -------------------------------------------------------------------------

  upsertChat(chat: { id: string; name?: string; kind?: string; updatedAt?: number }): void {
    this.#st(
      `INSERT INTO chats(id, name, kind, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         kind = CASE
                  WHEN excluded.kind IS NULL OR excluded.kind = '' OR excluded.kind = 'unknown' THEN chats.kind
                  ELSE excluded.kind
                END,
         updated_at = excluded.updated_at`,
    ).run(
      chat.id,
      chat.name ?? chat.id,
      chat.kind ?? null,
      chat.updatedAt ?? Date.now(),
    );
  }

  // -------------------------------------------------------------------------
  // messages
  // -------------------------------------------------------------------------

  /**
   * 双写入口：`INSERT OR IGNORE`，靠 (id) / (chat_id, server_id) 唯一约束去重。
   * 返回真正新增的条数（重复的不算）。
   */
  insertMessages(chatId: string, messages: DbMessage[]): number {
    if (messages.length === 0) return 0;
    const st = this.#st(
      `INSERT OR IGNORE INTO messages(
         id, chat_id, server_id, local_id, sender_wxid, sender_name, from_me, text,
         at, source, hash, first_seen_at, last_seen_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let inserted = 0;
    this.#tx(() => {
      for (const m of messages) {
        const res = st.run(
          m.id,
          chatId,
          m.serverId ?? null,
          m.localId ?? null,
          m.senderWxid ?? null,
          m.senderName ?? null,
          m.fromMe ? 1 : 0,
          m.text,
          m.at ?? null,
          m.source ?? null,
          m.hash ?? null,
          m.firstSeenAt,
          m.lastSeenAt ?? null,
        );
        inserted += Number(res.changes ?? 0);
      }
    });
    return inserted;
  }

  /** 又看到一次：续去重窗口（`last_seen_at` 只增不减） */
  touchMessage(chatId: string, id: string, at: number): void {
    this.#st(
      `UPDATE messages SET last_seen_at = MAX(COALESCE(last_seen_at, 0), ?)
        WHERE chat_id = ? AND id = ?`,
    ).run(at, chatId, id);
  }

  /**
   * 去重池：窗口内最近 N 条，按发现顺序升序返回。
   *
   * 排序用 first_seen_at（「第几次看到它」），不是消息时间 at —— 去重的多重集抵扣
   * 和模糊匹配是按「读到的先后」比的，PC 库里的 at 与读到的顺序不一定一致。
   * `limit` 与 World 的 history 对齐，保持切 DB 前后窗口大小不变。
   */
  recentSeen(chatId: string, opts: { limit: number; since: number }): DbMessage[] {
    const limit = Math.max(1, Math.floor(opts.limit));
    const rows = this.#st(
      `SELECT * FROM (
         SELECT rowid AS seq, id, text, from_me, sender_wxid, sender_name, at, source,
                hash, first_seen_at, last_seen_at, local_id, server_id
           FROM messages
          WHERE chat_id = ? AND COALESCE(last_seen_at, first_seen_at) >= ?
          ORDER BY first_seen_at DESC, rowid DESC
          LIMIT ?
       ) ORDER BY first_seen_at ASC, seq ASC`,
    ).all(chatId, Math.max(0, Math.floor(opts.since)), limit) as unknown as Row[];
    return rows.map(rowToMessage);
  }

  /**
   * 最近消息：这个会话最后 N 条，按消息时间升序返回（给上下文/「最近一条是谁」用）。
   * 消息时间缺失时退回 first_seen_at。
   */
  recentMessages(chatId: string, limit: number): DbMessage[] {
    const lim = Math.max(1, Math.floor(limit));
    const rows = this.#st(
      `SELECT * FROM (
         SELECT rowid AS seq, id, text, from_me, sender_wxid, sender_name, at, source,
                hash, first_seen_at, last_seen_at, local_id, server_id
           FROM messages
          WHERE chat_id = ?
          ORDER BY COALESCE(at, first_seen_at) DESC, rowid DESC
          LIMIT ?
       ) ORDER BY COALESCE(at, first_seen_at) ASC, seq ASC`,
    ).all(chatId, lim) as unknown as Row[];
    return rows.map(rowToMessage);
  }

  /** 水位：这个会话见过的最大消息时间（毫秒）；没有时间戳的消息不计 */
  maxMessageAt(chatId: string): number {
    const row = this.#st(
      "SELECT COALESCE(MAX(at), 0) AS m FROM messages WHERE chat_id = ? AND at IS NOT NULL",
    ).get(chatId) as Row | undefined;
    return num(row?.["m"]);
  }

  getMessage(chatId: string, id: string): DbMessage | undefined {
    const row = this.#st("SELECT * FROM messages WHERE chat_id = ? AND id = ?").get(chatId, id) as Row | undefined;
    return row ? rowToMessage(row) : undefined;
  }

  countMessages(chatId?: string): number {
    const row = chatId
      ? (this.#st("SELECT COUNT(*) AS c FROM messages WHERE chat_id = ?").get(chatId) as Row | undefined)
      : (this.#st("SELECT COUNT(*) AS c FROM messages").get() as Row | undefined);
    return num(row?.["c"]);
  }

  /** 原文保留期清理（默认 90 天；摘要/事实/人物卡不动）。返回删掉的条数。 */
  purgeOldMessages(retentionDays: number, now = Date.now()): number {
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days <= 0) return 0;
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const res = this.#st(
      "DELETE FROM messages WHERE COALESCE(at, first_seen_at) < ?",
    ).run(cutoff);
    return Number(res.changes ?? 0);
  }

  // -------------------------------------------------------------------------
  // replies
  // -------------------------------------------------------------------------

  insertReply(reply: DbReplyInput): string {
    const id = reply.id ?? randomUUID();
    this.#st(
      `INSERT OR REPLACE INTO replies(id, chat_id, msg_id, text, sticker, sent_at, result)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      reply.chatId,
      reply.msgId ?? null,
      reply.text ?? null,
      reply.sticker ?? null,
      reply.sentAt,
      reply.result ?? "sent",
    );
    return id;
  }

  recentReplies(chatId: string, since: number, until = Number.MAX_SAFE_INTEGER): Array<{
    id: string;
    chatId: string;
    msgId?: string;
    text?: string;
    sticker?: string;
    sentAt: number;
    result?: string;
  }> {
    const rows = this.#st(
      `SELECT id, chat_id, msg_id, text, sticker, sent_at, result
         FROM replies WHERE chat_id = ? AND sent_at >= ? AND sent_at <= ?
        ORDER BY sent_at ASC`,
    ).all(chatId, since, until) as unknown as Row[];
    return rows.map((r) => ({
      id: str(r["id"]),
      chatId: str(r["chat_id"]),
      ...(typeof r["msg_id"] === "string" ? { msgId: r["msg_id"] } : {}),
      ...(typeof r["text"] === "string" ? { text: r["text"] } : {}),
      ...(typeof r["sticker"] === "string" ? { sticker: r["sticker"] } : {}),
      sentAt: num(r["sent_at"]),
      ...(typeof r["result"] === "string" ? { result: r["result"] } : {}),
    }));
  }

  /** 一条回复之后、这个窗口内的消息（自动评分用）。 */
  messagesAfter(chatId: string, after: number, until: number, limit = 30): DbMessage[] {
    const rows = this.#st(
      `SELECT * FROM messages WHERE chat_id = ? AND at > ? AND at <= ? ORDER BY at ASC LIMIT ?`,
    ).all(chatId, after, until, Math.max(1, Math.min(100, Math.floor(limit)))) as unknown as Row[];
    return rows.map(rowToMessage);
  }

  /** 还没算 outcome 的最近回复（默认只看最近 24h）。 */
  unscoredReplies(since: number, limit = 20): Array<{
    id: string;
    chatId: string;
    text?: string;
    sentAt: number;
  }> {
    const rows = this.#st(
      `SELECT r.id, r.chat_id, r.text, r.sent_at
         FROM replies r LEFT JOIN outcomes o ON o.reply_id = r.id
        WHERE o.reply_id IS NULL AND r.sent_at >= ?
        ORDER BY r.sent_at ASC LIMIT ?`,
    ).all(since, Math.max(1, Math.min(100, Math.floor(limit)))) as unknown as Row[];
    return rows.map((r) => ({
      id: str(r["id"]),
      chatId: str(r["chat_id"]),
      ...(typeof r["text"] === "string" ? { text: r["text"] } : {}),
      sentAt: num(r["sent_at"]),
    }));
  }

  insertOutcome(outcome: {
    replyId: string;
    features: unknown;
    score: number;
    computedAt: number;
    detail?: string;
  }): void {
    this.#st(
      `INSERT OR REPLACE INTO outcomes(reply_id, features, score, computed_at, detail)
       VALUES(?, ?, ?, ?, ?)`,
    ).run(
      outcome.replyId,
      JSON.stringify(outcome.features ?? {}),
      outcome.score,
      outcome.computedAt,
      outcome.detail ?? null,
    );
  }

  insertFeedback(feedback: {
    id?: string;
    replyId?: string;
    signal: number;
    label?: string;
    note?: string;
    source?: string;
    weight?: number;
    createdAt?: number;
  }): string {
    const id = feedback.id ?? randomUUID();
    this.#st(
      `INSERT OR REPLACE INTO feedback(id, reply_id, signal, label, note, source, weight, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      feedback.replyId ?? null,
      feedback.signal,
      feedback.label ?? null,
      feedback.note ?? null,
      feedback.source ?? "auto",
      feedback.weight ?? 1,
      feedback.createdAt ?? Date.now(),
    );
    return id;
  }

  countFeedback(): number {
    const row = this.#st("SELECT COUNT(*) AS c FROM feedback").get() as Row | undefined;
    return num(row?.["c"]);
  }

  countOutcomes(): number {
    const row = this.#st("SELECT COUNT(*) AS c FROM outcomes").get() as Row | undefined;
    return num(row?.["c"]);
  }

  countReplies(chatId?: string): number {
    const row = chatId
      ? (this.#st("SELECT COUNT(*) AS c FROM replies WHERE chat_id = ?").get(chatId) as Row | undefined)
      : (this.#st("SELECT COUNT(*) AS c FROM replies").get() as Row | undefined);
    return num(row?.["c"]);
  }

  // -------------------------------------------------------------------------
  // silences
  // -------------------------------------------------------------------------

  /** 写一条沉默记录。id 可由调用方给（引擎用 5 分钟桶做幂等），不给就随机。 */
  insertSilence(silence: DbSilenceInput): string {
    const id = silence.id ?? randomUUID();
    this.#st(
      `INSERT OR IGNORE INTO silences(
         id, chat_id, stage, rule_reason, thought, trigger_msg_ids,
         window_start, window_end, outcome, outcome_at, created_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      silence.chatId,
      silence.stage,
      silence.ruleReason ?? null,
      silence.thought ?? null,
      silence.triggerMsgIds && silence.triggerMsgIds.length > 0 ? JSON.stringify(silence.triggerMsgIds) : null,
      silence.windowStart ?? null,
      silence.windowEnd ?? null,
      silence.outcome ?? null,
      silence.outcomeAt ?? null,
      silence.createdAt ?? Date.now(),
    );
    return id;
  }

  listSilences(opts: ListSilenceOptions = {}): DbSilence[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.chatId) {
      where.push("chat_id = ?");
      params.push(opts.chatId);
    }
    if (opts.stage) {
      where.push("stage = ?");
      params.push(opts.stage);
    }
    if (typeof opts.since === "number") {
      where.push("created_at >= ?");
      params.push(opts.since);
    }
    if (opts.unscored) where.push("outcome IS NULL");
    const sql = `SELECT * FROM silences${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 100))));
    const rows = this.#db.prepare(sql).all(...params) as unknown as Row[];
    return rows.map(rowToSilence);
  }

  countSilences(opts: { chatId?: string; stage?: "engine_gate" | "model_skip"; since?: number } = {}): number {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.chatId) {
      where.push("chat_id = ?");
      params.push(opts.chatId);
    }
    if (opts.stage) {
      where.push("stage = ?");
      params.push(opts.stage);
    }
    if (typeof opts.since === "number") {
      where.push("created_at >= ?");
      params.push(opts.since);
    }
    const row = this.#db
      .prepare(`SELECT COUNT(*) AS c FROM silences${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
      .get(...params) as Row | undefined;
    return num(row?.["c"]);
  }

  /**
   * 一次性纠正：engine_gate 不是「模型选择沉默」，历史里被标成 right/wrong_missed 的
   * 全部改成 unknown，避免报表被闸门噪音污染。幂等。
   */
  reclassifyGateSilences(at = Date.now()): number {
    const res = this.#st(
      "UPDATE silences SET outcome = 'unknown', outcome_at = ? WHERE stage = 'engine_gate' AND (outcome IS NULL OR outcome <> 'unknown')",
    ).run(at);
    return Number(res.changes ?? 0);
  }

  /** Phase 0.4：T+5/10 分钟补 outcome（right / wrong_missed / unknown） */
  setSilenceOutcome(id: string, outcome: string, at = Date.now()): boolean {
    const res = this.#st("UPDATE silences SET outcome = ?, outcome_at = ? WHERE id = ?").run(outcome, at, id);
    return Number(res.changes ?? 0) > 0;
  }

  // -------------------------------------------------------------------------
  // memories（v6 Phase 0.2：JSON 记忆的 DB 镜像）
  // -------------------------------------------------------------------------

  upsertMemory(memory: Omit<DbMemory, "id" | "updatedAt"> & { id?: string; updatedAt?: number }): string {
    const id =
      memory.id ??
      createHash("sha1")
        .update([memory.chatId, memory.kind, memory.subject ?? "", memory.key ?? ""].join("|"))
        .digest("hex")
        .slice(0, 24);
    this.#st(
      `INSERT OR REPLACE INTO memories(
         id, chat_id, kind, subject, key, value, quote, source_msg_id, confidence, updated_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      memory.chatId,
      memory.kind,
      memory.subject ?? null,
      memory.key ?? null,
      memory.value ?? null,
      memory.quote ?? null,
      memory.sourceMsgId ?? null,
      memory.confidence ?? null,
      memory.updatedAt ?? Date.now(),
    );
    return id;
  }

  listMemories(chatId: string, opts: { kind?: string; limit?: number } = {}): DbMemory[] {
    const where = ["chat_id = ?"];
    const params: Array<string | number> = [chatId];
    if (opts.kind) {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    params.push(Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50))));
    const rows = this.#db
      .prepare(`SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params) as unknown as Row[];
    return rows.map((r) => ({
      id: str(r["id"]),
      chatId: str(r["chat_id"]),
      kind: str(r["kind"]),
      ...(typeof r["subject"] === "string" ? { subject: r["subject"] } : {}),
      ...(typeof r["key"] === "string" ? { key: r["key"] } : {}),
      ...(typeof r["value"] === "string" ? { value: r["value"] } : {}),
      ...(typeof r["quote"] === "string" ? { quote: r["quote"] } : {}),
      ...(typeof r["source_msg_id"] === "string" ? { sourceMsgId: r["source_msg_id"] } : {}),
      ...(r["confidence"] !== null && r["confidence"] !== undefined ? { confidence: num(r["confidence"]) } : {}),
      updatedAt: num(r["updated_at"]),
    }));
  }

  countMemories(chatId?: string): number {
    const row = chatId
      ? (this.#st("SELECT COUNT(*) AS c FROM memories WHERE chat_id = ?").get(chatId) as Row | undefined)
      : (this.#st("SELECT COUNT(*) AS c FROM memories").get() as Row | undefined);
    return num(row?.["c"]);
  }

  // -------------------------------------------------------------------------
  // topics（v6.1 多话题跟踪）
  // -------------------------------------------------------------------------

  /** 整份替换一个会话的话题卡（引擎只保留最近的一小撮，不需要增量 UPDATE）。 */
  replaceTopics(chatId: string, topics: DbTopic[]): void {
    const del = this.#st("DELETE FROM topics WHERE chat_id = ?");
    const ins = this.#st(
      `INSERT OR REPLACE INTO topics(
         id, chat_id, title, summary, keywords, participants, msg_ids, recent,
         start_at, end_at, last_at, heat, self_involved, self_started, last_self_at,
         follow_up_at, last_briefed_at, reopened_at, status, updated_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#tx(() => {
      del.run(chatId);
      for (const t of topics) {
        ins.run(
          t.id,
          chatId,
          t.title ?? "",
          t.summary ?? null,
          JSON.stringify(t.keywords ?? []),
          JSON.stringify(t.participants ?? []),
          JSON.stringify(t.msgIds ?? []),
          JSON.stringify(t.recent ?? []),
          t.startAt,
          t.endAt,
          t.lastAt,
          t.heat ?? 0,
          t.selfInvolved ? 1 : 0,
          t.selfStarted ? 1 : 0,
          t.lastSelfAt ?? null,
          t.followUpAt ?? null,
          t.lastBriefedAt ?? null,
          t.reopenedAt ?? null,
          t.status,
          t.updatedAt ?? t.lastAt,
        );
      }
    });
  }

  listTopics(chatId: string, opts: { status?: string; limit?: number } = {}): DbTopic[] {
    const sql = `SELECT * FROM topics WHERE chat_id = ?${opts.status ? " AND status = ?" : ""} ORDER BY last_at DESC LIMIT ?`;
    const params: Array<string | number> = [chatId];
    if (opts.status) params.push(opts.status);
    params.push(Math.max(1, Math.min(50, Math.floor(opts.limit ?? 8))));
    const rows = this.#db.prepare(sql).all(...params) as unknown as Row[];
    return rows.map(rowToTopic);
  }

  /** 按关键词找这个会话以前的消息（旧话题被重新提起时用）。 */
  searchMessages(chatId: string, keywords: string[], opts: { limit?: number; before?: number } = {}): DbMessage[] {
    const words = (keywords ?? []).map((k) => String(k ?? "").trim()).filter((k) => k.length >= 2).slice(0, 4);
    if (words.length === 0) return [];
    const where = words.map(() => "text LIKE ?").join(" OR ");
    const params: Array<string | number> = [chatId, ...words.map((w) => `%${w}%`)];
    let sql = `SELECT * FROM messages WHERE chat_id = ? AND (${where})`;
    if (opts.before) {
      sql += " AND at < ?";
      params.push(opts.before);
    }
    sql += " ORDER BY at DESC LIMIT ?";
    params.push(Math.max(1, Math.min(20, Math.floor(opts.limit ?? 5))));
    const rows = this.#db.prepare(sql).all(...params) as unknown as Row[];
    return rows.map(rowToMessage);
  }

  countTopics(chatId?: string): number {
    const row = chatId
      ? (this.#st("SELECT COUNT(*) AS c FROM topics WHERE chat_id = ?").get(chatId) as Row | undefined)
      : (this.#st("SELECT COUNT(*) AS c FROM topics").get() as Row | undefined);
    return num(row?.["c"]);
  }

  // -------------------------------------------------------------------------
  // 维护 / 观测
  // -------------------------------------------------------------------------

  /**
   * `VACUUM INTO` 一份冷备份（WAL 下直接拷 .db 不安全）。
   * 默认放 `<库目录>/backup/`，文件名按天；同一天已有就加时分秒，不覆盖。
   */
  backup(dir?: string, date = new Date()): string {
    if (this.#file === ":memory:") throw new Error("内存库不能备份");
    const targetDir = dir ?? join(dirname(this.#file), "backup");
    mkdirSync(targetDir, { recursive: true });
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
    let target = join(targetDir, `mimicd-${day}.db`);
    if (existsSync(target)) {
      target = join(targetDir, `mimicd-${day}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.db`);
    }
    // VACUUM INTO 的目标不支持绑定参数，只能转义成 SQL 字符串字面量
    this.#db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    return target;
  }

  stats(): DbStats {
    return {
      file: this.#file,
      version: this.version,
      journalMode: this.journalMode,
      chats: num((this.#st("SELECT COUNT(*) AS c FROM chats").get() as Row | undefined)?.["c"]),
      messages: this.countMessages(),
      replies: this.countReplies(),
      silences: this.countSilences(),
      outcomes: this.countOutcomes(),
      feedback: this.countFeedback(),
      memories: this.countMemories(),
    };
  }
}

/** 引擎侧打开：可写 + 自动迁移。失败时调用方负责降级回 JSON。 */
export function openDb(opts: OpenDbOptions): MimicdDb {
  return MimicdDb.open(opts);
}

/** 工具/脚本侧打开：只读，确保不会和引擎抢写。 */
export function openDbReadOnly(file: string): MimicdDb {
  return MimicdDb.open({ file, readOnly: true });
}