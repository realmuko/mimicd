/**
 * PcSource 组装层：目录发现 → 密钥缓存 → 镜像复用 → 读；以及 health 的各种失败路径。
 *
 * 成功路径用「预置好的镜像 + 与源文件 stat 对得上的 _meta.json」让 ensureMirror 走复用，
 * 这样不依赖解密层（解密本身在 pc-decrypt.test.mjs 里单独验证）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createPcSource } from "../src/pc/source.ts";
import { accountFromDirName, decodeIniPath } from "../src/pc/discover.ts";
import { resetReadCache } from "../src/pc/read.ts";
import { makePlainDb, makeTempDir } from "./pc-fixtures.mjs";

const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
const RELS = ["session/session.db", "contact/contact.db", "message/message_0.db"];

/** 造一份「看起来加密了」的源库：16 字节 salt + 随机字节（内容不重要，走镜像复用） */
function makeFakeSourceDb(dir, rel) {
  const path = join(dir, rel);
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  const salt = randomBytes(16);
  const body = Buffer.alloc(8192 - 16, 0x5a);
  writeFileSync(path, Buffer.concat([salt, body]));
  return { path, salt };
}

function writeKeysFile(file, dbDir, entries) {
  const dbs = {};
  for (const rel of RELS) dbs[rel] = { key: entries[rel].key.toString("hex"), salt: entries[rel].salt.toString("hex") };
  writeFileSync(file, JSON.stringify({ version: 1, dataDir: dbDir, updatedAt: new Date().toISOString(), dbs }));
}

function writeMirror(cacheDir, dbDir, account, stats) {
  resetReadCache();
  const groupTable = `Msg_${md5("100@chatroom")}`;
  makePlainDb(join(cacheDir, "session/session.db"), [
    `create table SessionTable(
       username text primary key, unread_count integer, summary text,
       last_timestamp integer, sort_timestamp integer, last_msg_sender text,
       last_msg_locald_id integer, last_msg_type integer, last_msg_sub_type integer)`,
    `insert into SessionTable values
       ('100@chatroom', 1, '新消息', 900, 900, 'wxid_other', 2, 1, 0),
       ('wxid_other', 0, '私聊最后一句', 800, 800, 'wxid_test', 1, 1, 0)`,
  ]);
  makePlainDb(join(cacheDir, "contact/contact.db"), [
    "create table contact(username text, remark text, nick_name text, alias text)",
    `insert into contact values ('100@chatroom','','测试群',''),('wxid_other','阿Other','昵称Other','')`,
  ]);
  makePlainDb(join(cacheDir, "message/message_0.db"), [
    "create table Name2Id(user_name text primary key, is_session integer)",
    `insert into Name2Id values ('wxid_test',1),('wxid_other',0)`,
    `create table "${groupTable}"(
       local_id integer primary key autoincrement, local_type integer, real_sender_id integer,
       create_time integer, message_content blob, WCDB_CT_message_content integer)`,
    `insert into "${groupTable}" values
       (1, 1, 2, 900, 'wxid_other:
群里第一句', 0),
       (2, 1, 1, 901, 'wxid_test:
我回一句', 0)`,
  ]);

  const iso = new Date().toISOString();
  const dbs = {};
  for (const rel of RELS) {
    dbs[rel] = { ...stats[rel], pages: 2, decryptedAt: iso };
  }
  writeFileSync(
    join(cacheDir, "_meta.json"),
    JSON.stringify({
      version: 1,
      dbDir,
      account,
      updatedAt: iso,
      lastDecryptMs: 2,
      dbs,
    }),
  );
}

function setupSource() {
  const root = makeTempDir("mimicd-source-");
  const accountDir = join(root, "wxid_test_abcd");
  const dbDir = join(accountDir, "db_storage");
  const keysFile = join(root, "pc-keys.json");
  const cacheDir = join(root, "pc-cache");
  const entries = {};
  const stats = {};
  for (const rel of RELS) {
    const made = makeFakeSourceDb(dbDir, rel);
    entries[rel] = { key: randomBytes(32), salt: made.salt };
    const st = statSync(made.path);
    stats[rel] = { srcSize: st.size, srcMtimeMs: st.mtimeMs, walSize: 0, walMtimeMs: 0 };
  }
  return { root, dbDir, keysFile, cacheDir, entries, stats, account: "wxid_test" };
}

