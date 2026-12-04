/**
 * 语义记忆抽取（v4.1 P2 增强）：让模型读一遍这一段，写出「到底在聊什么」和少数几条硬事实。
 *
 * 为什么需要它：规则抽取只认字面句式，一群人用比喻说同一个话题时，它抽出来的"事实"语义对不上。
 * 这里把「话题」交给模型概括；「事实」仍然过一道硬校验 —— quote 必须一字不差出现在原文里，
 * 否则丢弃。比喻、反讽、玩笑因此进不了事实层。
 *
 * 兼容任何 OpenAI 兼容接口（百炼 DashScope、DeepSeek、本地 vLLM 都行）。
 * 失败不抛、不重试、不影响聊天：记忆是锦上添花，不能拖垮主链路。
 */

import type { Fact, Thread } from "./store.ts";

export interface LlmOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SemanticMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
  at?: number;
}

export interface SemanticResult {
  topics: Thread[];
  facts: Fact[];
  /** 模型给了、但 quote 对不上原文而丢掉的条数（观察用） */
  dropped: number;
}

const SYSTEM = [
  "你是聊天记忆整理器。只输出一个 JSON 对象，不要解释、不要 Markdown。",
  '格式：{"topics":[{"topic":"短名","summary":"一句话说清这一段在聊什么","participants":["昵称"]}],"facts":[{"subject":"谁","key":"名字/工作/城市/宠物/喜欢/约定/状态","value":"事实","quote":"原文里一字不差的一句","confidence":0.8}]}',
  "topics：最多 2 条。summary 要写**比喻背后的意思**，不是复述原话。",
  "facts：最多 3 条。只收明确说过的自述或约定；quote 必须逐字来自原文；比喻、反讽、玩笑、猜测一律不记。",
  "没有值得记的就输出 {\"topics\":[],\"facts\":[]}。",
].join("\n");

export async function extractSemantic(
  messages: SemanticMessage[],
  chat: string,
  opts: LlmOptions,
): Promise<SemanticResult> {
  const empty: SemanticResult = { topics: [], facts: [], dropped: 0 };
  const rows = (messages || [])
    .filter((m) => m && String(m.text ?? "").trim())
    .slice(-40)
    .map((m) => `${m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方"}：${String(m.text).trim()}`)
    .join("\n");
  if (!rows) return empty;
  if (!opts.baseUrl || !opts.model) return empty;

  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = {
    model: opts.model,
    temperature: 0.2,
    max_tokens: 1600,
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: `会话：${chat}\n\n${rows}` },
    ],
  };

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
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return empty;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    text = json?.choices?.[0]?.message?.content ?? "";
  } catch {
    return empty;
  }

  const parsed = parseJsonBlock(text);
  if (!parsed) return empty;

  const now = Date.now();
  const droppedTopics: Thread[] = [];
  const topics: Thread[] = [];
  const rawTopics = (Array.isArray(parsed.topics) ? parsed.topics.slice(0, 2) : []) as Array<Record<string, unknown>>;
  for (const t of rawTopics) {
    const topic = String(t?.topic ?? "").trim().slice(0, 30);
    const summary = String(t?.summary ?? "").trim().slice(0, 160);
    if (!topic) continue;
    topics.push({
      topic,
      ...(summary ? { summary } : {}),
      ...(Array.isArray(t?.participants) && t.participants.length
        ? { participants: t.participants.slice(0, 8).map((x: unknown) => String(x)) }
        : {}),
      startedAt: now,
      lastAt: now,
      status: "open",
    });
  }

  let dropped = 0;
  const facts: Fact[] = [];
  const rawFacts = (Array.isArray(parsed.facts) ? parsed.facts.slice(0, 3) : []) as Array<Record<string, unknown>>;
  for (const f of rawFacts) {
    const subject = String(f?.subject ?? "").trim().slice(0, 40);
    const key = String(f?.key ?? "").trim().slice(0, 30);
    const value = String(f?.value ?? "").trim().slice(0, 120);
    const quote = String(f?.quote ?? "").trim();
    const confidence = Math.max(0, Math.min(1, Number(f?.confidence) || 0));
    if (!subject || !key || !value || confidence < 0.7) {
      dropped++;
      continue;
    }
    if (!quote || !rows.includes(quote)) {
      dropped++;
      continue;
    }
    facts.push({
      subject,
      key,
      value,
      kind: f?.kind === "state" || f?.kind === "event" || f?.kind === "relation" ? f.kind : "trait",
      validFrom: now,
      confidence,
      evidence: { chat, at: now, quote: quote.slice(0, 160) },
    });
  }
  void droppedTopics;
  return { topics, facts, dropped };
}

/** 从模型输出里抠 JSON：允许 ```json 包裹、前后带解释。 */
export function parseJsonBlock(text: string): { topics?: unknown[]; facts?: unknown[] } | null {
  const raw = String(text ?? "");
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fence?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(candidate.slice(start, end + 1));
    if (!j || typeof j !== "object") return null;
    return j as { topics?: unknown[]; facts?: unknown[] };
  } catch {
    return null;
  }
}