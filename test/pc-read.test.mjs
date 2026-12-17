/**
 * 从镜像读结构化数据：会话排序、消息升序、from 判定、群前缀剥离、类型占位、
 * zstd 文本、cursor 增量、坏表返回空 + reason。
 *
 * 这里直接用**明文** SQLite 建镜像（不出题给解密层），只验证 read.ts 的读取逻辑。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";

import {
  listChats,
  listChatsDetailed,
  msgTableName,
  parseMessageContent,
  probeSession,
  readChat,
  readChatAfter,
  resetReadCache,
} from "../src/pc/read.ts";
import { makePlainDb, makeTempDir } from "./pc-fixtures.mjs";

const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");

function writeMeta(cacheDir, account = "wxid_me") {
  const iso = new Date().toISOString();
  const state = { srcSize: 4096, srcMtimeMs: 1, walSize: 0, walMtimeMs: 0, pages: 1, decryptedAt: iso };
  writeFileSync(
    join(cacheDir, "_meta.json"),
    JSON.stringify({
      version: 1,
      dbDir: "D:/fake/db_storage",
      account,
      updatedAt: iso,
      lastDecryptMs: 3,
      dbs: {
        "session/session.db": state,
        "contact/contact.db": state,
        "message/message_0.db": state,
      },
    }),
  );
}

function insertMsg(db, table, row) {
  const stmt = db.prepare(
    `insert into "${table}" (local_id, local_type, real_sender_id, create_time, message_content, WCDB_CT_message_content)
     values (?, ?, ?, ?, ?, ?)`,
  );
  stmt.run(row.localId, row.localType ?? 1, row.senderId ?? 2, row.createTime ?? 1700000001, row.content ?? "", row.ct ?? 0);
}

function setupCache() {
  const cacheDir = makeTempDir("mimicd-read-");
  resetReadCache();

  // session
  makePlainDb(join(cacheDir, "session/session.db"), [
    `create table SessionTable(
       username text primary key, unread_count integer, summary text,
       last_timestamp integer, sort_timestamp integer, last_msg_sender text,
       last_msg_locald_id integer, last_msg_type integer, last_msg_sub_type integer)`,
    `insert into SessionTable values
       ('123@chatroom', 2, '大家好啊', 300, 300, 'wxid_b', 3, 1, 0),
       ('wxid_friend', 0, '', 200, 200, 'wxid_me', 2, 3, 0),
       ('wxid_old', 9, '旧消息', 100, 100, '', 99, 10000, 0),
       ('gh_service', 1, '推送', 50, 50, '', 0, 49, 5)`,
  ]);

  // contact
  makePlainDb(join(cacheDir, "contact/contact.db"), [
    "create table contact(username text, remark text, nick_name text, alias text)",
    `insert into contact values
       ('123@chatroom', '', '测试群', ''),
       ('wxid_friend', '小明备注', '昵称小明', 'ming'),
       ('wxid_a', '阿A', '昵称A', ''),
       ('wxid_b', '', '昵称B', 'b_alias')`,
  ]);

  // message
  const groupTable = msgTableName("123@chatroom");
  const friendTable = msgTableName("wxid_friend");
  const msgPath = join(cacheDir, "message/message_0.db");
  makePlainDb(msgPath, [
    "create table Name2Id(user_name text primary key, is_session integer)",
    `insert into Name2Id(user_name, is_session) values ('wxid_me',1),('wxid_a',1),('wxid_b',0)`,
    `create table "${groupTable}"(
       local_id integer primary key autoincrement, server_id integer, local_type integer,
       sort_seq integer, real_sender_id integer, create_time integer,
       status integer, message_content, WCDB_CT_message_content integer)`,
    `create table "${friendTable}"(
       local_id integer primary key autoincrement, server_id integer, local_type integer,
       sort_seq integer, real_sender_id integer, create_time integer,
       status integer, message_content, WCDB_CT_message_content integer)`,
  ]);

  const db = new DatabaseSync(msgPath);
  try {
    insertMsg(db, groupTable, { localId: 1, senderId: 2, createTime: 1700000001, content: "wxid_a:\n你好呀" });
    insertMsg(db, groupTable, { localId: 2, senderId: 1, createTime: 1700000002, content: "wxid_me:\n我来了" });
    insertMsg(db, groupTable, { localId: 3, localType: 3, senderId: 2, createTime: 1700000003, content: Buffer.from([1, 2, 3, 4]) });
    insertMsg(db, groupTable, { localId: 4, localType: 10000, senderId: 2, createTime: 1700000004, content: "xx撤回了一条消息" });
    insertMsg(db, groupTable, {
      localId: 5,
      localType: 49 + 5 * 2 ** 32,
      senderId: 2,
      createTime: 1700000005,
      content: "<msg><appmsg><title><![CDATA[文章标题]]></title></appmsg></msg>",
    });
    insertMsg(db, groupTable, { localId: 6, localType: 34, senderId: 2, createTime: 1700000006, content: "" });
    insertMsg(db, groupTable, {
      localId: 7,
      senderId: 2,
      createTime: 1700000007,
      content: zstdCompressSync(Buffer.from("wxid_a:\n压缩的文本", "utf8")),
      ct: 4,
    });
    insertMsg(db, groupTable, { localId: 8, localType: 10002, senderId: 2, createTime: 1700000008, content: "" });

    insertMsg(db, friendTable, { localId: 1, senderId: 3, createTime: 1700000101, content: "在吗" });
    insertMsg(db, friendTable, { localId: 2, senderId: 1, createTime: 1700000102, content: "在的" });
    insertMsg(db, friendTable, { localId: 3, localType: 3, senderId: 3, createTime: 1700000103, content: Buffer.from([9]) });
  } finally {
    db.close();
  }

  writeMeta(cacheDir);
  return cacheDir;
}

test("pc/read：会话列表按 sort_timestamp 倒序，名字/未读/预览/时间正确", () => {
  const cacheDir = setupCache();
  const detailed = listChatsDetailed(cacheDir, 10);
  assert.equal(detailed.reason, undefined);
  const chats = detailed.chats;
  assert.deepEqual(
    chats.map((c) => c.id),
    ["123@chatroom", "wxid_friend", "wxid_old", "gh_service"],
  );

  const group = chats[0];
  assert.equal(group.kind, "group");
  assert.equal(group.name, "测试群");
  assert.equal(group.unread, 2);
  assert.equal(group.lastText, "大家好啊");
  assert.equal(group.lastFrom, "other");
  assert.equal(group.lastAt, 300 * 1000);
  assert.equal(group.table, msgTableName("123@chatroom"));
  assert.equal(group.db, "message_0.db");

  const dm = chats[1];
  assert.equal(dm.kind, "dm");
  assert.equal(dm.name, "小明备注", "私聊优先 remark");
  assert.equal(dm.lastFrom, "me");
  assert.equal(dm.lastText, "[图片]", "空 summary 用类型占位兜底");

  const old = chats[2];
  assert.equal(old.lastFrom, "unknown");
  assert.equal(old.name, "wxid_old", "没联系人就退回 username");

  const service = chats[3];
  assert.equal(service.db, undefined, "没有消息表的会话不瞎指分片");
});

test("pc/read：消息升序返回、群前缀剥离、sender/from、类型占位、系统消息过滤", () => {
  const cacheDir = setupCache();
  const r = readChat(
    cacheDir,
    { id: "123@chatroom", name: "测试群", table: msgTableName("123@chatroom"), db: "message_0.db" },
    20,
  );
  assert.equal(r.reason, undefined);
  assert.deepEqual(
    r.messages.map((m) => m.localId),
    [1, 2, 3, 5, 6, 7],
  );
  assert.equal(r.cursor, 8, "cursor 取原始最大 local_id（含被过滤的系统消息）");

  const [m1, m2, m3, m5, m6, m7] = r.messages;
  assert.equal(m1.text, "你好呀", "群前缀 wxid_a:\\n 要剥掉");
  assert.equal(m1.from, "other");
  assert.equal(m1.sender, "阿A", "群成员昵称从 contact 备注取");
  assert.equal(m1.type, "文本");
  assert.equal(m1.at, 1700000001 * 1000);

  assert.equal(m2.text, "我来了");
  assert.equal(m2.from, "me");
  assert.equal(m2.sender, undefined, "自己发的消息不带 sender");

  assert.equal(m3.text, "[图片]");
  assert.equal(m3.type, "图片");
  assert.equal(m5.text, "[文章] 文章标题");
  assert.equal(m5.type, "应用消息/文章");
  assert.equal(m6.text, "[语音]");

  assert.equal(m7.text, "压缩的文本", "WCDB_CT_message_content=4 要 zstd 解压");
});

test("pc/read：私聊 from 判定与无 sender", () => {
  const cacheDir = setupCache();
  const r = readChat(cacheDir, { id: "wxid_friend", name: "小明备注" }, 10);
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.messages.map((m) => [m.localId, m.from, m.sender]), [
    [1, "other", undefined],
    [2, "me", undefined],
    [3, "other", undefined],
  ]);
  assert.equal(r.chat.name, "小明备注");
  assert.equal(r.chat.lastText, "[图片]");
  assert.equal(r.chat.db, "message_0.db");
  assert.equal(r.chat.table, msgTableName("wxid_friend"));
});

test("pc/read：按 cursor 增量读只返回更大的 local_id", () => {
  const cacheDir = setupCache();
  const r = readChatAfter(cacheDir, { id: "123@chatroom" }, 2, 10);
  assert.deepEqual(r.messages.map((m) => m.localId), [3, 5, 6, 7]);
  assert.equal(r.cursor, 8);
  const none = readChatAfter(cacheDir, { id: "123@chatroom" }, 8, 10);
  assert.equal(none.messages.length, 0);
  assert.equal(none.cursor, 8);
});

test("pc/read：找不到消息表返回空 + reason，不抛", () => {
  const cacheDir = setupCache();
  const r = readChat(cacheDir, { id: "wxid_nobody" }, 10);
  assert.deepEqual(r.messages, []);
  assert.equal(r.cursor, 0);
  assert.match(r.reason ?? "", /找不到消息表/);
});

test("pc/read：镜像没就绪时不抛，listChats 返回空 + reason", () => {
  const empty = makeTempDir("mimicd-read-empty-");
  resetReadCache();
  const detailed = listChatsDetailed(empty, 5);
  assert.deepEqual(detailed.chats, []);
  assert.match(detailed.reason ?? "", /镜像还没就绪/);
  assert.deepEqual(listChats(empty, 5), []);
});

test("pc/read：probeSession 只认能查 SessionTable 的镜像", () => {
  const cacheDir = setupCache();
  const probe = probeSession(cacheDir);
  assert.equal(probe.ok, true);
  assert.equal(probe.count, 4);
  const missing = makeTempDir("mimicd-probe-empty-");
  assert.equal(probeSession(missing).ok, false);
});
// ---------- 引用回复：把被引原文和引用人带出来（OCR 时代只有「[引用]」两个字） ----------

test("pc/read：引用回复解析出「谁 + 原文 + 我的回复」", () => {
  const quoted = `<?xml version="1.0"?>
<msg>
  <appmsg>
    <title>测试引用</title>
    <des></des>
    <type>57</type>
    <refermsg>
      <type>1</type>
      <fromusr>wxid_quoted_user</fromusr>
      <displayname>群友甲</displayname>
      <content>
示例引用原文</content>
    </refermsg>
  </appmsg>
</msg>`;
  const parsed = parseMessageContent(244813135921, quoted, { group: true });
  assert.equal(parsed.type, "应用消息/引用");
  assert.equal(parsed.keep, true);
  assert.equal(parsed.text, "[引用 群友甲：示例引用原文] 测试引用");
});

test("pc/read：引用被引的是图片时，不把 CDN 前缀当正文", () => {
  const quoted = `<?xml version="1.0"?>
<msg><appmsg><title>收藏这个表情</title><type>57</type>
<refermsg><displayname>alice</displayname><content>wxid_abc123:1794827124371:0:d3809d5d3c17c86a60d1f1cf0741bafe::0</content></refermsg>
</appmsg></msg>`;
  const parsed = parseMessageContent(244813135921, quoted, { group: true });
  assert.equal(parsed.text, "[引用 alice] 收藏这个表情");
});

// ---------- 媒体消息：读不到内容，但元信息要给（时长/尺寸） ----------

test("pc/read：语音/视频/图片带上时长与缩略图尺寸", () => {
  const voice = parseMessageContent(34, 'wxid_abc:\n<msg><voicemsg voiceformat="4" length="21843" voicelength="14419"></voicemsg></msg>', { group: true });
  assert.equal(voice.text, "[语音 14s]");

  const video = parseMessageContent(43, '<msg><videomsg length="9406613" playlength="81" cdnthumbwidth="360" cdnthumbheight="203"></videomsg></msg>');
  assert.equal(video.text, "[视频 81s]");

  const img = parseMessageContent(3, '<msg><img cdnthumbwidth="432" cdnthumbheight="341" cdnthumblength="6062"></img></msg>');
  assert.equal(img.text, "[图片 432x341]");
});

test("pc/read：引用被引的是表情/图片时，标出「图片/表情」而不是空", () => {
  const quoted = `<msg><appmsg><title>哈哈哈</title><type>57</type>
<refermsg><type>47</type><displayname>阿May</displayname><content>wxid_x:1:0:d3809d5d3c17c86a60d1f1cf0741bafe::0</content></refermsg>
</appmsg></msg>`;
  const parsed = parseMessageContent(244813135921, quoted, { group: true });
  assert.equal(parsed.text, "[引用 阿May：表情] 哈哈哈");
});

test("pc/read：链接应用消息顺带解析出 URL（xml 实体已解码）", () => {
  const xml = `<msg><appmsg><title>测试文章</title><type>5</type><url>https://mp.weixin.qq.com/s?__biz=abc&amp;mid=1</url></appmsg></msg>`;
  const parsed = parseMessageContent(5 * 0x100000000 + 49, xml);
  assert.equal(parsed.text, "[文章] 测试文章");
  assert.equal(parsed.linkUrl, "https://mp.weixin.qq.com/s?__biz=abc&mid=1");
  const plain = parseMessageContent(1, "没有 URL");
  assert.equal(plain.linkUrl, undefined);
});
