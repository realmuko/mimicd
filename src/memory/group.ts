/**
 * v6 Phase 2：群体记忆（每 15 分钟 / 话题切换整理一次）。
 *
 * 和 memory/store.ts 的区别：
 *  - 那边是「长期事实 + 话题线」，逐条抽取、只收明确的自述/约定；
 *  - 这边是「这个群现在是什么样」的一句话近况：当前话题、参与人、没答的问题、
 *    答应过的事、群里的梗、常说话的人是谁。它更像一张便签，给简报当背景，
 *    不追求逐字准确，也不进事实层。
 *
 * 设计约束：
 *  - 只输出 JSON，失败返回 null（记忆不能拖垮聊天）；
 *  - 人物卡/梗都有条数与长度硬顶，避免注入把 prompt 吃满；
 *  - 纯存取 + 一个可注入 fetch 的整理函数，方便离线测试（不联网）。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GroupPromise {
  /** 谁答应的 */
  by: string;
  text: string;
  at: number;
}

export interface GroupQuestion {
  /** 谁问的 */
  by: string;
  text: string;
  at: number;
}

export interface GroupMeme {
  /** 原样短语/梗 */
  text: string;
  meaning?: string;
}

export interface GroupPersonCard {
  name: string;
  /** 一句话：是谁 / 和群里的关系 */
  note?: string;
  /** 常聊什么 */
  topics?: string[];
  /** 说话特点 */
  traits?: string[];
}

export interface GroupTopic {
  title: string;
  summary?: string;
  participants?: string[];
  keywords?: string[];
}

export interface GroupMemory {
  version: 1;
  chat: string;
  /** 当前话题短名 */
  topic?: string;
  /** 一句话说清这一段在聊什么（要写出比喻背后的意思） */
  summary?: string;
  participants?: string[];
  promises: GroupPromise[];
  questions: GroupQuestion[];
  memes: GroupMeme[];
  cards: GroupPersonCard[];
  /** v6.1：同时在聊的 2–4 个话题（由模型归纳，供多话题卡用） */
  topics?: GroupTopic[];
  updatedAt: number;
  /** 生成时的轻量话题指纹：下次话题变了可以提前重整理 */
  lastTopicHash?: string;
  /** 这次整理看到的最新一条消息时间 */
  lastMsgAt?: number;
}

export interface GroupMemoryMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
  at?: number;
}

export interface GroupSummaryOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  /** 测试注入；默认全局 fetch */
  fetchImpl?: typeof fetch;
  now?: number;
}

export function emptyGroupMemory(chat: string): GroupMemory {
  return { version: 1, chat, promises: [], questions: [], memes: [], cards: [], updatedAt: 0 };
}

/** 会话名 → 文件名（中文名不适合直接当文件名；保留可读前缀方便排查）。 */
export function groupMemoryFile(dir: string, chat: string): string {
  const hash = createHash("sha1").update(chat, "utf8").digest("hex").slice(0, 12);
  const safe = String(chat ?? "").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 24) || "chat";
  return join(dir, `${safe}-${hash}.json`);
}

export class GroupMemoryStore {
  readonly #dir: string;
  #cache = new Map<string, GroupMemory>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  get dir(): string {
    return this.#dir;
  }

  load(chat: string): GroupMemory {
    const hit = this.#cache.get(chat);
    if (hit) return hit;
    let mem = emptyGroupMemory(chat);
    const file = groupMemoryFile(this.#dir, chat);
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as GroupMemory;
        if (raw && raw.version === 1) {
          mem = {
            ...emptyGroupMemory(chat),
            ...raw,
            chat,
            promises: Array.isArray(raw.promises) ? raw.promises : [],
            questions: Array.isArray(raw.questions) ? raw.questions : [],
            memes: Array.isArray(raw.memes) ? raw.memes : [],
            cards: Array.isArray(raw.cards) ? raw.cards : [],
          };
        }
      } catch {
        // 坏文件当没有：记忆不能成为起不来的理由
      }
    }
    this.#cache.set(chat, mem);
    return mem;
  }

  /** 整份替换（整理结果）并落盘。 */
  put(chat: string, memory: GroupMemory): GroupMemory {
    const next: GroupMemory = {
      ...emptyGroupMemory(chat),
      ...memory,
      version: 1,
      chat,
      updatedAt: memory.updatedAt || Date.now(),
    };
    this.#cache.set(chat, next);
    this.save(chat);
    return next;
  }

  save(chat: string): void {
    const mem = this.load(chat);
    const file = groupMemoryFile(this.#dir, chat);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(mem, null, 2), "utf8");
    renameSync(tmp, file);
  }
}

