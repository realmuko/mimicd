/**
 * 记忆（v4.1 P2）：每个会话一份很小的「事实 + 话题线」，不是聊天记录。
 *
 * 为什么这么设计：
 *  - 聊天记录已经在 PC 库里，重复存一份既大又没用；真正缺的是**跨天的、结构化的**那几条：
 *    「他叫什么」「他养猫」「他换工作了」「上次说到哪、我答应过什么」。
 *  - 事实**只失效不删除**（Zep 的做法）：换工作不是把旧事实删掉，是给旧的打上 invalidAt。
 *  - 注入有硬顶（条数 + 字符数）：记忆越攒越多、注入只增不减，最后人设会被档案吃满。
 *
 * 这一层只做存取和检索；抽取在 extract.ts，注入由 autochat/pending/bridge 负责。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FactKind = "trait" | "state" | "event" | "relation";

export interface Fact {
  subject: string;
  key: string;
  value: string;
  kind: FactKind;
  /** 什么时候开始成立（毫秒） */
  validFrom: number;
  /** 什么时候失效（换工作、搬家、分手…）；存着不删，方便追溯 */
  invalidAt?: number;
  /** 0..1，低于门槛的宁可不入库 */
  confidence: number;
  /** 出处：哪句话让你记下的 */
  evidence?: { chat: string; at: number; quote: string };
}

export interface Thread {
  topic: string;
  /** 一句话说清这一段在聊什么（含比喻背后的意思），由主模型写 */
  summary?: string;
  /** 这一段谁在说 */
  participants?: string[];
  startedAt: number;
  lastAt: number;
  status: "open" | "closed";
  /** 还没被回答的提问（谁问的、问的什么） */
  pendingQuestion?: { by: string; text: string; at: number };
  /** 我说过要做的：答应了就要记得 */
  promise?: string;
}

export interface ChatMemory {
  version: 1;
  chat: string;
  facts: Fact[];
  threads: Thread[];
  /** 每天一句的日记（夜间巩固写） */
  diary: Array<{ date: string; text: string }>;
  updatedAt: number;
}

export interface MemoryLimits {
  maxFacts?: number;
  maxThreads?: number;
  maxChars?: number;
}

const DEFAULTS: Required<MemoryLimits> = { maxFacts: 5, maxThreads: 3, maxChars: 320 };

export function emptyMemory(chat: string): ChatMemory {
  return { version: 1, chat, facts: [], threads: [], diary: [], updatedAt: 0 };
}

/** 会话名 → 文件名（中文名不适合直接当文件名；保留可读前缀方便排查）。 */
export function memoryFile(dir: string, chat: string): string {
  const hash = createHash("sha1").update(chat, "utf8").digest("hex").slice(0, 12);
  const safe = String(chat ?? "").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 24) || "chat";
  return join(dir, `${safe}-${hash}.json`);
}

