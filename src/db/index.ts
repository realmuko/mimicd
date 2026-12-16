/**
 * 数据层入口（v6 Phase 0）。
 *
 *   import { openDb, openDbReadOnly } from "../db/index.ts";
 *   const db = openDb({ file: "data/mimicd.db" });   // 引擎：可写 + 自动迁移
 *   const ro = openDbReadOnly("data/mimicd.db");     // 工具：只读
 *
 * 约定：只有引擎进程可写；任何工具/脚本一律只读（WAL 下多个读者没问题）。
 */

export {
  DEFAULT_DB_FILE,
  LATEST_VERSION,
  MIGRATIONS,
  MimicdDb,
  migrate,
  openDb,
  openDbReadOnly,
  readUserVersion,
} from "./store.ts";
export type {
  DbMessage,
  DbReplyInput,
  DbSilence,
  DbSilenceInput,
  DbStats,
  ListSilenceOptions,
  Migration,
  MigrationResult,
  OpenDbOptions,
} from "./store.ts";