/**
 * 找微信桌面版的数据目录与当前账号。
 *
 * 两条线索：
 *  1. `%APPDATA%\Tencent\xwechat\config\*.ini` 里写着一行安装根目录（老版本目录名叫
 *     `WeChat`，新版本叫 `xwechat`；内容可能是 UTF-8 也可能是 GBK，实测多为 ASCII 路径）；
 *  2. `<根>\xwechat_files\<wxid_xxx_abcd>\db_storage` 是每个账号各自的库目录。
 *
 * 同一台机器上可能登录过多个账号，取 db_storage 内「最新文件 mtime」最大的那个 ——
 * 微信只会往当前登录账号的库里写，所以最新非空的就是活跃账号。
 *
 * 全程只读：不写微信目录、不碰手机。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface PcDiscoverResult {
  /** 微信安装的数据根，例如 `D:\xwechat_files` 的上一级 */
  root: string;
  /** 账号目录，例如 `<根>\xwechat_files\wxid_xxxxxxxxxxxx_abcd` */
  accountDir: string;
  /** 库目录，例如 `...\wxid_xxxxxxxxxxxx_abcd\db_storage` */
  dbDir: string;
  /** 自己的 wxid（账号目录名剥掉 `_08d3` 这种后缀） */
  account: string;
}

export interface DiscoverOptions {
  /** 手动指定 db_storage（配置覆盖）；也可以传账号目录或安装根 */
  dataDir?: string;
  /** 覆盖 %APPDATA%，测试用 */
  appData?: string;
  /** 覆盖 ini 扫描目录，测试用 */
  iniDirs?: string[];
}

interface AccountCandidate extends PcDiscoverResult {
  /** db_storage 里最新文件的 mtime（毫秒） */
  activity: number;
}

/** 账号目录名的会话后缀，例如 `wxid_abc_08d3` 里的 `_08d3` */
const ACCOUNT_SUFFIX = /_[0-9a-f]{4,8}$/i;

/** 目录名 → 自己的 wxid（去掉尾部 `_xxxx`） */
export function accountFromDirName(dirName: string): string {
  return dirName.replace(ACCOUNT_SUFFIX, "") || dirName;
}

function appDataRoot(opts: DiscoverOptions): string {
  if (opts.appData) return opts.appData;
  const env = process.env;
  if (env.APPDATA) return env.APPDATA;
  if (env.USERPROFILE) return join(env.USERPROFILE, "AppData", "Roaming");
  if (env.HOME) return join(env.HOME, ".config");
  return process.cwd();
}

/** ini 内容可能带 BOM / CRLF / 引号 / 尾部 \0，统一取第一行有效路径 */
export function decodeIniPath(buf: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      text = new TextDecoder("gbk").decode(buf);
    } catch {
      text = buf.toString("latin1");
    }
  }
  const line = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((s) => s.replace(/\0/g, "").trim())
    .find((s) => s.length > 0);
  if (!line) return "";
  return line.replace(/^["']|["']$/g, "").trim();
}

/** 读 config 目录下所有 ini，返回其中指向的、真实存在的根目录 */
export function rootsFromIni(opts: DiscoverOptions = {}): { roots: string[]; reason?: string } {
  const base = appDataRoot(opts);
  const dirs =
    opts.iniDirs ??
    [join(base, "Tencent", "xwechat", "config"), join(base, "Tencent", "WeChat", "config")];
  const roots: string[] = [];
  const sawDir = dirs.some((d) => existsSync(d));
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/\.ini$/i.test(name)) continue;
      let raw: Buffer;
      try {
        raw = readFileSync(join(dir, name));
      } catch {
        continue;
      }
      const p = decodeIniPath(raw);
      if (!p) continue;
      const abs = resolve(p);
      if (!existsSync(abs)) continue;
      if (!roots.some((r) => r.toLowerCase() === abs.toLowerCase())) roots.push(abs);
    }
  }
  if (roots.length === 0) {
    return {
      roots,
      reason: sawDir
        ? `config 目录里没有可用的 ini 路径（找过 ${dirs.join(" / ")}）`
        : `没有找到微信 config 目录（找过 ${dirs.join(" / ")}）`,
    };
  }
  return { roots };
}

/** 递归取目录内最新文件 mtime；目录不存在返回 0 */
function latestMtimeMs(dir: string): number {
  let newest = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const p = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(p);
      } else if (ent.isFile()) {
        try {
          const st = statSync(p);
          if (st.mtimeMs > newest) newest = st.mtimeMs;
        } catch {
          /* 被微信占用/删掉的跳过 */
        }
      }
    }
  }
  return newest;
}

function candidateFromDbDir(dbDir: string, activity?: number): AccountCandidate {
  const accountDir = dirname(dbDir);
  const root = dirname(dirname(accountDir));
  const account = accountFromDirName(basename(accountDir));
  return {
    root,
    accountDir,
    dbDir,
    account,
    activity: activity ?? latestMtimeMs(dbDir),
  };
}

/**
 * 枚举 `<root>\xwechat_files\*` 下所有带 db_storage 的账号，按最新活跃排序。
 * 目录结构不合预期时只跳过，不抛。
 */
export function listAccounts(opts: DiscoverOptions = {}): AccountCandidate[] {
  const seen = new Set<string>();
  const found: AccountCandidate[] = [];

  const pushDbDir = (dbDir: string) => {
    const key = resolve(dbDir).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(candidateFromDbDir(dbDir));
  };

  // 1) 手动覆盖优先（仍走同一套账号推导，方便日志里显示 root/account）
  if (opts.dataDir) {
    const given = resolve(opts.dataDir);
    if (!existsSync(given)) throw new Error(`dataDir 不存在: ${given}`);
    if (basename(given).toLowerCase() === "db_storage") {
      pushDbDir(given);
    } else if (existsSync(join(given, "db_storage"))) {
      pushDbDir(join(given, "db_storage"));
    } else {
      throw new Error(`dataDir 里没有 db_storage: ${given}`);
    }
    return found.sort((a, b) => b.activity - a.activity);
  }

  // 2) ini → xwechat_files → */db_storage
  const { roots } = rootsFromIni(opts);
  for (const root of roots) {
    const filesDir = join(root, "xwechat_files");
    let names: string[] = [];
    try {
      names = readdirSync(filesDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const accountDir = join(filesDir, name);
      const dbDir = join(accountDir, "db_storage");
      try {
        if (!statSync(dbDir).isDirectory()) continue;
      } catch {
        continue;
      }
      pushDbDir(dbDir);
    }
  }

  return found.sort((a, b) => b.activity - a.activity);
}

/**
 * 发现当前活跃账号；失败抛带可读 reason 的 Error（上层会转成 health.reason）。
 */
export function discoverWechat(opts: DiscoverOptions = {}): PcDiscoverResult {
  const candidates = listAccounts(opts);
  if (candidates.length === 0) {
    const { reason } = rootsFromIni(opts);
    throw new Error(
      opts.dataDir
        ? `指定的 dataDir 下没有可用账号: ${opts.dataDir}`
        : reason ?? "没有找到任何 xwechat_files/<账号>/db_storage",
    );
  }
  const best = candidates[0]!;
  return {
    root: best.root,
    accountDir: best.accountDir,
    dbDir: best.dbDir,
    account: best.account,
  };
}

/** 不抛版本，方便 health 直接用 */
export function tryDiscover(
  opts: DiscoverOptions = {},
): { ok: true; value: PcDiscoverResult } | { ok: false; reason: string } {
  try {
    return { ok: true, value: discoverWechat(opts) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}