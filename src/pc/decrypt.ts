/**
 * SQLCipher 4 → 标准 SQLite 镜像（Node 原生，不再依赖 Python 做常规解密）。
 *
 * 微信 4.x / WCDB 参数（vendor 实测）：AES-256-CBC，page 4096，reserve 80
 * （数据后 16 字节 IV + 尾部 64 字节 HMAC），每库一把 32 字节原始密钥 + 16 字节 salt。
 *
 * 页布局：
 *   第 1 页  [salt 16][密文 4000][IV 16 @4016][HMAC 64]
 *   其他页   [密文 4016][IV 16 @4016][HMAC 64]
 * 解密后：第 1 页前 16 字节换成标准头 `SQLite format 3\0`，每页尾部补 80 个 0。
 *
 * 还差一步就会「新消息读不到」：微信空闲时会把新页先写进 `-wal`。所以解密完主文件
 * 必须按 SQLite 读端语义把 WAL 里已提交的页盖上去（只接受同代 salt、校验和连续、
 * 止于最后一个 commit 帧），并按 commit 的 dbsize 截断。
 *
 * 输出到 `data/pc-cache/<db 相对路径>`；源 db 或 -wal 的 mtime/size 没变就复用，
 * 变了先写 `.tmp` 再 rename，读端永远看不到半截文件。
 */

import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createDecipheriv, createHmac, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { dirname, join, resolve } from "node:path";

export const PAGE_SZ = 4096;
export const KEY_SZ = 32;
export const SALT_SZ = 16;
export const IV_SZ = 16;
export const HMAC_SZ = 64;
export const RESERVE_SZ = IV_SZ + HMAC_SZ; // 80
export const SQLITE_HDR = Buffer.from("SQLite format 3\0", "latin1");

/** 默认要镜像的库（相对 db_storage） */
export const DEFAULT_MIRROR_DBS = [
  "session/session.db",
  "contact/contact.db",
  "message/message_0.db",
  "message/message_1.db",
];

export interface DecryptResult {
  ok: boolean;
  reason?: string;
  pages?: number;
  bytes?: number;
}

/** mac_key = PBKDF2-HMAC-SHA512(enc_key, salt XOR 0x3a, 2 轮, 32 字节) */
export function deriveMacKey(encKey: Buffer, salt: Buffer): Buffer {
  const macSalt = Buffer.alloc(salt.length);
  for (let i = 0; i < salt.length; i++) macSalt[i] = salt[i]! ^ 0x3a;
  return pbkdf2Sync(encKey, macSalt, 2, KEY_SZ, "sha512");
}

/** 第 1 页 HMAC：digest = HMAC-SHA512(mac_key, page1[16 : 4032]) + LE uint32(1) */
export function page1HmacOk(encKey: Buffer, page1: Buffer): boolean {
  if (encKey.length !== KEY_SZ || page1.length < PAGE_SZ) return false;
  const salt = page1.subarray(0, SALT_SZ);
  const macKey = deriveMacKey(encKey, salt);
  const h = createHmac("sha512", macKey);
  h.update(page1.subarray(SALT_SZ, PAGE_SZ - RESERVE_SZ + IV_SZ));
  const pg = Buffer.alloc(4);
  pg.writeUInt32LE(1, 0);
  h.update(pg);
  const stored = page1.subarray(PAGE_SZ - HMAC_SZ, PAGE_SZ);
  const digest = h.digest();
  return digest.length === stored.length && timingSafeEqual(digest, stored);
}

