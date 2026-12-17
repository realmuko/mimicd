/**
 * 从解密镜像里读结构化数据：会话列表、消息、发送者、类型占位。
 *
 * 数据来源（全部在 `data/pc-cache/` 的镜像里，只读）：
 *  - `session/session.db` 的 SessionTable：谁最近说话了、未读、最后一句预览；
 *  - `contact/contact.db` 的 contact：备注名 / 昵称 / 群名；
 *  - `message/message_N.db` 的 `Msg_<md5(username)>`：消息本体 + Name2Id 的 id→wxid。
 *
 * 几条实测出来的坑：
 *  - 时间字段是**秒**，返回统一 ×1000；
 *  - `message_content` 可能是 BLOB 且 `WCDB_CT_message_content=4` 表示 zstd（Node 24 自带）；
 *  - 群消息正文常以 `发送者wxid:\n` 开头，要剥掉；
 *  - `real_sender_id` 对应同库 Name2Id 的 rowid，不是 wxid。
 *
 * 所有查询都兜 try/catch：坏库、表缺失、镜像没就绪都返回空 + reason，绝不把异常抛给上层。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";

import type { PcChatKind, PcChatSummary, PcMessage, PcReadResult, PcSide } from "./types.ts";
import { readMirrorMeta, DEFAULT_MIRROR_DBS, type MirrorMeta } from "./decrypt.ts";

export interface ReadOptions {
  /** 自己的 wxid；不给就取镜像 _meta.json 里记的 account */
  selfId?: string;
}

export interface ReadChatOptions extends ReadOptions {
  /** 增量模式：只读 local_id > cursor 的消息（升序） */
  cursor?: number;
}

/** 内部版返回值：正常接口 + reason，方便 source 把失败原因带出去 */
export interface ChatReadResult extends PcReadResult {
  reason?: string;
}

export interface ChatListResult {
  chats: PcChatSummary[];
  reason?: string;
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const TYPE_NAMES: Record<number, string> = {
  1: "文本",
  3: "图片",
  34: "语音",
  42: "名片",
  43: "视频",
  47: "表情",
  48: "位置",
  49: "应用消息",
  10000: "系统提示",
  10002: "撤回",
};

/** 49 的高 32 位 = 应用消息子类型 */
const APP_SUBTYPES: Record<number, string> = {
  1: "链接",
  4: "链接",
  5: "文章",
  6: "文件",
  19: "合并转发",
  33: "小程序",
  36: "小程序",
  51: "视频号",
  53: "接龙",
  57: "引用",
  74: "文件",
  87: "群公告",
  2000: "转账",
  2001: "红包",
};

const SYSTEM_TYPES = new Set([10000, 10002]);

/** 群消息正文前缀：`wxid_xxx:\n` / `nickname:\n`，只认 ASCII 词形，避免误剥正文 */
const GROUP_PREFIX = /^[A-Za-z0-9_.+\-@]{1,128}:\r?\n/;
/**
 * 引用里「被引的是媒体」时的前缀：「发送者:目录:序号:md5:」，后面可能跟着 `:0` 这类尾巴。
 * 剥完只剩数字/冒号 = 被引的是图片/视频本体，没有文字可给模型看。
 */
const MEDIA_HASH_PREFIX = /^[A-Za-z0-9_.+\-@]{1,128}:\d+:\d+:[0-9a-f]{32}:+/;

export function md5Hex(s: string): string {
  return createHash("md5").update(s, "utf8").digest("hex");
}

/** 会话的 username → 消息表名 */
export function msgTableName(username: string): string {
  return `Msg_${md5Hex(username)}`;
}

export function chatKind(username: string): PcChatKind {
  return username.endsWith("@chatroom") ? "group" : "dm";
}

// ---------------------------------------------------------------------------
// 镜像上下文（按镜像版本缓存；不持有 DatabaseSync 句柄，避免重解 rename 被占用）
// ---------------------------------------------------------------------------

interface ContactName {
  remark: string;
  nick: string;
  alias: string;
}

interface MirrorCtx {
  cacheDir: string;
  signature: string;
  meta: MirrorMeta;
  selfId?: string;
  /** 消息表名 → 可能所在的分片（相对路径） */
  shardList: Map<string, string[]>;
  /** 已经确定唯一分片的表 */
  resolvedShard: Map<string, string>;
  contacts: Map<string, ContactName>;
  sessionTitles: Map<string, string>;
  /** 分片 rel → (Name2Id.rowid → wxid) */
  nameIds: Map<string, Map<number, string>>;
  warnings: string[];
}

let ctxCache: MirrorCtx | null = null;

function mirrorSignature(meta: MirrorMeta): string {
  const dbs = Object.entries(meta.dbs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, s]) => `${rel}:${s.srcSize}:${s.srcMtimeMs}:${s.walSize}:${s.walMtimeMs}:${s.pages}`)
    .join("|");
  return `${meta.dbDir}|${dbs}`;
}