export class MemoryStore {
  readonly #dir: string;
  #cache = new Map<string, ChatMemory>();
  #dirty = new Map<string, boolean>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  get dir(): string {
    return this.#dir;
  }

  /** 列出这个记忆目录里已有的会话（用文件内的 chat 字段，避免用文件名反推）。 */
  listChats(): string[] {
    try {
      const out = new Set<string>();
      for (const name of readdirSync(this.#dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const raw = JSON.parse(readFileSync(`${this.#dir}/${name}`, "utf8")) as { chat?: string };
          if (raw?.chat) out.add(String(raw.chat));
        } catch {
          /* 坏文件跳过 */
        }
      }
      return [...out];
    } catch {
      return [];
    }
  }

  load(chat: string): ChatMemory {
    const hit = this.#cache.get(chat);
    if (hit) return hit;
    let mem = emptyMemory(chat);
    const file = memoryFile(this.#dir, chat);
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as ChatMemory;
        if (raw && raw.version === 1 && Array.isArray(raw.facts) && Array.isArray(raw.threads)) {
          mem = { ...emptyMemory(chat), ...raw, chat };
        }
      } catch {
        // 坏文件当没有：记忆不能成为起不来的理由
      }
    }
    this.#cache.set(chat, mem);
    return mem;
  }

  save(chat: string): void {
    const mem = this.load(chat);
    mkdirSync(dirname(memoryFile(this.#dir, chat)), { recursive: true });
    const file = memoryFile(this.#dir, chat);
    const tmp = `${file}.tmp`;
    mem.updatedAt = Date.now();
    writeFileSync(tmp, JSON.stringify(mem, null, 2), "utf8");
    renameSync(tmp, file);
    this.#dirty.set(chat, false);
  }

  /**
   * 写一批事实：同一个 (subject,key) 换了值，就把旧的那条标成失效，不删除。
   * 返回真正写进去的条数。
   */
  addFacts(chat: string, facts: Fact[]): number {
    const mem = this.load(chat);
    let n = 0;
    for (const f of facts) {
      const clean = sanitizeFact(f);
      if (!clean) continue;
      const same = mem.facts.find(
        (x) => x.subject === clean.subject && x.key === clean.key && !x.invalidAt,
      );
      if (same) {
        if (same.value === clean.value) continue; // 重复，不用记
        same.invalidAt = clean.validFrom; // 新事实生效的同一刻，旧的失效
      }
      mem.facts.push(clean);
      n++;
    }
    // 只留最近 200 条，避免文件无限长（失效的也留着，方便追溯一段时间）
    if (mem.facts.length > 200) mem.facts = mem.facts.slice(-200);
    if (n > 0) this.#dirty.set(chat, true);
    return n;
  }

  upsertThread(chat: string, thread: Thread): void {
    const mem = this.load(chat);
    const same = mem.threads.find((t) => t.topic === thread.topic);
    if (same) {
      Object.assign(same, {
        lastAt: Math.max(same.lastAt, thread.lastAt),
        status: thread.status,
        ...(thread.summary ? { summary: thread.summary } : {}),
        ...(thread.participants ? { participants: thread.participants } : {}),
        ...(thread.pendingQuestion ? { pendingQuestion: thread.pendingQuestion } : {}),
        ...(thread.promise ? { promise: thread.promise } : {}),
      });
    } else {
      mem.threads.push(thread);
    }
    mem.threads = mem.threads.slice(-50);
    this.#dirty.set(chat, true);
  }

  closeStaleThreads(chat: string, now: number, maxAgeMs = 3 * 24 * 60 * 60 * 1000): number {
    const mem = this.load(chat);
    let n = 0;
    for (const t of mem.threads) {
      if (t.status === "open" && now - t.lastAt > maxAgeMs) {
        t.status = "closed";
        n++;
      }
    }
    if (n > 0) this.#dirty.set(chat, true);
    return n;
  }

  flush(): void {
    for (const [chat, dirty] of this.#dirty) if (dirty) this.save(chat);
  }

  /** 测试/迁移用：把缓存扔掉。 */
  reset(): void {
    this.#cache.clear();
    this.#dirty.clear();
  }
}

function sanitizeFact(f: Fact): Fact | null {
  const subject = String(f?.subject ?? "").trim().slice(0, 40);
  const key = String(f?.key ?? "").trim().slice(0, 30);
  const value = String(f?.value ?? "").trim().slice(0, 120);
  if (!subject || !key || !value) return null;
  const kind: FactKind = (["trait", "state", "event", "relation"] as const).includes(f.kind) ? f.kind : "trait";
  const confidence = Math.max(0, Math.min(1, Number(f.confidence) || 0));
  if (confidence < 0.5) return null;
  return {
    subject,
    key,
    value,
    kind,
    validFrom: Number(f.validFrom) || Date.now(),
    confidence,
    ...(f.evidence ? { evidence: { ...f.evidence, quote: String(f.evidence.quote ?? "").slice(0, 160) } } : {}),
  };
}

// ---------------------------------------------------------------------------
// 检索 / 渲染
// ---------------------------------------------------------------------------

/** 中文没有空格：用「整段 + 二元组 + 英文词」做很轻的匹配，够用且不引依赖。 */
export function tokens(text: string): string[] {
  const s = String(text ?? "").toLowerCase();
  const out = new Set<string>();
  for (const w of s.match(/[a-z0-9_]{2,}/g) ?? []) out.add(w);
  const han = s.replace(/[^\u4e00-\u9fa5]+/g, " ");
  for (const seg of han.split(/\s+/)) {
    if (!seg) continue;
    for (let i = 0; i < seg.length - 1; i++) out.add(seg.slice(i, i + 2));
    if (seg.length === 1) out.add(seg);
  }
  return [...out];
}

export interface MemoryQuery {
  text: string;
  /** 这一段说话的人：他们的事实优先 */
  speakers?: string[];
  now?: number;
}

export interface MemoryView {
  facts: Fact[];
  threads: Thread[];
  /** 已经渲染好、可以直接塞 prompt 的文本（空串 = 没什么可说的） */
  text: string;
}

/**
 * 取一撮记忆：进行中的话题最多 3 条，事实最多 5 条，总字符硬顶 320。
 * 排序：进行中/有未答问题 > 提到的人 > 关键词命中 > 新近。
 */
export function recallMemory(
  mem: ChatMemory,
  q: MemoryQuery,
  limits: MemoryLimits = {},
): MemoryView {
  const lim = { ...DEFAULTS, ...limits };
  const qt = new Set(tokens(q.text));
  const now = q.now ?? Date.now();
  const speakers = new Set((q.speakers ?? []).map((s) => String(s)));

  const factScore = (f: Fact): number => {
    let s = 0;
    if (speakers.has(f.subject)) s += 3;
    const ft = tokens(`${f.subject} ${f.key} ${f.value}`);
    for (const t of ft) if (qt.has(t)) s += 1;
    if (f.kind === "state") s += 0.5;
    // 越新越靠前
    s += Math.max(0, 1 - (now - f.validFrom) / (30 * 24 * 60 * 60 * 1000));
    return s;
  };

  const facts = mem.facts
    .filter((f) => !f.invalidAt)
    .map((f) => ({ f, s: factScore(f) }))
    .filter((x) => x.s > 0.8)
    .sort((a, b) => b.s - a.s)
    .slice(0, lim.maxFacts)
    .map((x) => x.f);

  const threads = [...mem.threads]
    .filter((t) => t.status === "open")
    .sort((a, b) => {
      const pa = a.pendingQuestion ? 1 : 0;
      const pb = b.pendingQuestion ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return b.lastAt - a.lastAt;
    })
    .slice(0, lim.maxThreads);

  const text = renderMemoryText(facts, threads, lim);
  return { facts, threads, text };
}

/** 渲染成人话。不要写成档案卡：模型会照着念。 */
export function renderMemoryText(facts: Fact[], threads: Thread[], limits: MemoryLimits = {}): string {
  const lim = { ...DEFAULTS, ...limits };
  const lines: string[] = [];
  if (facts.length > 0) {
    lines.push("你记得的关于这个会话的事：");
    for (const f of facts) {
      lines.push(`- ${f.subject}：${labelOf(f.key)}「${f.value}」`);
      if (lines.join("\n").length > lim.maxChars) break;
    }
  }
  for (const t of threads) {
    // 既没摘要、也没承诺、也没悬着的问题：这种空话题不往 prompt 里塞
    if (!t.summary && !t.promise && !t.pendingQuestion) continue;
    const parts = [`上次说到「${t.topic}」`];
    if (t.summary) parts.push(t.summary);
    if (t.pendingQuestion) parts.push(`${t.pendingQuestion.by}问的「${t.pendingQuestion.text}」你还没答`);
    if (t.promise) parts.push(`你答应过「${t.promise}」`);
    lines.push(`- ${parts.join("，")}`);
    if (lines.join("\n").length > lim.maxChars) break;
  }
  const text = lines.join("\n").trim();
  if (text.length <= lim.maxChars) return text;
  return `${text.slice(0, lim.maxChars)}…`;
}

function labelOf(key: string): string {
  const m: Record<string, string> = {
    名字: "怎么称呼",
    称呼: "怎么称呼",
    城市: "在",
    工作: "工作",
    学校: "学校",
    喜欢: "喜欢",
    讨厌: "讨厌",
    宠物: "宠物",
    生日: "生日",
    关系: "关系",
    住址: "住",
  };
  return m[key] ?? key;
}