/** 解密一页 → 4096 字节标准 SQLite 页 */
export function decryptPage(encKey: Buffer, page: Buffer, pgno: number): Buffer {
  const iv = page.subarray(PAGE_SZ - RESERVE_SZ, PAGE_SZ - RESERVE_SZ + IV_SZ);
  const decipher = createDecipheriv("aes-256-cbc", encKey, iv);
  decipher.setAutoPadding(false);
  const enc =
    pgno === 1
      ? page.subarray(SALT_SZ, PAGE_SZ - RESERVE_SZ)
      : page.subarray(0, PAGE_SZ - RESERVE_SZ);
  const head = decipher.update(enc);
  const tail = decipher.final();
  const body = tail.length > 0 ? Buffer.concat([head, tail]) : head;
  const out = Buffer.alloc(PAGE_SZ);
  if (pgno === 1) {
    SQLITE_HDR.copy(out, 0);
    body.copy(out, SALT_SZ);
  } else {
    body.copy(out, 0);
  }
  return out;
}

function keyFromHex(hex: string): Buffer | null {
  if (typeof hex !== "string" || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Buffer.from(hex, "hex");
}

/** 把加密库整个解到 outPath（不含 WAL） */
export function decryptDatabase(srcPath: string, outPath: string, keyHex: string): DecryptResult {
  const encKey = keyFromHex(keyHex);
  if (!encKey) return { ok: false, reason: "enc_key 不是 32 字节 hex" };
  let size: number;
  try {
    size = statSync(srcPath).size;
  } catch (err) {
    return { ok: false, reason: `读不到源库: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (size < PAGE_SZ) return { ok: false, reason: `源库太小（${size} 字节）` };
  const totalPages = Math.ceil(size / PAGE_SZ);

  let fdIn = -1;
  let fdOut = -1;
  const tmpOut = outPath;
  try {
    fdIn = openSync(srcPath, "r");

    // 先验第 1 页 HMAC：key 不对立刻停，别白解 600MB
    const page1 = Buffer.alloc(PAGE_SZ);
    const n1 = readSync(fdIn, page1, 0, PAGE_SZ, 0);
    if (n1 < PAGE_SZ) return { ok: false, reason: "第 1 页读不全" };
    if (!page1HmacOk(encKey, page1)) {
      return {
        ok: false,
        reason: `page1 HMAC 校验失败（key 不对或库已变化，salt=${page1.subarray(0, 16).toString("hex")}）`,
      };
    }

    mkdirSync(dirname(tmpOut), { recursive: true });
    fdOut = openSync(tmpOut, "w");

    const CHUNK_PAGES = 1024; // 4MB 一读
    const inBuf = Buffer.allocUnsafe(CHUNK_PAGES * PAGE_SZ);
    const outBuf = Buffer.allocUnsafe(CHUNK_PAGES * PAGE_SZ);
    let outFill = 0;
    let srcOff = 0;
    let pgno = 1;
    const padded = Buffer.alloc(PAGE_SZ);

    while (srcOff < size) {
      const want = Math.min(inBuf.length, size - srcOff);
      const got = readSync(fdIn, inBuf, 0, want, srcOff);
      if (got <= 0) break;
      srcOff += got;
      let off = 0;
      while (off < got && pgno <= totalPages) {
        const len = Math.min(PAGE_SZ, got - off);
        let page: Buffer;
        if (len === PAGE_SZ) {
          page = inBuf.subarray(off, off + PAGE_SZ);
        } else {
          inBuf.copy(padded, 0, off, off + len);
          padded.fill(0, len);
          page = padded;
        }
        const dec = decryptPage(encKey, page, pgno);
        if (outFill + PAGE_SZ > outBuf.length) {
          writeSync(fdOut, outBuf, 0, outFill);
          outFill = 0;
        }
        dec.copy(outBuf, outFill);
        outFill += PAGE_SZ;
        pgno++;
        off += len;
      }
    }
    if (outFill > 0) writeSync(fdOut, outBuf, 0, outFill);
    return { ok: true, pages: totalPages, bytes: totalPages * PAGE_SZ };
  } catch (err) {
    return { ok: false, reason: `解密失败: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (fdIn >= 0) {
      try {
        closeSync(fdIn);
      } catch {
        /* ignore */
      }
    }
    if (fdOut >= 0) {
      try {
        closeSync(fdOut);
      } catch {
        /* ignore */
      }
    }
  }
}

/** SQLite WAL 校验和（两个 32 位累加器），端序由 magic 的最低位决定 */
export function walChecksum(s1: number, s2: number, data: Buffer, bigEndian: boolean): [number, number] {
  let a = s1 >>> 0;
  let b = s2 >>> 0;
  // 每 8 字节取两个 word：a += w1 + b; b += w2 + a
  for (let i = 0; i + 8 <= data.length; i += 8) {
    const w1 = bigEndian ? data.readUInt32BE(i) : data.readUInt32LE(i);
    const w2 = bigEndian ? data.readUInt32BE(i + 4) : data.readUInt32LE(i + 4);
    a = (a + w1 + b) >>> 0;
    b = (b + w2 + a) >>> 0;
  }
  return [a, b];
}

export interface WalMergeResult {
  ok: boolean;
  /** 实际盖上去的页数 */
  frames: number;
  /** 提交后的库大小（页数） */
  commitPages?: number;
  /** 没合并时的原因（不算致命） */
  skipped?: string;
  reason?: string;
}

/**
 * 把 `-wal` 里已提交的帧解密后盖到镜像上，并按 commit 的 dbsize 截断。
 * 与 vendor `decrypt.py::merge_wal` 同语义：同代 salt + 校验和连续 + 止于最后 commit。
 */
export function mergeWal(walPath: string, mirrorPath: string, keyHex: string): WalMergeResult {
  const encKey = keyFromHex(keyHex);
  if (!encKey) return { ok: false, frames: 0, reason: "enc_key 不是 32 字节 hex" };
  if (!existsSync(walPath)) return { ok: true, frames: 0, skipped: "没有 -wal" };
  let wal: Buffer;
  try {
    wal = readFileSync(walPath);
  } catch (err) {
    return { ok: false, frames: 0, reason: `读不到 WAL: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (wal.length < 32 + 24 + PAGE_SZ) return { ok: true, frames: 0, skipped: "WAL 太小" };

  const magic = wal.readUInt32BE(0);
  const pageSz = wal.readUInt32BE(8);
  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  const hc1 = wal.readUInt32BE(24);
  const hc2 = wal.readUInt32BE(28);
  const bigEndian = (magic & 1) === 1;
  if (pageSz !== PAGE_SZ) return { ok: true, frames: 0, skipped: `WAL 页大小 ${pageSz} != ${PAGE_SZ}` };
  const [c1, c2] = walChecksum(0, 0, wal.subarray(0, 24), bigEndian);
  if (c1 !== hc1 || c2 !== hc2) return { ok: true, frames: 0, skipped: "WAL 头校验和不符" };

  const frames = new Map<number, Buffer>();
  let pending: Array<[number, Buffer]> = [];
  let commitPages = 0;
  let s1 = hc1;
  let s2 = hc2;
  let off = 32;
  while (off + 24 + PAGE_SZ <= wal.length) {
    const pgno = wal.readUInt32BE(off);
    const dbsz = wal.readUInt32BE(off + 4);
    const fs1 = wal.readUInt32BE(off + 8);
    const fs2 = wal.readUInt32BE(off + 12);
    const fc1 = wal.readUInt32BE(off + 16);
    const fc2 = wal.readUInt32BE(off + 20);
    if (fs1 !== salt1 || fs2 !== salt2) break; // 上一代残留帧
    const page = wal.subarray(off + 24, off + 24 + PAGE_SZ);
    [s1, s2] = walChecksum(s1, s2, wal.subarray(off, off + 8), bigEndian);
    [s1, s2] = walChecksum(s1, s2, page, bigEndian);
    if (s1 !== fc1 || s2 !== fc2) break; // 撕裂/损坏的尾部
    if (pgno > 0) pending.push([pgno, page]);
    if (dbsz > 0) {
      for (const [p, pg] of pending) frames.set(p, pg);
      commitPages = dbsz;
      pending = [];
    }
    off += 24 + PAGE_SZ;
  }

  if (frames.size === 0) return { ok: true, frames: 0, skipped: "没有已提交的 WAL 帧" };

  let fd = -1;
  try {
    fd = openSync(mirrorPath, "r+");
    const decrypted = new Map<number, Buffer>();
    for (const [pgno, page] of frames) decrypted.set(pgno, decryptPage(encKey, page, pgno));
    for (const [pgno, buf] of decrypted) {
      writeSync(fd, buf, 0, PAGE_SZ, (pgno - 1) * PAGE_SZ);
    }
    if (commitPages > 0) ftruncateSync(fd, commitPages * PAGE_SZ);
    return { ok: true, frames: frames.size, commitPages: commitPages || undefined };
  } catch (err) {
    return { ok: false, frames: 0, reason: `合并 WAL 失败: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export interface MirrorDbState {
  srcSize: number;
  srcMtimeMs: number;
  walSize: number;
  walMtimeMs: number;
  pages: number;
  decryptedAt: string;
  walFrames?: number;
}

export interface MirrorMeta {
  version: 1;
  dbDir: string;
  account?: string;
  updatedAt: string;
  lastDecryptMs: number;
  dbs: Record<string, MirrorDbState>;
  warnings?: string[];
}

export interface MirrorOptions {
  dbDir: string;
  cacheDir: string;
  /** rel → key */
  keys: Record<string, { key: string; salt: string }>;
  dbs?: string[];
  account?: string;
  /** 允许镜像落后多久；0/未给 = 源文件一变就重解 */
  staleMs?: number;
  force?: boolean;
  /** 只有 session/contact 解不出来才算整体失败；message 缺失记 warning */
  logger?: (msg: string) => void;
}

export interface MirrorResult {
  ok: boolean;
  reason?: string;
  cacheDir: string;
  meta: MirrorMeta;
  decrypted: string[];
  reused: string[];
  skipped: string[];
  decryptMs: number;
  warnings: string[];
}

export const MIRROR_META_FILE = "_meta.json";

function statOrZero(path: string): { size: number; mtimeMs: number } {
  try {
    const st = statSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { size: 0, mtimeMs: 0 };
  }
}

export function readMirrorMeta(cacheDir: string): MirrorMeta | null {
  try {
    const raw = readFileSync(join(cacheDir, MIRROR_META_FILE), "utf8");
    const meta = JSON.parse(raw) as MirrorMeta;
    if (!meta || meta.version !== 1 || !meta.dbs) return null;
    return meta;
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  replaceFile(tmp, path);
}

/** 镜像被 SQLite 只读打开过会留下 -wal/-shm；换库前要清掉，免得新库配上旧 WAL */
function removeSidecars(mirrorPath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      if (existsSync(mirrorPath + suffix)) unlinkSync(mirrorPath + suffix);
    } catch {
      /* 被占用就留给下次/由 SQLite 自己判代 */
    }
  }
}

/** rename 覆盖；Windows 上目标被占用时先删再试一次 */
function replaceFile(tmp: string, dest: string): void {
  try {
    renameSync(tmp, dest);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EEXIST" && code !== "EACCES") throw err;
  }
  try {
    unlinkSync(dest);
  } catch {
    /* 目标不存在也无所谓 */
  }
  renameSync(tmp, dest);
}

/**
 * 确保镜像目录是最新的。返回整体 ok；中途单个库失败会记进警告。
 */
export function ensureMirror(opts: MirrorOptions): MirrorResult {
  const started = Date.now();
  const dbDir = resolve(opts.dbDir);
  const cacheDir = resolve(opts.cacheDir);
  const rels = opts.dbs ?? DEFAULT_MIRROR_DBS;
  const staleMs = opts.staleMs ?? 0;
  const warnings: string[] = [];
  const decrypted: string[] = [];
  const reused: string[] = [];
  const skipped: string[] = [];
  const prev = readMirrorMeta(cacheDir);

  const meta: MirrorMeta = {
    version: 1,
    dbDir,
    account: opts.account,
    updatedAt: new Date().toISOString(),
    lastDecryptMs: 0,
    dbs: {},
    warnings,
  };
  let ok = true;
  let reason: string | undefined;

  for (const rawRel of rels) {
    const rel = rawRel.replace(/\\/g, "/");
    const src = join(dbDir, rel);
    const wal = `${src}-wal`;
    const mirror = join(cacheDir, rel);
    const s = statOrZero(src);
    const w = statOrZero(wal);
    const key = opts.keys[rel];

    if (!key) {
      skipped.push(rel);
      warnings.push(`${rel}: 没有密钥，跳过`);
      if (rel.startsWith("session/") || rel.startsWith("contact/")) {
        ok = false;
        reason = `关键库缺少密钥: ${rel}`;
      }
      continue;
    }
    if (s.size === 0) {
      skipped.push(rel);
      warnings.push(`${rel}: 源库不存在或为空`);
      if (rel.startsWith("session/") || rel.startsWith("contact/")) {
        ok = false;
        reason = `关键库不存在: ${src}`;
      }
      continue;
    }

    const old = prev?.dbs[rel];
    const unchanged =
      !!old &&
      old.srcSize === s.size &&
      old.srcMtimeMs === s.mtimeMs &&
      old.walSize === w.size &&
      old.walMtimeMs === w.mtimeMs &&
      existsSync(mirror);
    const ageMs = old ? Date.now() - Date.parse(old.decryptedAt) : Number.POSITIVE_INFINITY;
    const tolerateStale = !unchanged && staleMs > 0 && ageMs < staleMs && existsSync(mirror);

    if (!opts.force && (unchanged || tolerateStale)) {
      reused.push(rel);
      if (old) meta.dbs[rel] = old;
      continue;
    }

    const tmp = `${mirror}.tmp-${process.pid}-${Date.now()}`;
    try {
      const res = decryptDatabase(src, tmp, key.key);
      if (!res.ok) {
        throw new Error(res.reason ?? "解密失败");
      }
      let walFrames: number | undefined;
      if (w.size > 0) {
        const merged = mergeWal(wal, tmp, key.key);
        if (merged.ok) {
          walFrames = merged.frames;
          if (merged.skipped) warnings.push(`${rel}: WAL ${merged.skipped}`);
        } else {
          warnings.push(`${rel}: ${merged.reason ?? "WAL 合并失败"}（新消息可能缺）`);
        }
      }
      removeSidecars(mirror);
      replaceFile(tmp, mirror);
      decrypted.push(rel);
      meta.dbs[rel] = {
        srcSize: s.size,
        srcMtimeMs: s.mtimeMs,
        walSize: w.size,
        walMtimeMs: w.mtimeMs,
        pages: res.pages ?? Math.ceil(s.size / PAGE_SZ),
        decryptedAt: new Date().toISOString(),
        walFrames,
      };
      opts.logger?.(`[pc] 解密 ${rel} (${res.pages} 页, WAL ${walFrames ?? 0} 帧)`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      warnings.push(`${rel}: ${why}`);
      skipped.push(rel);
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      if (rel.startsWith("session/") || rel.startsWith("contact/")) {
        ok = false;
        reason = `${rel}: ${why}`;
      }
    }
  }

  const decryptMs = Date.now() - started;
  meta.lastDecryptMs = decryptMs;
  if (warnings.length === 0) delete meta.warnings;
  try {
    writeJsonAtomic(join(cacheDir, MIRROR_META_FILE), meta);
  } catch (err) {
    warnings.push(`_meta.json 写入失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    ok,
    reason,
    cacheDir,
    meta,
    decrypted,
    reused,
    skipped,
    decryptMs,
    warnings,
  };
}