/**
 * 是否该重新整理：
 *  - 从没整理过 → 是；
 *  - 距上次 ≥ refreshMs → 是；
 *  - 话题指纹变了（且上次记过指纹）→ 是。
 */
export function shouldRefreshGroupMemory(
  memory: GroupMemory,
  topicHash: string,
  now: number,
  refreshMs: number,
  onTopicSwitch = true,
): boolean {
  if (!memory.updatedAt) return true;
  if (now - memory.updatedAt >= refreshMs) return true;
  if (onTopicSwitch && memory.lastTopicHash && topicHash && memory.lastTopicHash !== topicHash) return true;
  return false;
}

/** 给人看的紧凑文本（注入简报）；没有有价值内容时返回空串。 */
export function renderGroupMemory(memory: GroupMemory, maxChars = 600): string {
  const lines: string[] = [];
  const topic = String(memory.topic ?? "").trim();
  const summary = String(memory.summary ?? "").trim();
  if (topic) lines.push(`这个群最近在聊「${topic}」${summary ? `：${summary}` : ""}`);
  else if (summary) lines.push(`这个群最近：${summary}`);

  const participants = (memory.participants ?? []).map((x) => String(x).trim()).filter(Boolean).slice(0, 8);
  if (participants.length > 0) lines.push(`常说话的人：${participants.join("、")}`);

  for (const p of memory.promises.slice(0, 3)) {
    if (p.text) lines.push(`- ${p.by || "有人"}答应过：${p.text}`);
  }
  for (const q of memory.questions.slice(0, 3)) {
    if (q.text) lines.push(`- ${q.by || "有人"}问的「${q.text}」还没人答`);
  }
  const memes = memory.memes.filter((m) => m.text).slice(0, 4);
  if (memes.length > 0) {
    lines.push(`群里的梗：${memes.map((m) => (m.meaning ? `${m.text}（${m.meaning}）` : m.text)).join("；")}`);
  }
  const cards = memory.cards.filter((c) => c.name).slice(0, 5);
  if (cards.length > 0) {
    lines.push("人物：");
    for (const c of cards) {
      const bits = [c.note, ...(c.topics ?? []).map((t) => `常聊${t}`), ...(c.traits ?? [])].filter(Boolean).slice(0, 3);
      lines.push(`- ${c.name}：${bits.join("；") || "（还不了解）"}`);
    }
  }

  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return text;
}

const SYSTEM = [
  "你是群聊记忆整理器。只输出一个 JSON 对象，不要解释、不要 Markdown。",
  '格式：{"topics":[{"title":"话题短标题","summary":"一句话","participants":["昵称"],"keywords":["词"]}],"topic":"最主要的话题短名","summary":"一句话","participants":["昵称"],"promises":[{"by":"谁","text":"答应的事"}],"questions":[{"by":"谁","text":"问的什么"}],"memes":[{"text":"梗/口头禅原文","meaning":"意思"}],"cards":[{"name":"昵称","note":"是谁/关系","topics":["常聊"],"traits":["说话特点"]}]}',
  "topics：2–4 条**同时**在聊的话题，按最近活跃排序；title ≤12 字，summary ≤60 字；同一件事合并，只写还在聊的。",
  "topic/summary：最主要那个话题的短名和一句话（可以跟 topics[0] 一致）。",
  "participants：最近说话最多的群友昵称，最多 8 个；**不要写「我」或「主人」**（那是账号本人）。",
  "promises：只收明确答应的（「明天发你」「我去问问」），最多 3 条。",
  "questions：只收明确问了、群里还没人答的，最多 3 条。",
  "memes：群里反复出现的梗/口头禅/称呼，最多 4 条；拿不准就留空。",
  "cards：最近说话最多的几个群友，最多 5 个；**不要给「我」或「主人」建卡**；note 一句话说清是谁，topics/traits 各最多 3 条。",
  "不要编造。没有的内容给空数组或省略。",
].join("\n");

