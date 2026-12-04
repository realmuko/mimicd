/**
 * PC 数据源测试夹具（不算测试文件，node --test 不会单独跑它）。
 *
 * 这里自己实现一遍 SQLCipher 页加密 / WAL 帧构造，**不复用 src/pc/decrypt.ts 的代码**，
 * 这样「解密往返」才是真的独立对照，而不是实现自己证明自己。
 */

import { createCipheriv, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PAGE_SZ = 4096;
export const RESERVE_SZ = 80;

export function makeTempDir(prefix = "mimicd-pc-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 用 node:sqlite 建一个明文库（默认 4096 页） */
export function makePlainDb(file, statements = [], opts = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA page_size = ${opts.pageSize ?? PAGE_SZ}`);
    for (const sql of statements) db.exec(sql);
  } finally {
    db.close();
  }
  return file;
}

/** 读库文件并按页切 */
export function readPages(path) {
  const buf = readFileSync(path);
  const pages = [];
  for (let off = 0; off < buf.length; off += PAGE_SZ) {
    const page = Buffer.alloc(PAGE_SZ);
    buf.copy(page, 0, off, Math.min(off + PAGE_SZ, buf.length));
    pages.push(page);
  }
  return pages;
}

/** 模拟 SQLCipher 的 reserve=80：每页最后 80 字节不参与加密（明文里通常也是空闲） */
export function zeroReserve(page) {
  const out = Buffer.from(page);
  out.fill(0, PAGE_SZ - RESERVE_SZ);
  return out;
}

export function deriveMacKey(encKey, salt) {
  const macSalt = Buffer.alloc(salt.length);
  for (let i = 0; i < salt.length; i++) macSalt[i] = salt[i] ^ 0x3a;
  return pbkdf2Sync(encKey, macSalt, 2, 32, "sha512");
}

/** 按 SQLCipher 4 页格式加密一页 */
export function encryptPage(encKey, salt, plainPage, pgno, iv = randomBytes(16)) {
  const input =
    pgno === 1 ? plainPage.subarray(16, PAGE_SZ - RESERVE_SZ) : plainPage.subarray(0, PAGE_SZ - RESERVE_SZ);
  const cipher = createCipheriv("aes-256-cbc", encKey, iv);
  cipher.setAutoPadding(false);
  const body = Buffer.concat([cipher.update(input), cipher.final()]);

  const out = Buffer.alloc(PAGE_SZ);
  let off = 0;
  if (pgno === 1) {
    salt.copy(out, 0);
    off = 16;
  }
  body.copy(out, off);
  iv.copy(out, PAGE_SZ - RESERVE_SZ);

  const h = createHmac("sha512", deriveMacKey(encKey, salt));
  h.update(out.subarray(pgno === 1 ? 16 : 0, PAGE_SZ - RESERVE_SZ + 16));
  const pg = Buffer.alloc(4);
  pg.writeUInt32LE(pgno);
  h.update(pg);
  h.digest().copy(out, PAGE_SZ - 64);
  return out;
}

/**
 * 把明文库加密成 SQLCipher 库。
 * 注意：明文页最后 80 字节会先被清零（真实 SQLCipher 库这些字节本来就不给 SQLite 用）。
 */
export function encryptDb(plainPath, encPath, key, salt) {
  const pages = readPages(plainPath).map(zeroReserve);
  mkdirSync(dirname(encPath), { recursive: true });
  const out = Buffer.alloc(pages.length * PAGE_SZ);
  pages.forEach((page, i) => encryptPage(key, salt, page, i + 1).copy(out, i * PAGE_SZ));
  writeFileSync(encPath, out);
  return { size: out.length, pages: pages.length, key, salt };
}

/** WAL 校验和（独立实现，用于构造测试帧） */
export function walChecksum(s1, s2, data, bigEndian) {
  let a = s1 >>> 0;
  let b = s2 >>> 0;
  for (let i = 0; i + 8 <= data.length; i += 8) {
    const w1 = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    const w2 = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    a = (a + w1 + b) >>> 0;
    b = (b + w2 + a) >>> 0;
  }
  return [a, b];
}

/**
 * 造一个 WAL：frames = [{ pgno, page(明文 4096), dbsz }]
 * dbsz > 0 的帧是提交帧。校验和链从 WAL 头开始。
 */
export function buildWal(walPath, { key, salt, frames, salt1 = 0x11223344, salt2 = 0x55667788, corrupt = false }) {
  const magic = 0x377f0682; // 最后一位 0 → 小端校验和
  const header = Buffer.alloc(32);
  header.writeUInt32BE(magic, 0);
  header.writeUInt32BE(3007000, 4);
  header.writeUInt32BE(PAGE_SZ, 8);
  header.writeUInt32BE(0, 12);
  header.writeUInt32BE(salt1, 16);
  header.writeUInt32BE(salt2, 20);
  const [h1, h2] = walChecksum(0, 0, header.subarray(0, 24), false);
  header.writeUInt32BE(h1, 24);
  header.writeUInt32BE(h2, 28);

  let s1 = h1;
  let s2 = h2;
  const parts = [header];
  for (const frame of frames) {
    const encPage = encryptPage(key, salt, frame.page, frame.pgno);
    const fh = Buffer.alloc(24);
    fh.writeUInt32BE(frame.pgno, 0);
    fh.writeUInt32BE(frame.dbsz ?? 0, 4);
    fh.writeUInt32BE(salt1, 8);
    fh.writeUInt32BE(salt2, 12);
    [s1, s2] = walChecksum(s1, s2, fh.subarray(0, 8), false);
    [s1, s2] = walChecksum(s1, s2, encPage, false);
    if (corrupt) {
      // 把算出来的校验和改坏，模拟撕裂的尾部
      fh.writeUInt32BE((s1 ^ 0xdeadbeef) >>> 0, 16);
      fh.writeUInt32BE(s2, 20);
    } else {
      fh.writeUInt32BE(s1, 16);
      fh.writeUInt32BE(s2, 20);
    }
    parts.push(fh, encPage);
  }
  writeFileSync(walPath, Buffer.concat(parts));
  return walPath;
}

/** 造 N 页合成明文（页号填充，方便断言） */
export function syntheticPages(count) {
  const pages = [];
  for (let i = 1; i <= count; i++) {
    const p = Buffer.alloc(PAGE_SZ, i & 0xff);
    p.writeUInt32LE(i, 0);
    p.fill(0, PAGE_SZ - RESERVE_SZ);
    pages.push(p);
  }
  return pages;
}

/** 合成明文库：加密成 SQLCipher 库文件（不要求是合法 SQLite） */
export function makeSyntheticEncryptedDb(encPath, pages, key, salt) {
  mkdirSync(dirname(encPath), { recursive: true });
  const out = Buffer.alloc(pages.length * PAGE_SZ);
  pages.forEach((page, i) => encryptPage(key, salt, zeroReserve(page), i + 1).copy(out, i * PAGE_SZ));
  writeFileSync(encPath, out);
  return { size: out.length, pages: pages.length, key, salt };
}