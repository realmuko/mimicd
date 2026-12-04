/**
 * `PcSource` 的本地库实现：discover → keys → 解密镜像 → 读。
 *
 * 设计取向：
 *  - 每一步失败都不抛，转成 `PcHealth.reason` —— autochat 靠它决定「整轮退回 OCR」；
 *  - 读接口本身是同步的（node:sqlite 就是同步 API），外面包 async 对齐契约；
 *  - 每轮重跑 ensureMirror（只 stat 源文件，没变化就是几次 stat，几十毫秒内）。
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import type { PcChatSummary, PcConfig, PcHealth, PcReadResult, PcSource } from "./types.ts";
import { tryDiscover, type DiscoverOptions, type PcDiscoverResult } from "./discover.ts";
import { DEFAULT_KEYS_FILE, ensureKeys, type EnsureKeysResult, type HunterOptions } from "./keys.ts";
import { DEFAULT_MIRROR_DBS, ensureMirror, type MirrorResult } from "./decrypt.ts";
import { listChatsDetailed, probeSession, readChat as readChatImpl, type ChatReadResult } from "./read.ts";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");
const DEFAULT_CACHE_DIR = resolve(PROJECT_ROOT, "data", "pc-cache");

export interface PcLocalSourceOptions extends Partial<PcConfig> {
  /** 强制指定安装根（等价于配置里的 dataDir，但保留 discover 的账号推导） */
  root?: string;
  /** 测试用：覆盖 %APPDATA% */
  appData?: string;
  iniDirs?: string[];
  /** 测试用：替换 hunter 命令 */
  hunter?: HunterOptions;
  logger?: (msg: string) => void;
}

interface EnsureOutcome {
  ok: boolean;
  reason?: string;
  discovery?: PcDiscoverResult;
  keys?: EnsureKeysResult;
  mirror?: MirrorResult;
}

export class PcLocalSource implements PcSource {
  private readonly opts: PcLocalSourceOptions;
  private readonly cacheDir: string;
  private readonly keysFile: string;

  private discovery: PcDiscoverResult | null = null;
  private ensureFlight: Promise<EnsureOutcome> | null = null;
  private lastOkAt = 0;
  private lastDecryptMs = 0;
  /** 只自动重 hunt 一次，避免密钥一直不对时无限循环 */
  private rehunted = false;
  private lastError: string | undefined;
  private lastKeyWarning: string | undefined;

  constructor(opts: PcLocalSourceOptions = {}) {
    this.opts = opts;
    this.cacheDir = opts.cacheDir
      ? resolve(PROJECT_ROOT, opts.cacheDir)
      : DEFAULT_CACHE_DIR;
    this.keysFile = opts.keysFile ? resolve(PROJECT_ROOT, opts.keysFile) : DEFAULT_KEYS_FILE;
  }

  get dataDir(): string | undefined {
    return this.discovery?.dbDir;
  }

  get account(): string | undefined {
    return this.discovery?.account;
  }

  get mirrorDir(): string {
    return this.cacheDir;
  }

  private discoverOptions(): DiscoverOptions {
    const o: DiscoverOptions = {};
    if (this.opts.dataDir) o.dataDir = this.opts.dataDir;
    if (this.opts.root) o.dataDir = this.opts.root;
    if (this.opts.appData) o.appData = this.opts.appData;
    if (this.opts.iniDirs) o.iniDirs = this.opts.iniDirs;
    return o;
  }

  /** 发现目录 → 确保密钥 → 确保镜像。并发调用合并成一次。 */
  private async ensure(): Promise<EnsureOutcome> {
    if (this.ensureFlight) return this.ensureFlight;
    const flight = this.ensureInner().finally(() => {
      if (this.ensureFlight === flight) this.ensureFlight = null;
    });
    this.ensureFlight = flight;
    return flight;
  }

