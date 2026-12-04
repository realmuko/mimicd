/**
 * SQLCipher 解密：用独立实现的加密器做往返对照 + HMAC 拒绝错 key + WAL 合并。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  PAGE_SZ,
  RESERVE_SZ,
  SQLITE_HDR,
  decryptDatabase,
  mergeWal,
  page1HmacOk,
} from "../src/pc/decrypt.ts";
import {
  buildWal,
  encryptDb,
  encryptPage,
  makePlainDb,
  makeSyntheticEncryptedDb,
  makeTempDir,
  syntheticPages,
  zeroReserve,
} from "./pc-fixtures.mjs";

function zeroTail(buf) {
  const out = Buffer.from(buf);
  out.fill(0, PAGE_SZ - RESERVE_SZ);
  return out;
}

test("pc/decrypt：合成页往返逐字节还原，第 1 页换成标准 SQLite 头", () => {
  const dir = makeTempDir();
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const pages = syntheticPages(3);
  const src = join(dir, "synthetic.db");
  makeSyntheticEncryptedDb(src, pages, key, salt);

  const out = join(dir, "mirror.db");
  const res = decryptDatabase(src, out, key.toString("hex"));
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.pages, 3);

  const got = readFileSync(out);
  assert.equal(got.length, 3 * PAGE_SZ);

  const expectedPage1 = Buffer.concat([
    SQLITE_HDR,
    zeroTail(pages[0]).subarray(16, PAGE_SZ - RESERVE_SZ),
    Buffer.alloc(RESERVE_SZ),
  ]);
  assert.deepEqual(got.subarray(0, PAGE_SZ), expectedPage1, "第 1 页应是 标准头 + 明文 + 80 个 0");
  assert.deepEqual(got.subarray(PAGE_SZ, 2 * PAGE_SZ), zeroTail(pages[1]));
  assert.deepEqual(got.subarray(2 * PAGE_SZ), zeroTail(pages[2]));
});

test("pc/decrypt：错误 key 被第 1 页 HMAC 拒绝（不会白解整库）", () => {
  const dir = makeTempDir();
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const src = join(dir, "db1.db");
  makeSyntheticEncryptedDb(src, syntheticPages(2), key, salt);

  const res = decryptDatabase(src, join(dir, "out.db"), randomBytes(32).toString("hex"));
  assert.equal(res.ok, false);
  assert.match(res.reason ?? "", /HMAC/);

  const badHex = decryptDatabase(src, join(dir, "out2.db"), "zz");
  assert.equal(badHex.ok, false);
  assert.match(badHex.reason ?? "", /hex/);
});

test("pc/decrypt：page1HmacOk 只认对得上的 key", () => {
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const page1 = Buffer.alloc(PAGE_SZ, 0x5a);
  // 手工拼一个合法第 1 页：salt + 密文 + IV + HMAC
  const enc = encryptPage(key, salt, zeroTail(page1), 1);
  assert.equal(page1HmacOk(key, enc), true);
  assert.equal(page1HmacOk(randomBytes(32), enc), false);
  assert.equal(page1HmacOk(key, enc.subarray(0, 100)), false);
});

test("pc/decrypt：真实 SQLite 明文库加密后解密，镜像仍是可查的库", () => {
  // 用不带 reserve 的普通 SQLite 库验证「解密链路不影响前 4016 字节」；
  // 尾部 80 字节按 SQLCipher 语义补 0（真实库里这部分本来就是保留区）。
  const dir = makeTempDir();
  const plain = join(dir, "plain.db");
  makePlainDb(plain, [
    "create table t(id integer primary key, name text)",
    "insert into t(name) values ('张三'), ('李四')",
  ]);
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const src = join(dir, "enc.db");
  encryptDb(plain, src, key, salt);

  const before = readFileSync(plain);
  const out = join(dir, "mirror.db");
  const res = decryptDatabase(src, out, key.toString("hex"));
  assert.equal(res.ok, true, res.reason);

  const after = readFileSync(out);
  assert.equal(after.length, before.length);
  // 除每页尾部 80 字节外逐字节一致；第 1 页前 16 字节是标准头
  const pages = Math.ceil(before.length / PAGE_SZ);
  for (let i = 0; i < pages; i++) {
    const a = before.subarray(i * PAGE_SZ, (i + 1) * PAGE_SZ);
    const b = after.subarray(i * PAGE_SZ, (i + 1) * PAGE_SZ);
    if (i === 0) assert.deepEqual(b.subarray(0, 16), SQLITE_HDR);
    const lo = i === 0 ? 16 : 0;
    assert.deepEqual(b.subarray(lo, PAGE_SZ - RESERVE_SZ), a.subarray(lo, PAGE_SZ - RESERVE_SZ));
  }
});

test("pc/decrypt：WAL 合并覆盖新页并按 commit dbsize 截断", () => {
  const dir = makeTempDir();
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const pages = syntheticPages(3);
  const src = join(dir, "db.db");
  makeSyntheticEncryptedDb(src, pages, key, salt);
  const mirror = join(dir, "mirror.db");
  assert.equal(decryptDatabase(src, mirror, key.toString("hex")).ok, true);
  assert.equal(statSync(mirror).size, 3 * PAGE_SZ);

  const newer = Buffer.alloc(PAGE_SZ, 0xa7);
  newer.writeUInt32LE(0xc0ffee, 0);
  newer.fill(0, PAGE_SZ - RESERVE_SZ);
  const wal = `${src}-wal`;
  buildWal(wal, {
    key,
    salt,
    frames: [
      { pgno: 3, dbsz: 0, page: Buffer.alloc(PAGE_SZ, 0x11) },
      { pgno: 2, dbsz: 2, page: newer },
    ],
  });

  const merged = mergeWal(wal, mirror, key.toString("hex"));
  assert.equal(merged.ok, true, merged.reason);
  // 两帧都进了 pending，最后一个 commit 帧把它们一起落盘（page3 随后被截掉）
  assert.equal(merged.frames, 2);
  assert.equal(merged.commitPages, 2);

  const out = readFileSync(mirror);
  assert.equal(out.length, 2 * PAGE_SZ, "应按 commit dbsize 截到 2 页");
  assert.deepEqual(out.subarray(PAGE_SZ, 2 * PAGE_SZ), zeroTail(newer));
  // 第 1 页没被 WAL 动过
  assert.deepEqual(out.subarray(0, 16), SQLITE_HDR);
});

test("pc/decrypt：WAL 校验和坏了就整段跳过，镜像保持上一版", () => {
  const dir = makeTempDir();
  const key = randomBytes(32);
  const salt = randomBytes(16);
  const src = join(dir, "db.db");
  makeSyntheticEncryptedDb(src, syntheticPages(2), key, salt);
  const mirror = join(dir, "mirror.db");
  assert.equal(decryptDatabase(src, mirror, key.toString("hex")).ok, true);
  const before = readFileSync(mirror);

  const wal = `${src}-wal`;
  const newer = Buffer.alloc(PAGE_SZ, 0x22);
  newer.fill(0, PAGE_SZ - RESERVE_SZ);
  buildWal(wal, { key, salt, frames: [{ pgno: 2, dbsz: 2, page: newer }], corrupt: true });
  const merged = mergeWal(wal, mirror, key.toString("hex"));
  assert.equal(merged.ok, true);
  assert.equal(merged.frames, 0, "撕裂帧不能被接受");
  assert.match(merged.skipped ?? "", /没有已提交/);
  assert.deepEqual(readFileSync(mirror), before);
});

test("pc/decrypt：没有 -wal 时合并是空操作", () => {
  const dir = makeTempDir();
  const mirror = join(dir, "mirror.db");
  writeFileSync(mirror, Buffer.alloc(PAGE_SZ));
  const res = mergeWal(join(dir, "nope.db-wal"), mirror, "00".repeat(32));
  assert.equal(res.ok, true);
  assert.equal(res.frames, 0);
  assert.match(res.skipped ?? "", /没有 -wal/);
});

test("pc/decrypt：源库太小直接给 reason，不抛", () => {
  const dir = makeTempDir();
  const src = join(dir, "tiny.db");
  writeFileSync(src, Buffer.alloc(10));
  const res = decryptDatabase(src, join(dir, "o.db"), "00".repeat(32));
  assert.equal(res.ok, false);
  assert.match(res.reason ?? "", /太小/);
});