test("pc/source：health 成功路径（缓存密钥 + 镜像复用）并能读会话/消息", async () => {
  const env = setupSource();
  writeKeysFile(env.keysFile, env.dbDir, env.entries);
  writeMirror(env.cacheDir, env.dbDir, env.account, env.stats);

  const src = createPcSource({
    mode: "pc",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
  });
  const before = statSync(join(env.cacheDir, "session/session.db")).mtimeMs;
  const health = await src.health();
  assert.equal(health.ok, true, health.reason);
  assert.equal(health.account, "wxid_test");
  assert.equal(health.dataDir, env.dbDir);
  assert.ok(health.lastOkAt > 0);
  assert.equal(typeof health.decryptMs, "number");

  // 源文件没变 → 镜像必须被复用（不能被重写）
  const after = statSync(join(env.cacheDir, "session/session.db")).mtimeMs;
  assert.equal(after, before, "源库没变时不应重解镜像");

  const chats = await src.listChats(10);
  assert.deepEqual(
    chats.map((c) => c.id),
    ["100@chatroom", "wxid_other"],
  );
  assert.equal(chats[0].name, "测试群");

  const group = chats[0];
  const read = await src.readChat(group, 10);
  assert.equal(read.reason, undefined, read.reason);
  assert.deepEqual(read.messages.map((m) => [m.text, m.from, m.sender]), [
    ["群里第一句", "other", "阿Other"],
    ["我回一句", "me", undefined],
  ]);
  assert.equal(read.cursor, 2);
  assert.equal(src.lastFailure, undefined);
});

test("pc/source：找不到数据目录时 health 返回 ok=false + reason，不抛", async () => {
  const root = makeTempDir("mimicd-source-miss-");
  const src = createPcSource({
    mode: "pc",
    dataDir: join(root, "nope", "db_storage"),
    keysFile: join(root, "keys.json"),
    cacheDir: join(root, "cache"),
  });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /dataDir/);
  assert.deepEqual(await src.listChats(5), []);
  const read = await src.readChat({ id: "x" }, 5);
  assert.deepEqual(read.messages, []);
});

test("pc/source：没有密钥缓存且 hunter 失败 → health 明确报 hunter 错误", async () => {
  const env = setupSource();
  const src = createPcSource({
    mode: "pc",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    hunter: {
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      cwd: env.root,
      keyFile: join(env.root, "all_keys.json"),
    },
  });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /hunter 退出码 3/);
  assert.match(health.reason ?? "", /取密钥失败/);
  assert.deepEqual(await src.listChats(5), []);
});

test("pc/source：假 hunter 成功产出 all_keys.json → 走通取密钥 + 镜像复用", async () => {
  const env = setupSource();
  writeMirror(env.cacheDir, env.dbDir, env.account, env.stats);

  const huntDir = join(env.root, "hunter");
  mkdirSync(huntDir, { recursive: true });
  const script = join(huntDir, "fake-hunt.mjs");
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('all_keys.json', process.env.FAKE_KEYS_JSON ?? '{}', 'utf8');",
      "process.exit(0);",
    ].join("\n"),
  );
  const keysJson = {};
  for (const rel of RELS) {
    keysJson[rel] = { enc_key: env.entries[rel].key.toString("hex"), salt: env.entries[rel].salt.toString("hex") };
  }

  const src = createPcSource({
    mode: "pc",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    hunter: {
      command: process.execPath,
      args: [script],
      cwd: huntDir,
      keyFile: join(huntDir, "all_keys.json"),
      env: { FAKE_KEYS_JSON: JSON.stringify(keysJson) },
    },
  });
  const health = await src.health();
  assert.equal(health.ok, true, health.reason);

  // 缓存文件应被写出来，且带着当前库的真实 salt
  const cache = JSON.parse(readFileSync(env.keysFile, "utf8"));
  assert.equal(cache.dataDir, env.dbDir);
  for (const rel of RELS) {
    assert.equal(cache.dbs[rel].salt, env.entries[rel].salt.toString("hex"));
  }
  assert.equal((await src.listChats(5)).length, 2);
});