  private async ensureInner(): Promise<EnsureOutcome> {
    if (this.opts.mode === "ocr") {
      return { ok: false, reason: "配置里 mode=ocr，不走 PC 数据源" };
    }
    // 1) 目录
    if (!this.discovery) {
      const found = tryDiscover(this.discoverOptions());
      if (!found.ok) return { ok: false, reason: `找不到微信数据目录: ${found.reason}` };
      this.discovery = found.value;
      this.opts.logger?.(`[pc] 数据目录 ${found.value.dbDir}（账号 ${found.value.account}）`);
    }
    const d = this.discovery;

    // 账号必须对得上：PC 微信登着别的号时，读到的就是别人的聊天记录 ——
    // 拿去回话会把「别人群里的消息」回到自己手机上（白名单同名群尤其危险）。
    // 这类错误只在「以为是 PC 读取」时发生，所以宁可不 ok、退回 OCR。
    if (this.opts.expectAccount && d.account !== this.opts.expectAccount) {
      return {
        ok: false,
        reason: `PC 微信登录的是 ${d.account}，不是手机那个号 ${this.opts.expectAccount}（读到的会是别人的聊天，已拒绝）`,
        discovery: d,
      };
    }

    // 只处理真实存在的库：某些账号没有 message_1.db 分片，不能因此判死
    const rels = DEFAULT_MIRROR_DBS.filter((rel) => existsSync(join(d.dbDir, rel)));
    for (const required of ["session/session.db", "contact/contact.db"]) {
      if (!rels.includes(required)) {
        return { ok: false, reason: `关键库不存在: ${join(d.dbDir, required)}`, discovery: d };
      }
    }

    // 2) 密钥
    let keys = await ensureKeys({
      dbDir: d.dbDir,
      rels,
      keysFile: this.keysFile,
      ...(this.opts.hunter ? { hunter: this.opts.hunter } : {}),
    });
    this.lastKeyWarning = keys.ok ? undefined : keys.reason;
    if (!keys.ok) {
      return {
        ok: false,
        reason: `取密钥失败: ${keys.reason ?? keys.missing.join(", ")}`,
        discovery: d,
        keys,
      };
    }

    // 3) 镜像（源文件 mtime/size 没变就复用）
    const mirrorOptions = () => ({
      dbDir: d.dbDir,
      cacheDir: this.cacheDir,
      keys: keys.keys,
      dbs: rels,
      account: d.account,
      ...(typeof this.opts.staleMs === "number" ? { staleMs: this.opts.staleMs } : {}),
      ...(this.opts.logger ? { logger: this.opts.logger } : {}),
    });
    let mirror = ensureMirror(mirrorOptions());

    // 3b) HMAC 失败通常意味着密钥过期（微信升级/换库）——强制重 hunt 一次再解
    if (!mirror.ok && /HMAC/i.test(mirror.reason ?? "") && !this.rehunted) {
      this.rehunted = true;
      this.opts.logger?.("[pc] 镜像 HMAC 校验失败，密钥可能过期，重新 hunt 一次");
      const again = await ensureKeys({
        dbDir: d.dbDir,
        rels,
        keysFile: this.keysFile,
        force: true,
        ...(this.opts.hunter ? { hunter: this.opts.hunter } : {}),
      });
      if (!again.ok) {
        return {
          ok: false,
          reason: `密钥失效（HMAC 失败）且重新获取失败: ${again.reason ?? again.missing.join(", ")}`,
          discovery: d,
          keys: again,
          mirror,
        };
      }
      keys = again;
      mirror = ensureMirror(mirrorOptions());
    }
    this.lastDecryptMs = mirror.decryptMs;
    if (!mirror.ok) {
      return {
        ok: false,
        reason: `解密镜像失败: ${mirror.reason ?? mirror.warnings.join("; ")}`,
        discovery: d,
        keys,
        mirror,
      };
    }
    return { ok: true, discovery: d, keys, mirror };
  }

  async health(): Promise<PcHealth> {
    const base: PcHealth = { ok: false };
    if (this.discovery) {
      base.account = this.discovery.account;
      base.dataDir = this.discovery.dbDir;
    }
    try {
      const outcome = await this.ensure();
      if (outcome.discovery) {
        base.account = outcome.discovery.account;
        base.dataDir = outcome.discovery.dbDir;
      }
      if (!outcome.ok) {
        this.lastError = outcome.reason;
        return { ...base, ok: false, reason: outcome.reason, lastOkAt: this.lastOkAt || undefined, decryptMs: this.lastDecryptMs };
      }
      const probe = probeSession(this.cacheDir);
      if (!probe.ok) {
        this.lastError = probe.reason;
        return {
          ...base,
          ok: false,
          reason: `镜像能解但查不了会话表: ${probe.reason}`,
          lastOkAt: this.lastOkAt || undefined,
          decryptMs: this.lastDecryptMs,
        };
      }
      this.lastOkAt = Date.now();
      this.lastError = this.lastKeyWarning;
      return {
        ...base,
        ok: true,
        ...(this.lastError ? { reason: this.lastError } : {}),
        lastOkAt: this.lastOkAt,
        decryptMs: this.lastDecryptMs,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastError = reason;
      return { ...base, ok: false, reason, lastOkAt: this.lastOkAt || undefined, decryptMs: this.lastDecryptMs };
    }
  }

  async listChats(limit = 30): Promise<PcChatSummary[]> {
    try {
      const outcome = await this.ensure();
      if (!outcome.ok) {
        this.lastError = outcome.reason;
        return [];
      }
      const res = listChatsDetailed(this.cacheDir, limit, {
        ...(outcome.discovery ? { selfId: outcome.discovery.account } : {}),
      });
      if (res.reason) {
        this.lastError = res.reason;
        return [];
      }
      return res.chats;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  async readChat(
    chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">,
    limit = 30,
  ): Promise<PcReadResult> {
    try {
      const outcome = await this.ensure();
      if (!outcome.ok) {
        this.lastError = outcome.reason;
        return {
          chat: {
            id: chat.id,
            name: chat.name ?? chat.id,
            kind: chat.id.endsWith("@chatroom") ? "group" : "dm",
            unread: 0,
            lastText: "",
            lastFrom: "unknown",
            lastAt: 0,
          },
          messages: [],
          cursor: 0,
        };
      }
      const res: ChatReadResult = readChatImpl(this.cacheDir, chat, limit, {
        ...(outcome.discovery ? { selfId: outcome.discovery.account } : {}),
      });
      if (res.reason) this.lastError = res.reason;
      return res;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return {
        chat: {
          id: chat.id,
          name: chat.name ?? chat.id,
          kind: chat.id.endsWith("@chatroom") ? "group" : "dm",
          unread: 0,
          lastText: "",
          lastFrom: "unknown",
          lastAt: 0,
        },
        messages: [],
        cursor: 0,
      };
    }
  }

  /** 最近一次失败原因（调试/日志用） */
  get lastFailure(): string | undefined {
    return this.lastError;
  }
}

/** 按配置建一个 PcSource；mode=ocr 时也会返回对象，只是 health 永远 false */
export function createPcSource(opts: PcLocalSourceOptions = {}): PcLocalSource {
  return new PcLocalSource(opts);
}