function withDb<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return fn(db);
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    const row = db.prepare("select 1 as x from sqlite_master where type='table' and name=?").get(name);
    return !!row;
  } catch {
    return false;
  }
}

function loadCtx(cacheDir: string): MirrorCtx {
  const meta = readMirrorMeta(cacheDir);
  if (!meta) throw new Error(`镜像还没就绪（缺 ${join(cacheDir, "_meta.json")}）`);
  const signature = mirrorSignature(meta);
  if (ctxCache && ctxCache.cacheDir === cacheDir && ctxCache.signature === signature) return ctxCache;

  const ctx: MirrorCtx = {
    cacheDir,
    signature,
    meta,
    selfId: meta.account,
    shardList: new Map(),
    resolvedShard: new Map(),
    contacts: new Map(),
    sessionTitles: new Map(),
    nameIds: new Map(),
    warnings: [],
  };

  // 消息分片：收集所有 Msg_ 表 → 分片
  for (const rel of DEFAULT_MIRROR_DBS) {
    if (!rel.startsWith("message/")) continue;
    const p = join(cacheDir, rel);
    if (!existsSync(p)) continue;
    try {
      withDb(p, (db) => {
        const rows = db
          .prepare("select name from sqlite_master where type='table' and name like 'Msg\\_%' escape '\\'")
          .all() as Array<{ name: string }>;
        for (const { name } of rows) {
          const list = ctx.shardList.get(name) ?? [];
          list.push(rel);
          ctx.shardList.set(name, list);
        }
        const n2 = db.prepare("select rowid as id, user_name as wxid from Name2Id").all() as Array<{
          id: number;
          wxid: string;
        }>;
        const map = new Map<number, string>();
        for (const r of n2) if (typeof r.id === "number" && typeof r.wxid === "string") map.set(r.id, r.wxid);
        ctx.nameIds.set(rel, map);
      });
    } catch (err) {
      ctx.warnings.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 联系人
  const contactPath = join(cacheDir, "contact/contact.db");
  if (existsSync(contactPath)) {
    try {
      withDb(contactPath, (db) => {
        const rows = db
          .prepare("select username, remark, nick_name, alias from contact")
          .all() as Array<{ username: string; remark: string | null; nick_name: string | null; alias: string | null }>;
        for (const r of rows) {
          if (!r.username) continue;
          ctx.contacts.set(r.username, {
            remark: r.remark ?? "",
            nick: r.nick_name ?? "",
            alias: r.alias ?? "",
          });
        }
      });
    } catch (err) {
      ctx.warnings.push(`contact: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // session.db 里「没有联系人信息」的会话标题，做群名兜底
  const sessionPath = join(cacheDir, "session/session.db");
  if (existsSync(sessionPath)) {
    try {
      withDb(sessionPath, (db) => {
        if (!tableExists(db, "SessionNoContactInfoTable")) return;
        const rows = db
          .prepare("select username, session_title from SessionNoContactInfoTable")
          .all() as Array<{ username: string; session_title: string | null }>;
        for (const r of rows) {
          if (r.username && r.session_title) ctx.sessionTitles.set(r.username, r.session_title);
        }
      });
    } catch (err) {
      ctx.warnings.push(`session: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  ctxCache = ctx;
  return ctx;
}

/** 测试/排障用：清掉模块级缓存 */
export function resetReadCache(): void {
  ctxCache = null;
}

// ---------------------------------------------------------------------------
// 名称 / 发送者
// ---------------------------------------------------------------------------

function displayName(ctx: MirrorCtx, username: string): string | undefined {
  const c = ctx.contacts.get(username);
  if (c) {
    const picked = c.remark || c.nick || c.alias;
    if (picked) return picked;
  }
  return ctx.sessionTitles.get(username);
}

function nameOf(ctx: MirrorCtx, username: string): string {
  return displayName(ctx, username) || username;
}

/**
 * 在已知分片里找出这张消息表「活跃」的那一片。
 *
 * 微信 4 会在 message_0.db / message_1.db 之间搬历史：同一个聊天在两边都可能有
 * 同名 Msg_ 表，而且 local_id 各自从 1 开始。所以：
 *  1. 有 session.last_msg_locald_id 时，找哪一片真的存着这个 local_id（最准）；
 *  2. 没有 hint 时，比较两片里「local_id 最大那条的 create_time」，谁新谁是活跃片。
 * 读尾部消息只认活跃片；跨片拼完整历史不在本层职责里。
 */
function locateShard(
  ctx: MirrorCtx,
  table: string,
  hintLocalId?: number,
  hintCreateTime?: number,
): { rel: string } | { reason: string } {
  const list = ctx.shardList.get(table);
  if (!list || list.length === 0) return { reason: `找不到消息表 ${table}` };
  if (list.length === 1) return { rel: list[0]! };

  // 同一个镜像版本内分片布局不会变，解析过一次就复用
  const cached = ctx.resolvedShard.get(table);
  if (cached) return { rel: cached };

  // 1) 用 session 里的 (last_msg_locald_id, last_timestamp) 精确定位。
  //    分片之间 local_id 会撞号（各自从 1 自增），必须连 create_time 一起对。
  if (typeof hintLocalId === "number" && hintLocalId > 0) {
    let anyHit: string | null = null;
    for (const rel of list) {
      try {
        const p = join(ctx.cacheDir, rel);
        if (!existsSync(p)) continue;
        const row = withDb(p, (db) => {
          return db.prepare(`select create_time as t from "${table}" where local_id = ?`).get(hintLocalId) as
            | { t: number | null }
            | undefined;
        });
        if (!row) continue;
        if (!hintCreateTime || row.t === hintCreateTime) {
          ctx.resolvedShard.set(table, rel);
          return { rel };
        }
        anyHit = anyHit ?? rel;
      } catch {
        /* 试下一个分片 */
      }
    }
    if (anyHit) {
      ctx.resolvedShard.set(table, anyHit);
      return { rel: anyHit };
    }
  }

  // 2) 退而求其次：看哪一片最后一条更新（order by local_id desc 走主键，O(1)）
  let best: { rel: string; at: number } | null = null;
  for (const rel of list) {
    try {
      const p = join(ctx.cacheDir, rel);
      if (!existsSync(p)) continue;
      const at = withDb(p, (db) => {
        const row = db
          .prepare(`select create_time as t from "${table}" order by local_id desc limit 1`)
          .get() as { t: number | null } | undefined;
        return row?.t ?? 0;
      });
      if (!best || at > best.at) best = { rel, at };
    } catch {
      /* 试下一个分片 */
    }
  }
  if (best) {
    ctx.resolvedShard.set(table, best.rel);
    return { rel: best.rel };
  }
  return { rel: list[0]! };
}

// ---------------------------------------------------------------------------
// 内容解码 / 类型
// ---------------------------------------------------------------------------

function unescapeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)));
}

function pickTag(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(xml);
  return m ? unescapeXml(m[1]!).trim() : "";
}

function pickAttr(xml: string, attr: string): string {
  const m = new RegExp(`${attr}="([^"]*)"`, "i").exec(xml);
  return m ? unescapeXml(m[1]!).trim() : "";
}

/** 把 message_content（字符串 / zstd 压缩 BLOB）解成 UTF-8 文本 */
export function hasZstdDecompression(): boolean {
  return typeof zstdDecompressSync === "function";
}

export function decodeContent(raw: unknown, compressType: number | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") return raw;
  if (!(raw instanceof Uint8Array)) return String(raw);
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length === 0) return "";
  const isZstd = compressType === 4 || (buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC));
  if (isZstd) {
    if (typeof zstdDecompressSync !== "function") {
      throw new Error("当前 Node 不支持 zstd 解压（需要 Node 24+）");
    }
    try {
      const out = zstdDecompressSync(buf);
      return Buffer.isBuffer(out) ? out.toString("utf8") : Buffer.from(out).toString("utf8");
    } catch (err) {
      if (err instanceof Error && err.message.includes("不支持")) throw err;
      /* 不是真 zstd / 数据坏了，退回直接当 UTF-8 文本 */
    }
  }
  return buf.toString("utf8");
}

