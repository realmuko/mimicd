/**
 * 取每个 SQLCipher 库的密钥，并缓存到 `data/pc-keys.json`。
 *
 * 微信 4.x 每个库一把 32 字节原始密钥 + 库自带 16 字节 salt（salt 是加密库第 1 页
 * 开头那 16 字节）。密钥只能从运行中的微信进程内存里捞，所以：
 *
 *   ① 先用缓存：缓存里记着 dataDir + 每个库的 salt，salt 对得上才认；
 *   ② 缓存不命中才调外部 hunter（`.vendor/wechat4-db-decrypt-main`，只读扫描
 *      Weixin.exe 的 Config.Cipher，不注入、不改微信文件），产出 all_keys.json。
 *
 * 缓存文件落在 data/ 下（.gitignore 已忽略 data/），绝不进 git。
 */

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** 一个库的密钥。hex 小写，不带 0x。 */
export interface DbKey {
  /** 32 字节 AES-256 原始密钥的 hex */
  key: string;
  /** 16 字节库 salt 的 hex（取自加密库第一页开头） */
  salt: string;
}

export interface KeysCacheFile {
  version: 1;
  /** 这份缓存属于哪个 db_storage；换账号/换目录就整体失效 */
  dataDir: string;
  updatedAt: string;
  dbs: Record<string, { key: string; salt: string; size?: number }>;
}

/** hunter 调用参数（测试可整体替换成假命令） */
export interface HunterOptions {
  /** 可执行文件；默认项目 runtime 里的 python */
  command?: string;
  args?: string[];
  /** 默认 `.vendor/wechat4-db-decrypt-main` */
  cwd?: string;
  /** 默认 `<cwd>/all_keys.json` */
  keyFile?: string;
  /** 额外环境变量（会叠在默认 PYTHONPATH/PYTHONIOENCODING 之上） */
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface EnsureKeysOptions {
  dbDir: string;
  /** 需要哪些库，相对 db_storage 的 posix 路径 */
  rels: string[];
  /** 缓存文件，默认 <项目>/data/pc-keys.json */
  keysFile?: string;
  hunter?: HunterOptions;
  /** 忽略缓存，强制重新 hunt */
  force?: boolean;
}

export interface EnsureKeysResult {
  ok: boolean;
  keys: Record<string, DbKey>;
  /** 缺哪些库的密钥 */
  missing: string[];
  reason?: string;
  fromCache: boolean;
  /** hunter 耗时（毫秒），缓存命中为 0 */
  huntMs: number;
}

/** 项目根：src/pc → ../.. */
const PROJECT_ROOT = resolve(import.meta.dirname, "../..");

export const DEFAULT_KEYS_FILE = join(PROJECT_ROOT, "data", "pc-keys.json");
export const DEFAULT_VENDOR_DIR =
  process.env.MIMICD_PC_VENDOR || join(PROJECT_ROOT, ".vendor", "wechat4-db-decrypt-main");
/**
 * hunter 用的 python：环境变量 → DSH 自带 runtime → PATH 里的 python。
 *
 * 这里**不写死用户名/本机目录**（仓库会推到远程）：
 *  - `MIMICD_PYTHON` 显式指定（换机器/装在其他盘时用）；
 *  - DSH runtime 自带的那份用 homedir 推出来；
 *  - 都没有就交给 PATH（`python`）。
 */
function pickPython(): string {
  if (process.env.MIMICD_PYTHON) return process.env.MIMICD_PYTHON;
  const runtime = join(
    homedir(),
    ".dsh",
    "dsh-runtimes",
    "dsh-primary-runtime",
    "dependencies",
    "python",
    "python.exe",
  );
  if (existsSync(runtime)) return runtime;
  // 交给 PATH 解析；下面存在性检查会跳过裸命令名
  return "python";
}

export const DEFAULT_PYTHON = pickPython();

/** 只读一个库的 salt（前 16 字节）；失败返回 null */
export function readSaltHex(dbPath: string): string | null {
  let fd = -1;
  try {
    fd = openSync(dbPath, "r");
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    if (n < 16) return null;
    return buf.toString("hex");
  } catch {
    return null;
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

function normalizeDir(p: string): string {
  return resolve(p).replace(/[\\/]+$/, "").toLowerCase();
}

function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isHex(s: unknown, bytes?: number): s is string {
  if (typeof s !== "string" || !/^[0-9a-fA-F]+$/.test(s)) return false;
  return bytes === undefined || s.length === bytes * 2;
}

function readCache(file: string): KeysCacheFile | null {
  try {
    const obj = JSON.parse(readFileSync(file, "utf8")) as KeysCacheFile;
    if (!obj || obj.version !== 1 || typeof obj.dataDir !== "string" || !obj.dbs) return null;
    return obj;
  } catch {
    return null;
  }
}

function writeCache(file: string, cache: KeysCacheFile): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上不一定生效，忽略 */
  }
  renameSync(tmp, file);
}

/**
 * 缓存里对 dataDir / salt 都匹配的条目才算数。
 * 返回可用的 key 和缺的 rel。
 */
function checkCache(
  cache: KeysCacheFile,
  dbDir: string,
  rels: string[],
): { keys: Record<string, DbKey>; missing: string[]; reason?: string } {
  const keys: Record<string, DbKey> = {};
  const missing: string[] = [];
  const dirMatches = normalizeDir(cache.dataDir) === normalizeDir(dbDir);
  if (!dirMatches) {
    return {
      keys,
      missing: rels.slice(),
      reason: `密钥缓存属于另一个数据目录（缓存: ${cache.dataDir}，当前: ${dbDir}）`,
    };
  }
  for (const raw of rels) {
    const rel = normalizeRel(raw);
    const entry = cache.dbs[rel];
    if (!entry || !isHex(entry.key, 32) || !isHex(entry.salt, 16)) {
      missing.push(rel);
      continue;
    }
    const salt = readSaltHex(join(dbDir, rel));
    if (salt === null) {
      missing.push(rel);
      continue;
    }
    if (salt !== entry.salt.toLowerCase()) {
      missing.push(rel);
      continue;
    }
    keys[rel] = { key: entry.key.toLowerCase(), salt: salt.toLowerCase() };
  }
  return {
    keys,
    missing,
    reason:
      missing.length > 0
        ? `缓存里 ${missing.length} 个库的密钥缺失或 salt 已变（库被换过/微信升级）`
        : undefined,
  };
}

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

function runCommand(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<SpawnResult> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const MAX = 1 << 20;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, opts.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (b: Buffer) => {
      if (stdout.length < MAX) stdout += b.toString("utf8");
    });
    child.stderr?.on("data", (b: Buffer) => {
      if (stderr.length < MAX) stderr += b.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        spawnError: err.message,
      });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function tail(s: string, n = 400): string {
  const t = s.trim();
  return t.length <= n ? t : `…${t.slice(t.length - n)}`;
}

/** 从 all_keys.json 里取出 {rel: {key, salt}}；不认识的结构当没有 */
export function parseAllKeys(raw: unknown): Record<string, DbKey> {
  const out: Record<string, DbKey> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === "_meta" || !v || typeof v !== "object") continue;
    const rec = v as Record<string, unknown>;
    const key = rec.enc_key ?? rec.key;
    const salt = rec.salt;
    if (isHex(key, 32) && isHex(salt, 16)) {
      out[normalizeRel(k)] = { key: key.toLowerCase(), salt: salt.toLowerCase() };
    }
  }
  return out;
}