function clip(text: unknown, max: number): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function parseObject(text: string): Record<string, unknown> | null {
  const s = String(text ?? "").trim();
  if (!s) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fenced ? fenced[1]! : s;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 用本地/兼容接口的 qwen 整理一份群体记忆。
 * 网络/模型/JSON 任何一步失败都返回 null，不抛错。
 */
export async function summarizeGroup(
  input: { chat: string; messages: GroupMemoryMessage[] },
  opts: GroupSummaryOptions,
): Promise<GroupMemory | null> {
  if (!opts.baseUrl || !opts.model) return null;
  const rows = (input.messages || [])
    .filter((m) => m && String(m.text ?? "").trim())
    .slice(-80)
    .map((m) => `${m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方"}：${clip(m.text, 200)}`)
    .join("\n");
  if (!rows) return null;

  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  let text = "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20000);
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0.2,
        max_tokens: 3000,
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: `会话：${input.chat}\n\n${rows}` },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    text = json?.choices?.[0]?.message?.content ?? "";
  } catch {
    return null;
  }

  const parsed = parseObject(text);
  if (!parsed) return null;
  const now = opts.now ?? Date.now();

  const topics: GroupTopic[] = (Array.isArray(parsed["topics"]) ? parsed["topics"] : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({
      title: clip(x?.["title"], 20),
      ...(clip(x?.["summary"], 100) ? { summary: clip(x?.["summary"], 100) } : {}),
      ...(Array.isArray(x?.["participants"])
        ? { participants: (x["participants"] as unknown[]).map((p) => clip(p, 20)).filter(Boolean).slice(0, 6) }
        : {}),
      ...(Array.isArray(x?.["keywords"])
        ? { keywords: (x["keywords"] as unknown[]).map((k) => clip(k, 12)).filter(Boolean).slice(0, 6) }
        : {}),
    }))
    .filter((x) => x.title)
    .slice(0, 4);

  const topic = clip(parsed["topic"], 20);
  const summary = clip(parsed["summary"], 160);
  const SELF = new Set(["我", "主人", "自己"]);
  const participants = (Array.isArray(parsed["participants"]) ? parsed["participants"] : [])
    .map((x) => clip(x, 20))
    .filter((x) => Boolean(x) && !SELF.has(x))
    .slice(0, 8);

  const promises: GroupPromise[] = (Array.isArray(parsed["promises"]) ? parsed["promises"] : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({ by: clip(x?.["by"], 20), text: clip(x?.["text"], 80), at: now }))
    .filter((x) => x.text)
    .slice(0, 3);
  const questions: GroupQuestion[] = (Array.isArray(parsed["questions"]) ? parsed["questions"] : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({ by: clip(x?.["by"], 20), text: clip(x?.["text"], 80), at: now }))
    .filter((x) => x.text)
    .slice(0, 3);
  const memes: GroupMeme[] = (Array.isArray(parsed["memes"]) ? parsed["memes"] : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({ text: clip(x?.["text"], 24), ...(clip(x?.["meaning"], 40) ? { meaning: clip(x?.["meaning"], 40) } : {}) }))
    .filter((x) => x.text)
    .slice(0, 4);
  const cards: GroupPersonCard[] = (Array.isArray(parsed["cards"]) ? parsed["cards"] : [])
    .map((x) => x as Record<string, unknown>)
    .map((x) => ({
      name: clip(x?.["name"], 20),
      ...(clip(x?.["note"], 50) ? { note: clip(x?.["note"], 50) } : {}),
      ...(Array.isArray(x?.["topics"])
        ? { topics: (x["topics"] as unknown[]).map((t) => clip(t, 16)).filter(Boolean).slice(0, 3) }
        : {}),
      ...(Array.isArray(x?.["traits"])
        ? { traits: (x["traits"] as unknown[]).map((t) => clip(t, 16)).filter(Boolean).slice(0, 3) }
        : {}),
    }))
    .filter((x) => x.name && !SELF.has(x.name))
    .slice(0, 5);

  if (!topic && !summary && topics.length === 0 && participants.length === 0 && promises.length === 0 && questions.length === 0 && memes.length === 0 && cards.length === 0) {
    return null;
  }

  return {
    version: 1,
    chat: input.chat,
    ...(topic ? { topic } : {}),
    ...(summary ? { summary } : {}),
    ...(participants.length > 0 ? { participants } : {}),
    promises,
    questions,
    memes,
    cards,
    ...(topics.length > 0 ? { topics } : {}),
    updatedAt: now,
    lastMsgAt: Math.max(0, ...input.messages.map((m) => Number(m.at ?? 0)).filter((n) => Number.isFinite(n))),
  };
}