test("pc/source：salt 变了旧缓存失效 → 继续用旧缓存就是错的，必须重新 hunt", async () => {
  const env = setupSource();
  writeKeysFile(env.keysFile, env.dbDir, env.entries);
  writeMirror(env.cacheDir, env.dbDir, env.account, env.stats);

  // 换掉某个库的 salt（模拟微信换库/升级）
  const target = join(env.dbDir, "message/message_0.db");
  const fresh = makeFakeSourceDb(env.dbDir, "message/message_0.db");
  assert.notDeepEqual(fresh.salt, env.entries["message/message_0.db"].salt);

  const src = createPcSource({
    mode: "pc",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    hunter: {
      command: process.execPath,
      args: ["-e", "process.exit(5)"],
      cwd: env.root,
      keyFile: join(env.root, "all_keys.json"),
    },
  });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /取密钥失败/);
  assert.match(health.reason ?? "", /hunter 退出码 5/);
  // 缓存里不该留下错 salt 的条目（写缓存只在 hunt 成功后）
  const cache = JSON.parse(readFileSync(env.keysFile, "utf8"));
  assert.equal(cache.dbs["message/message_0.db"].salt, env.entries["message/message_0.db"].salt.toString("hex"));
  assert.ok(target);
});

test("pc/source：mode=ocr 时 health 直接 false，不碰微信目录", async () => {
  const env = setupSource();
  const src = createPcSource({ mode: "ocr", dataDir: env.dbDir, cacheDir: env.cacheDir });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /mode=ocr/);
});

test("pc/discover：账号目录名剥后缀 + ini 路径支持 GBK", () => {
  assert.equal(accountFromDirName("wxid_alice_08d3"), "wxid_alice");
  assert.equal(accountFromDirName("wxid_bob_6f1c"), "wxid_bob");
  assert.equal(accountFromDirName("wxid_plain"), "wxid_plain");

  const gbk = Buffer.concat([
    Buffer.from("D:\\", "ascii"),
    Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), // GBK「测试」
    Buffer.from("\r\n", "ascii"),
  ]);
  assert.equal(decodeIniPath(gbk), "D:\\测试");
  assert.equal(decodeIniPath(Buffer.from("\uFEFF\"D:\\wx\"\r\n")), "D:\\wx");
  assert.equal(decodeIniPath(Buffer.from("", "ascii")), "");
});
test("pc/source：密钥过期（page1 HMAC 失败）会自动重新 hunt 一次；仍失败则明确报错", async () => {
  const env = setupSource();
  // 缓存里的 salt 与源库对得上，但 key 是错的 → 解密时第 1 页 HMAC 必失败
  writeKeysFile(env.keysFile, env.dbDir, env.entries);
  // 镜像目录故意留空，逼 ensureMirror 真去解密
  const src = createPcSource({
    mode: "pc",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    hunter: {
      command: process.execPath,
      args: ["-e", "process.exit(9)"],
      cwd: env.root,
      keyFile: join(env.root, "all_keys.json"),
    },
  });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /HMAC/);
  assert.match(health.reason ?? "", /重新获取失败/);
  assert.match(health.reason ?? "", /hunter 退出码 9/);
});

test("pc/source：PC 登录的账号不是手机那个号 → health 拒绝（读到的是别人的聊天）", async () => {
  const env = setupSource();
  writeKeysFile(env.keysFile, env.dbDir, env.entries);
  writeMirror(env.cacheDir, env.dbDir, env.account, env.stats);

  // 手机是 wxid_bob，PC 这台上登的是 wxid_test —— 必须判不可用
  const src = createPcSource({
    mode: "auto",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    expectAccount: "wxid_bob",
  });
  const health = await src.health();
  assert.equal(health.ok, false);
  assert.match(health.reason ?? "", /wxid_test/);
  assert.match(health.reason ?? "", /不是手机那个号/);
  assert.equal(health.account, "wxid_test");
  assert.deepEqual(await src.listChats(5), []);
});

test("pc/source：expectAccount 对上（含目录后缀剥离）时照常工作", async () => {
  const env = setupSource();
  writeKeysFile(env.keysFile, env.dbDir, env.entries);
  writeMirror(env.cacheDir, env.dbDir, env.account, env.stats);

  const src = createPcSource({
    mode: "auto",
    dataDir: env.dbDir,
    keysFile: env.keysFile,
    cacheDir: env.cacheDir,
    expectAccount: "wxid_test",
  });
  const health = await src.health();
  assert.equal(health.ok, true, health.reason);
});