/**
 * 调 hunter 拿密钥。返回所有库的 key（不只为 rels，方便之后别的库直接用）。
 * 失败不抛，返回 {ok:false, reason}。
 */
export async function huntKeys(
  opts: HunterOptions = {},
): Promise<{ ok: true; keys: Record<string, DbKey>; ms: number } | { ok: false; reason: string; ms: number }> {
  const cwd = opts.cwd ? resolve(opts.cwd) : DEFAULT_VENDOR_DIR;
  const command = opts.command ?? DEFAULT_PYTHON;
  const args = opts.args ?? ["-m", "wxexport.keys.hunt"];
  const keyFile = opts.keyFile ? resolve(opts.keyFile) : join(cwd, "all_keys.json");
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const started = Date.now();

  if (!existsSync(cwd)) {
    return { ok: false, reason: `hunter 目录不存在: ${cwd}`, ms: 0 };
  }
  // 裸命令名（PATH 里找）不做存在性检查，交给 spawn 报错；绝对/相对路径才检查
  if (/[\\/]/.test(command) && !existsSync(command)) {
    return { ok: false, reason: `hunter 的 python 不存在: ${command}`, ms: 0 };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONPATH: "src",
    PYTHONIOENCODING: "utf-8",
    ...(opts.env ?? {}),
  };
  // 不清旧产物：hunter 退出码为 0 才会读它，旧文件里的 key 也仍由 salt 复核兜底。
  const res = await runCommand(command, args, { cwd, env, timeoutMs });
  const ms = Date.now() - started;
  if (res.spawnError) return { ok: false, reason: `hunter 启动失败: ${res.spawnError}`, ms };
  if (res.timedOut) return { ok: false, reason: `hunter 超时（${timeoutMs}ms）`, ms };
  if (res.code !== 0) {
    const detail = tail(res.stderr || res.stdout) || "无输出";
    return { ok: false, reason: `hunter 退出码 ${res.code}: ${detail}`, ms };
  }
  if (!existsSync(keyFile)) {
    return { ok: false, reason: `hunter 跑完了但没有产出 ${keyFile}`, ms };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(keyFile, "utf8"));
  } catch (err) {
    return {
      ok: false,
      reason: `all_keys.json 解析失败: ${err instanceof Error ? err.message : String(err)}`,
      ms,
    };
  }
  const keys = parseAllKeys(raw);
  const count = Object.keys(keys).length;
  if (count === 0) {
    return { ok: false, reason: "hunter 产出的 all_keys.json 里没有可用密钥", ms };
  }
  return { ok: true, keys, ms };
}