function low32(localType: number): number {
  return localType % 0x1_0000_0000;
}

function high32(localType: number): number {
  return Math.floor(localType / 0x1_0000_0000);
}

export function typeNameOf(localType: number): string {
  const low = low32(localType);
  if (low === 49) {
    const sub = high32(localType);
    const name = APP_SUBTYPES[sub];
    return name ? `应用消息/${name}` : "应用消息";
  }
  return TYPE_NAMES[low] ?? `未知(${low})`;
}

/** 非文本消息给人看的占位；能拿到 title/名字就带上 */
export function placeholderFor(localType: number): string {
  const low = low32(localType);
  const sub = high32(localType);
  switch (low) {
    case 3:
      return "[图片]";
    case 34:
      return "[语音]";
    case 42:
      return "[名片]";
    case 43:
      return "[视频]";
    case 47:
      return "[表情]";
    case 48:
      return "[位置]";
    case 49: {
      const label = APP_SUBTYPES[sub] ?? "应用消息";
      return `[${label}]`;
    }
    default:
      return `[${TYPE_NAMES[low] ?? "消息"}]`;
  }
}

/** 49/42/48 这类 XML 内容尽量抠出可读信息 */
function textFromXml(localType: number, xml: string): string {
  const low = low32(localType);
  const sub = high32(localType);
  // 语音/图片/视频：内容读不到，但元信息（时长、缩略图尺寸）能告诉模型「这是多长的一段」。
  // 以前一律 `[语音]`，模型分不清 1 秒的「嗯」和 40 秒的长语音。
  if (low === 34) {
    const ms = Number(pickAttr(xml, "voicelength"));
    return ms > 0 ? `[语音 ${Math.max(1, Math.round(ms / 1000))}s]` : "[语音]";
  }
  if (low === 3) {
    const w = Number(pickAttr(xml, "cdnthumbwidth"));
    const h = Number(pickAttr(xml, "cdnthumbheight"));
    return w > 0 && h > 0 ? `[图片 ${w}x${h}]` : "[图片]";
  }
  if (low === 43) {
    const secs = Number(pickAttr(xml, "playlength"));
    return secs > 0 ? `[视频 ${secs}s]` : "[视频]";
  }
  if (low === 42) {
    const nick = pickAttr(xml, "nickname") || pickAttr(xml, "nickname_");
    return nick ? `[名片] ${nick}` : "[名片]";
  }
  if (low === 48) {
    const label = pickAttr(xml, "label") || pickAttr(xml, "poiname");
    return label ? `[位置] ${label}` : "[位置]";
  }
  const title = pickTag(xml, "title");
  const des = pickTag(xml, "des");
  const label = APP_SUBTYPES[sub] ?? "应用消息";
  if (low === 49 && sub === 2000) return "[转账]";
  if (low === 49 && sub === 2001) return "[红包]";
  // 引用回复：title 是「我回的这句话」，被引原文在 <refermsg><content>，引用人 <displayname>。
  // OCR 时代这里只能看到「[引用]」两个字，模型根本不知道在回谁什么；库里这两项都是现成的。
  if (low === 49 && sub === 57) {
    const refer = pickTag(xml, "refermsg");
    const who = pickTag(refer, "displayname");
    let quoted = pickTag(refer, "content")
      .replace(GROUP_PREFIX, "")
      .replace(/\s+/g, " ")
      .trim();
    const media = MEDIA_HASH_PREFIX.exec(quoted);
    if (media) {
      const rest = quoted.slice(media[0].length).trim();
      // 剥完只剩数字/冒号 → 被引的是图片/视频本体，没有原文可给
      quoted = /^[0-9:]*$/.test(rest) ? "" : rest;
    }
    if (!quoted) {
      // 被引的是媒体：告诉模型「在回一张图/一个表情」，别让它以为引用是空的
      const rt = Number(pickTag(refer, "type"));
      quoted = ({ 3: "图片", 34: "语音", 43: "视频", 47: "表情" } as Record<number, string>)[rt] ?? "";
    }
    if (quoted.length > 60) quoted = `${quoted.slice(0, 60)}…`;
    const head = `[引用${who ? ` ${who}` : ""}${quoted ? `：${quoted}` : ""}]`;
    const reply = (title || des).trim();
    return reply ? `${head} ${reply}` : head;
  }
  const tail = title || des;
  return tail ? `[${label}] ${tail}` : `[${label}]`;
}

