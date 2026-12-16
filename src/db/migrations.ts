/**
 * 迁移：按 `PRAGMA user_version` 线性升级，一个版本一段 SQL，整段在事务里跑。
 *
 * 约定：
 *  - **只追加，不改老版本**：已经上过线的迁移代表别的机器上的真实状态，改它等于让两台机器产生不同的库；
 *  - 每个版本必须能独立在空库上跑通（测试里从 0 一路迁到最新）；
 *  - 字段名以 docs/v6-plan.md 0.2 的初版表结构为准；这里只多两列：
 *      messages.sender_name   群友昵称（sender_wxid 是预留，PC 库里目前拿不到 wxid）
 *      messages.last_seen_at  去重窗口续期用（旧 JSON 的 SeenMessage.lastSeenAt 语义）
 *    以及 FTS5 镜像表（trigram，中文可搜）。
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** 0.2 初版表结构 + 1 个索引集合。今后所有 DDL 都往后面追加版本。 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial",
    sql: `
-- 会话 ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chats(
  id TEXT PRIMARY KEY,                 -- 世界模型里的会话名（归一后的规范名）
  name TEXT,
  kind TEXT,                           -- group | dm | unknown
  updated_at INTEGER
);

-- 消息（原文镜像；JSON 仍是行为真源，这里只做镜像 + 去重/最近消息的读路径）--------
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY,                 -- 世界模型算出的稳定 id
  chat_id TEXT NOT NULL,
  server_id TEXT,                     -- PC 库里的定位键 pc:<local_id>；OCR 为 NULL
  local_id INTEGER,                    -- PC 消息表 local_id
  sender_wxid TEXT,
  sender_name TEXT,                    -- 群聊昵称（sender_wxid 暂时拿不到）
  from_me INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '',
  at INTEGER,                          -- 消息本身的时间（毫秒）；OCR 没有
  source TEXT,                         -- ocr | copy | pc
  hash TEXT,                           -- 规范化文本哈希（模糊/对账用）
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER,                -- 最近一次在屏幕上看到（去重窗口续期）
  UNIQUE(chat_id, server_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_at ON messages(chat_id, at);
CREATE INDEX IF NOT EXISTS idx_messages_chat_first_seen ON messages(chat_id, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_messages_chat_last_seen ON messages(chat_id, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_messages_chat_hash ON messages(chat_id, hash);

-- 人物卡 --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS people(
  wxid TEXT PRIMARY KEY,
  display_name TEXT,
  aliases TEXT,
  note TEXT
);

-- 话题线 --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS topics(
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  start_at INTEGER,
  end_at INTEGER,
  summary TEXT,
  keywords TEXT,
  status TEXT
);

-- 长期记忆（事实只失效不删除）------------------------------------------------
CREATE TABLE IF NOT EXISTS memories(
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  kind TEXT,
  subject TEXT,
  "key" TEXT,
  value TEXT,
  quote TEXT,
  source_msg_id TEXT,
  confidence REAL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_chat ON memories(chat_id, updated_at);

-- 决定留痕 ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS decisions(
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  batch_msgs TEXT,
  stage TEXT,
  score REAL,
  action TEXT,
  reason TEXT,
  created_at INTEGER
);

-- 发出的回复 --------------------------------------------------------------
CREATE TABLE IF NOT EXISTS replies(
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  msg_id TEXT,
  text TEXT,
  sticker TEXT,
  sent_at INTEGER NOT NULL,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_replies_chat_sent ON replies(chat_id, sent_at);

-- 沉默日志（stage: engine_gate | model_skip）--------------------------------
CREATE TABLE IF NOT EXISTS silences(
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  rule_reason TEXT,
  thought TEXT,
  trigger_msg_ids TEXT,
  window_start INTEGER,
  window_end INTEGER,
  outcome TEXT,                        -- Phase 0.4 由引擎 T+5/10 分钟补
  outcome_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_silences_chat_created ON silences(chat_id, created_at);
CREATE INDEX IF NOT EXISTS idx_silences_stage_created ON silences(stage, created_at);

-- 回复后的自动打分（Phase 0.5）----------------------------------------------
CREATE TABLE IF NOT EXISTS outcomes(
  reply_id TEXT PRIMARY KEY,
  features TEXT,
  score REAL,
  computed_at INTEGER,
  detail TEXT
);

-- 人工/外部反馈（Phase 0.5）------------------------------------------------
CREATE TABLE IF NOT EXISTS feedback(
  id TEXT PRIMARY KEY,
  reply_id TEXT,
  signal INTEGER,
  label TEXT,
  note TEXT,
  source TEXT,
  weight REAL,
  created_at INTEGER
);

-- 联网搜索缓存 ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS search_cache(
  query TEXT PRIMARY KEY,
  results_json TEXT,
  engine TEXT,
  at INTEGER
);

-- 全文检索（回忆/风格检索用；trigram 支持中文子串）----------------------------
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`,
  },
  {
    version: 2,
    name: "topics-multithread",
    sql: `
-- 多话题跟踪：话题卡要能独立渲染，不依赖群记忆里那一条概括
ALTER TABLE topics ADD COLUMN title TEXT;
ALTER TABLE topics ADD COLUMN participants TEXT;   -- JSON 数组
ALTER TABLE topics ADD COLUMN msg_ids TEXT;        -- JSON 数组
ALTER TABLE topics ADD COLUMN recent TEXT;         -- JSON [{who,text}] 最后两条
ALTER TABLE topics ADD COLUMN last_at INTEGER;
ALTER TABLE topics ADD COLUMN heat INTEGER DEFAULT 0;
ALTER TABLE topics ADD COLUMN self_involved INTEGER DEFAULT 0;
ALTER TABLE topics ADD COLUMN updated_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_topics_chat_status ON topics(chat_id, status, updated_at);
`,
  },
  {
    version: 3,
    name: "topic-self-followup",
    sql: `
-- 话题级对话：她主动开的话题要能补上；话题内不限条数，靠 last_briefed_at 判断有没有新进展
ALTER TABLE topics ADD COLUMN self_started INTEGER DEFAULT 0;
ALTER TABLE topics ADD COLUMN last_self_at INTEGER;
ALTER TABLE topics ADD COLUMN follow_up_at INTEGER;
ALTER TABLE topics ADD COLUMN last_briefed_at INTEGER;
`,
  },
  {
    version: 4,
    name: "topic-reopen-history",
    sql: `
-- 旧话题被重新提起时标记，提示词里要说明「以前聊过什么」
ALTER TABLE topics ADD COLUMN reopened_at INTEGER;
`,
  },
];

/** 当前代码认识的最高版本 */
export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

/** 读 `PRAGMA user_version`（0 = 新库） */
export function readUserVersion(db: { prepare(sql: string): { get(): unknown } }): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const v = Number(row?.user_version ?? 0);
  return Number.isFinite(v) ? v : 0;
}

export interface MigrationResult {
  from: number;
  to: number;
  /** 本次真正跑过的版本，形如 `1:initial` */
  applied: string[];
}

/**
 * 把库迁到最新版本。可重复调用（已迁过的版本会跳过）。
 * 某个版本失败时回滚该版本并抛错，库停留在上一个完整版本。
 */
export function migrate(db: { exec(sql: string): void; prepare(sql: string): { get(): unknown } }): MigrationResult {
  const from = readUserVersion(db);
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      // user_version 不能参数化，version 来自本文件的整数字面量
      db.exec(`PRAGMA user_version = ${Math.trunc(m.version)}`);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      throw new Error(`迁移 ${m.version} (${m.name}) 失败：${err instanceof Error ? err.message : String(err)}`);
    }
    applied.push(`${m.version}:${m.name}`);
  }
  return { from, to: readUserVersion(db), applied };
}