let inflight: { key: string; promise: Promise<EnsureKeysResult> } | null = null;

/**
 * 确保 rels 里每个库都有可用的密钥。
 *
 * 先用缓存（salt 校验），不全再 hunt；hunt 出来的 key 会按「当前库的真实 salt」
 * 再校验一遍，对不上就明确报出来（不会把错 key 写进缓存）。
 */
export async function ensureKeys(opts: EnsureKeysOptions): Promise<EnsureKeysResult> {
  const dbDir = resolve(opts.dbDir);
  const keysFile = opts.keysFile ? resolve(opts.keysFile) : DEFAULT_KEYS_FILE;
  const rels = opts.rels.map(normalizeRel);
  const key = `${dbDir.toLowerCase()}|${keysFile.toLowerCase()}|${[...rels].sort().join(",")}`;

  if (!opts.force && inflight && inflight.key === key) return inflight.promise;
  const promise = ensureKeysInner({ ...opts, dbDir, keysFile, rels });
  inflight = { key, promise };
  try {
    return await promise;
  } finally {
    if (inflight && inflight.key === key && inflight.promise === promise) inflight = null;
  }
}

async function ensureKeysInner(opts: EnsureKeysOptions): Promise<EnsureKeysResult> {
  const { dbDir, rels } = opts;
  const keysFile = opts.keysFile ?? DEFAULT_KEYS_FILE;

  // 1) 缓存
  if (!opts.force) {
    const cache = readCache(keysFile);
    if (cache) {
      const checked = checkCache(cache, dbDir, rels);
      if (checked.missing.length === 0) {
        return {
          ok: true,
          keys: checked.keys,
          missing: [],
          fromCache: true,
          huntMs: 0,
        };
      }
    }
  }

  // 2) hunter
  const hunted = await huntKeys(opts.hunter);
  if (!hunted.ok) {
    return {
      ok: false,
      keys: {},
      missing: rels.slice(),
      reason: hunted.reason,
      fromCache: false,
      huntMs: hunted.ms,
    };
  }

  // 3) 用库文件的真实 salt 复核，只认对得上的
  const usable: Record<string, DbKey> = {};
  const allValid: Record<string, DbKey> = {};
  const missing: string[] = [];
  const badSalt: string[] = [];
  for (const [rel, got] of Object.entries(hunted.keys)) {
    const salt = readSaltHex(join(dbDir, rel));
    if (!salt) continue;
    if (salt !== got.salt) {
      if (rels.includes(rel)) badSalt.push(rel);
      continue;
    }
    allValid[rel] = { key: got.key, salt };
  }
  for (const rel of rels) {
    const got = allValid[rel];
    if (got) usable[rel] = got;
    else missing.push(rel);
  }

  // 4) 合并进缓存（保留旧缓存里 salt 仍匹配的其他库；hunt 出来的其他库也一并存下）
  const prev = readCache(keysFile);
  const dbs: KeysCacheFile["dbs"] = {};
  if (prev && normalizeDir(prev.dataDir) === normalizeDir(dbDir)) {
    for (const [rel, entry] of Object.entries(prev.dbs)) {
      const salt = readSaltHex(join(dbDir, rel));
      if (salt && entry.salt && salt === entry.salt.toLowerCase()) dbs[rel] = entry;
    }
  }
  for (const [rel, k] of Object.entries(allValid)) {
    let size: number | undefined;
    try {
      size = statSync(join(dbDir, rel)).size;
    } catch {
      size = undefined;
    }
    const entry: { key: string; salt: string; size?: number } = { key: k.key, salt: k.salt };
    if (size !== undefined) entry.size = size;
    dbs[rel] = entry;
  }
  try {
    writeCache(keysFile, {
      version: 1,
      dataDir: dbDir,
      updatedAt: new Date().toISOString(),
      dbs,
    });
  } catch (err) {
    // 写不进缓存不影响本次使用，但要在 reason 里留痕
    const why = err instanceof Error ? err.message : String(err);
    if (missing.length === 0) {
      return {
        ok: true,
        keys: usable,
        missing: [],
        reason: `密钥已拿到，但缓存写不进去: ${why}`,
        fromCache: false,
        huntMs: hunted.ms,
      };
    }
  }

  const parts: string[] = [`hunter 用时 ${hunted.ms}ms`];
  if (badSalt.length > 0) parts.push(`salt 不匹配: ${badSalt.join(", ")}`);
  if (missing.length > 0) parts.push(`缺密钥: ${missing.join(", ")}`);
  return {
    ok: missing.length === 0,
    keys: usable,
    missing,
    reason: parts.join("；"),
    fromCache: false,
    huntMs: hunted.ms,
  };
}