export interface ParsedMessage {
  text: string;
  type: string;
  /** false = 系统提示/撤回这类不该喂给模型的消息 */
  keep: boolean;
  /** 应用消息（如公众号文章）里带的 URL */
  linkUrl?: string;
}

/**
 * 一行 message_content → (文本, 类型中文名, 是否保留)
 * `content` 已经解码成字符串（BLOB 会先 zstd 解压）。
 */
export function parseMessageContent(
  localType: number,
  content: string,
  opts: { group?: boolean } = {},
): ParsedMessage {
  const low = low32(localType);
  const type = typeNameOf(localType);
  if (SYSTEM_TYPES.has(low)) return { text: content.trim(), type, keep: false };
  if (low === 1) {
    let text = content;
    if (opts.group) text = text.replace(GROUP_PREFIX, "");
    return { text, type, keep: true };
  }
  if (low === 3 || low === 34 || low === 43) {
    const xml = opts.group ? content.replace(GROUP_PREFIX, "") : content;
    return { text: textFromXml(localType, xml), type, keep: true };
  }
  if (low === 49) {
    const url = pickTag(content, "url");
    return {
      text: textFromXml(localType, content),
      type,
      keep: true,
      ...(/^https?:\/\//i.test(url) ? { linkUrl: url } : {}),
    };
  }
  if (low === 42 || low === 48) {
    return { text: textFromXml(localType, content), type, keep: true };
  }
  return { text: placeholderFor(localType), type, keep: true };
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

interface SessionRow {
  username: string;
  unread_count: number | null;
  summary: string | null;
  last_timestamp: number | null;
  sort_timestamp: number | null;
  last_msg_sender: string | null;
  last_msg_locald_id: number | null;
  last_msg_type: number | null;
  last_msg_sub_type: number | null;
}

function lastFromOf(selfId: string | undefined, sender: string | null | undefined): PcSide | "unknown" {
  if (!sender) return "unknown";
  if (!selfId) return "unknown";
  return sender === selfId ? "me" : "other";
}

/** 会话列表：按 sort_timestamp 倒序；会话名优先备注/群名，读不到退回 username */
export function listChatsDetailed(cacheDir: string, limit = 30, opts: ReadOptions = {}): ChatListResult {
  try {
    const ctx = loadCtx(cacheDir);
    const selfId = opts.selfId ?? ctx.selfId;
    const sessionPath = join(cacheDir, "session/session.db");
    if (!existsSync(sessionPath)) return { chats: [], reason: "session/session.db 镜像不存在" };
    const rows = withDb(sessionPath, (db) =>
      db
        .prepare(
          `select username, unread_count, summary, last_timestamp, sort_timestamp,
                  last_msg_sender, last_msg_locald_id, last_msg_type, last_msg_sub_type
             from SessionTable
            order by sort_timestamp desc
            limit ?`,
        )
        .all(Math.max(1, Math.min(2000, limit))) as unknown as SessionRow[],
    );

    const chats: PcChatSummary[] = [];
    for (const r of rows) {
      const id = typeof r.username === "string" ? r.username : "";
      if (!id) continue;
      const kind = chatKind(id);
      const table = msgTableName(id);
      const hint = typeof r.last_msg_locald_id === "number" ? r.last_msg_locald_id : 0;
      const hintAt = typeof r.last_timestamp === "number" ? r.last_timestamp : 0;
      const located = ctx.shardList.has(table) ? locateShard(ctx, table, hint, hintAt) : null;
      let lastText = (r.summary ?? "").trim();
      if (!lastText && typeof r.last_msg_type === "number" && r.last_msg_type > 0) {
        const low = low32(r.last_msg_type);
        const sub = typeof r.last_msg_sub_type === "number" ? r.last_msg_sub_type : 0;
        // 49 的子类型有时单独放在 last_msg_sub_type
        const combined = low === 49 ? low + sub * 0x1_0000_0000 : r.last_msg_type;
        lastText = placeholderFor(combined);
      }
      const lastAtSec = r.sort_timestamp || r.last_timestamp || 0;
      const chat: PcChatSummary = {
        id,
        name: nameOf(ctx, id),
        kind,
        unread: typeof r.unread_count === "number" ? r.unread_count : 0,
        lastText,
        lastFrom: lastFromOf(selfId, r.last_msg_sender),
        lastAt: lastAtSec > 0 ? lastAtSec * 1000 : 0,
      };
      if (located && "rel" in located && located.rel) {
        chat.db = located.rel.replace(/^message\//, "");
        chat.table = table;
      }
      // 没有 Msg_ 表的会话（服务号聚合、公众号），未读永远清不掉：明确标出来，
      // 让上层别再每轮挑它空转（真机：brandsessionholder unread=2 会一直霸占队首）。
      chat.readable = ctx.shardList.has(table);
      chats.push(chat);
    }
    return { chats };
  } catch (err) {
    return { chats: [], reason: err instanceof Error ? err.message : String(err) };
  }
}

/** 轻量探活：只确认 session.db 镜像能查 SessionTable（不加载联系人/消息表） */
export function probeSession(cacheDir: string): { ok: boolean; count?: number; reason?: string } {
  try {
    const p = join(cacheDir, "session/session.db");
    if (!existsSync(p)) return { ok: false, reason: "session/session.db 镜像不存在" };
    const count = withDb(p, (db) => {
      const row = db.prepare("select count(*) as c from SessionTable").get() as { c: number } | undefined;
      return row?.c ?? 0;
    });
    if (count <= 0) return { ok: false, count, reason: "SessionTable 是空的" };
    return { ok: true, count };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function listChats(cacheDir: string, limit = 30, opts: ReadOptions = {}): PcChatSummary[] {
  return listChatsDetailed(cacheDir, limit, opts).chats;
}

interface MsgRow {
  local_id: number;
  local_type: number;
  real_sender_id: number | null;
  create_time: number | null;
  message_content: unknown;
  WCDB_CT_message_content: number | null;
}

function resolveShardFor(ctx: MirrorCtx, chat: Pick<PcChatSummary, "id" | "table" | "db">): { rel: string; table: string } | { reason: string } {
  const table = chat.table && /^Msg_[0-9a-f]{32}$/.test(chat.table) ? chat.table : msgTableName(chat.id);
  if (chat.db) {
    const rel = `message/${chat.db.replace(/^message\//, "")}`;
    if (ctx.shardList.get(table)?.includes(rel)) return { rel, table };
  }
  const located = locateShard(ctx, table);
  if (!("rel" in located)) return located;
  return { rel: located.rel, table };
}

function buildSummary(
  ctx: MirrorCtx,
  chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">,
  messages: PcMessage[],
  selfId: string | undefined,
): PcChatSummary {
  const last = messages[messages.length - 1];
  const name = chat.name || nameOf(ctx, chat.id);
  const summary: PcChatSummary = {
    id: chat.id,
    name,
    kind: chatKind(chat.id),
    unread: 0,
    lastText: last?.text ?? "",
    lastFrom: last ? last.from : "unknown",
    lastAt: last?.at ?? 0,
  };
  if (chat.db) summary.db = chat.db;
  if (chat.table) summary.table = chat.table;
  return summary;
}

function readRows(
  ctx: MirrorCtx,
  chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">,
  limit: number,
  opts: ReadChatOptions,
): ChatReadResult {
  const selfId = opts.selfId ?? ctx.selfId;
  const loc = resolveShardFor(ctx, chat);
  const empty: ChatReadResult = {
    chat: buildSummary(ctx, chat, [], selfId),
    messages: [],
    cursor: 0,
  };
  if ("reason" in loc) return { ...empty, reason: loc.reason };

  const path = join(ctx.cacheDir, loc.rel);
  if (!existsSync(path)) return { ...empty, reason: `镜像分片不存在: ${loc.rel}` };

  const incremental = typeof opts.cursor === "number" && Number.isFinite(opts.cursor);
  const lim = Math.max(1, Math.min(2000, Math.floor(limit)));
  let rows: MsgRow[];
  try {
    rows = withDb(path, (db) => {
      const sql = incremental
        ? `select local_id, local_type, real_sender_id, create_time, message_content, WCDB_CT_message_content
             from "${loc.table}" where local_id > ? order by local_id asc limit ?`
        : `select local_id, local_type, real_sender_id, create_time, message_content, WCDB_CT_message_content
             from "${loc.table}" order by local_id desc limit ?`;
      const stmt = db.prepare(sql);
      const got = (incremental ? stmt.all(opts.cursor!, lim) : stmt.all(lim)) as unknown as MsgRow[];
      return incremental ? got : got.reverse();
    });
  } catch (err) {
    return { ...empty, reason: `读消息表失败: ${err instanceof Error ? err.message : String(err)}` };
  }

  const group = chatKind(chat.id) === "group";
  const nameIdMap = ctx.nameIds.get(loc.rel);
  const messages: PcMessage[] = [];
  let maxLocalId = incremental ? opts.cursor! : 0;

  for (const r of rows) {
    const localId = typeof r.local_id === "number" ? r.local_id : 0;
    if (localId > maxLocalId) maxLocalId = localId;
    const localType = typeof r.local_type === "number" ? r.local_type : 0;
    const low = low32(localType);
    // 图片/表情这类内容是二进制（还可能是 zstd），不需要解，直接占位
    const needContent = low === 1 || low === 49 || low === 42 || low === 48;
    let parsed: ParsedMessage;
    try {
      const content = needContent ? decodeContent(r.message_content, r.WCDB_CT_message_content) : "";
      parsed = parseMessageContent(localType, content, { group });
    } catch (err) {
      // 单条内容坏了（zstd 坏了 / Node 不支持）只废这一条，不打断整次读取
      parsed = {
        text: `[内容无法解压: ${err instanceof Error ? err.message : String(err)}]`,
        type: typeNameOf(localType),
        keep: true,
      };
    }
    if (!parsed.keep) continue;

    const senderWxid =
      typeof r.real_sender_id === "number" ? nameIdMap?.get(r.real_sender_id) : undefined;
    const from: PcSide = selfId && senderWxid === selfId ? "me" : "other";
    const msg: PcMessage = {
      localId,
      text: parsed.text,
      from,
      at: typeof r.create_time === "number" ? r.create_time * 1000 : 0,
      type: parsed.type,
      ...(parsed.linkUrl ? { linkUrl: parsed.linkUrl } : {}),
    };
    if (group && from === "other") {
      msg.sender = senderWxid ? nameOf(ctx, senderWxid) : "未知";
    }
    messages.push(msg);
  }

  const result: ChatReadResult = {
    chat: buildSummary(ctx, chat, messages, selfId),
    messages,
    cursor: maxLocalId,
  };
  if (loc.rel) result.chat.db = loc.rel.replace(/^message\//, "");
  result.chat.table = loc.table;
  return result;
}

/** 读一个会话尾部 limit 条（老的在前），cursor = 这批最大 localId */
export function readChat(
  cacheDir: string,
  chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">,
  limit = 30,
  opts: ReadChatOptions = {},
): ChatReadResult {
  try {
    const ctx = loadCtx(cacheDir);
    return readRows(ctx, chat, limit, opts);
  } catch (err) {
    return {
      chat: {
        id: chat.id,
        name: chat.name ?? chat.id,
        kind: chatKind(chat.id),
        unread: 0,
        lastText: "",
        lastFrom: "unknown",
        lastAt: 0,
      },
      messages: [],
      cursor: 0,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 增量读：local_id > cursor 的消息，升序返回 */
export function readChatAfter(
  cacheDir: string,
  chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">,
  cursor: number,
  limit = 30,
  opts: ReadOptions = {},
): ChatReadResult {
  return readChat(cacheDir, chat, limit, { ...opts, cursor });
}
