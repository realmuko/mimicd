/**
 * v6.1：多话题跟踪（纯函数）。
 *
 * 真实群聊不是一条直线：同一时间可能有三四个话题并行（游戏、工作、吃的、某个梗）。
 * 模型如果只拿到「最后 8 句」，就只能对最后一句话做反应；这里把消息归到「话题线」里，
 * 让提示词能给出 2–4 张并行的话题卡，模型先选话题再说话。
 *
 * 不依赖模型：用词面关键词 + 引用关系 + 发送者/时间连续性做轻量聚类；
 * 每 15 分钟的群体记忆（Phase 2）仍负责更深的摘要/人物卡，两边互补。
 */

import { createHash } from "node:crypto";

import { summarizeTopic } from "./topic.ts";

export interface TopicMessage {
  id?: string;
  text: string;
  from: "me" | "other" | "unknown";
  sender?: string;
  at?: number;
}

export interface TopicRecent {
  who: string;
  text: string;
}

export interface TopicCard {
  id: string;
  title: string;
  summary?: string;
  keywords: string[];
  participants: string[];
  msgIds: string[];
  recent: TopicRecent[];
  /** 旧话题被重新提起时，从 DB 回查到的更早原文（只用于渲染，不持久化） */
  history?: TopicRecent[];
  startAt: number;
  endAt: number;
  lastAt: number;
  heat: number;
  selfInvolved: boolean;
  /** 这个话题是她主动开起来的（她发的第一条） */
  selfStarted?: boolean;
  lastSelfAt?: number;
  /** 她开的话题到点还没人接，用来提醒「补上」 */
  followUpAt?: number;
  /** 上一次进简报的时间（避免同一个话题没新消息还反复叫醒） */
  lastBriefedAt?: number;
  reopenedAt?: number;
  status: "active" | "closed";
}

export interface UpdateTopicsOptions {
  now: number;
  /** 这么久没消息就关掉（默认 45 分钟） */
  idleCloseMs?: number;
  /** 同时保留几个活跃话题（默认 5） */
  maxActive?: number;
  /** 最多保留多少条历史话题（默认 20） */
  maxKeep?: number;
  /** 她主动开的话题，多久没人接就提醒补一句（默认 10 分钟） */
  followUpMs?: number;
  /** 一个话题最长活多久（默认 3 小时；到了且已安静 5 分钟就结束） */
  maxAgeMs?: number;
}

const DEFAULT_IDLE_CLOSE = 45 * 60_000;
const DEFAULT_MAX_ACTIVE = 5;

function topicKeywords(text: string): string[] {
  const d = summarizeTopic([{ from: "other", text }], 6);
  return d.keywords.filter((k) => k.length >= 2).slice(0, 5);
}

function quoteKeywords(text: string): string[] {
  const m = /\[引用\s*[^：:\]]*[：:]([^\]]*)\]/.exec(String(text ?? ""));
  return m?.[1] ? topicKeywords(m[1]) : [];
}

function topicId(title: string, startAt: number): string {
  return createHash("sha1").update(`${title}|${startAt}`).digest("hex").slice(0, 16);
}

function clip(text: string, n = 80): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function mergeSimilar(topics: TopicCard[], now: number): TopicCard[] {
  const out = [...topics];
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    if (!a || a.status !== "active") continue;
    for (let j = i + 1; j < out.length; j++) {
      const b = out[j];
      if (!b || b.status !== "active") continue;
      if (now - Math.max(a.lastAt, b.lastAt) > 10 * 60_000) continue;
      const overlap = (a.keywords ?? []).filter((k) => (b.keywords ?? []).includes(k)).length;
      if (overlap < 2) continue;
      // 同一话题的碎片：合并到更早开始的那条，保留它的标题
      a.keywords = [...new Set([...(a.keywords ?? []), ...(b.keywords ?? [])])].slice(0, 8);
      a.participants = [...new Set([...(a.participants ?? []), ...(b.participants ?? [])])].slice(0, 8);
      a.msgIds = [...new Set([...(a.msgIds ?? []), ...(b.msgIds ?? [])])];
      a.recent = [...(a.recent ?? []), ...(b.recent ?? [])].slice(-2);
      a.startAt = Math.min(a.startAt, b.startAt);
      a.endAt = Math.max(a.endAt, b.endAt);
      a.lastAt = Math.max(a.lastAt, b.lastAt);
      a.heat += b.heat;
      a.selfInvolved = a.selfInvolved || b.selfInvolved;
      if (b.selfStarted) a.selfStarted = true;
      if (b.lastSelfAt) a.lastSelfAt = Math.max(a.lastSelfAt ?? 0, b.lastSelfAt);
      if (b.followUpAt) a.followUpAt = Math.max(a.followUpAt ?? 0, b.followUpAt);
      if (b.lastBriefedAt) a.lastBriefedAt = Math.max(a.lastBriefedAt ?? 0, b.lastBriefedAt);
      if (b.reopenedAt) a.reopenedAt = a.reopenedAt ?? b.reopenedAt;
      b.status = "closed";
      out.splice(j, 1);
      j--;
    }
  }
  return out;
}

/**
 * 把一批消息并进话题线。
 *
 * - 引用关系优先：引用的是哪个话题里的原话，就归到哪个话题；
 * - 其次看关键词重合 / 同一个发送者 / 时间连续；
 * - 都没有就开一条新话题；
 * - 太旧的话题自动标 closed。
 */
export function updateTopics(
  existing: TopicCard[],
  messages: TopicMessage[],
  opts: UpdateTopicsOptions,
): TopicCard[] {
  const now = opts.now;
  const idleCloseMs = opts.idleCloseMs ?? DEFAULT_IDLE_CLOSE;
  const maxActive = opts.maxActive ?? DEFAULT_MAX_ACTIVE;
  const maxKeep = opts.maxKeep ?? 20;
  const followUpMs = opts.followUpMs ?? 10 * 60_000;
  const maxAgeMs = opts.maxAgeMs ?? 3 * 60 * 60_000;

  const topics: TopicCard[] = (existing ?? []).map((t) => ({
    ...t,
    keywords: [...(t.keywords ?? [])],
    participants: [...(t.participants ?? [])],
    msgIds: [...(t.msgIds ?? [])],
    recent: [...(t.recent ?? [])],
    status: now - (t.lastAt ?? 0) > idleCloseMs ? "closed" : t.status,
  }));

  const ordered = [...(messages ?? [])]
    .filter((m) => m && String(m.text ?? "").trim())
    .sort((a, b) => Number(a.at ?? now) - Number(b.at ?? now));

  for (const m of ordered) {
    const text = String(m.text ?? "").trim();
    if (!text) continue;
    const at = Number(m.at ?? now) || now;
    const kw = topicKeywords(text);
    const qkw = quoteKeywords(text);
    const who = m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方";

    let best: TopicCard | null = null;
    let bestScore = 0;
    for (const t of topics) {
      if (t.status !== "active") continue;
      const gap = Math.max(0, at - t.lastAt);
      if (gap > idleCloseMs) continue;
      const overlap = kw.filter((k) => t.keywords.includes(k)).length;
      const qOverlap = qkw.filter((k) => t.keywords.includes(k)).length;
      const sameSender = m.from === "other" && m.sender ? t.participants.includes(String(m.sender)) : false;
      const score =
        overlap * 3 +
        qOverlap * 3 +
        (sameSender && gap <= 10 * 60_000 ? 1 : 0) +
        (gap <= 2 * 60_000 ? 1 : 0);
      if (score > bestScore && score >= 2) {
        bestScore = score;
        best = t;
      }
    }

    // 旧话题被重新提起：过去 7 天内结束过、关键词/引用对得上，就把它重新打开，
    // 而不是当成一条全新话题（否则以前聊过的内容全丢）。
    if (!best) {
      for (const t of topics) {
        if (t.status !== "closed") continue;
        if (now - t.startAt > 7 * 24 * 60 * 60_000) continue;
        const overlap = kw.filter((k) => t.keywords.includes(k)).length;
        const qOverlap = qkw.filter((k) => t.keywords.includes(k)).length;
        const score = overlap * 3 + qOverlap * 3;
        if (score >= 3 && score > bestScore) {
          bestScore = score;
          best = t;
        }
      }
    }

    // 很短的反应（「哈哈」「好」「1」）没有关键词：并到 2 分钟内最近的话题里，别单独开一条
    if (!best && qkw.length === 0 && (kw.length === 0 || (kw.length === 1 && text.length <= 6))) {
      const latest = topics
        .filter((t) => t.status === "active" && at - t.lastAt <= 2 * 60_000)
        .sort((a, b) => b.lastAt - a.lastAt)[0];
      if (latest) {
        best = latest;
        bestScore = 2;
      }
    }

    if (best && bestScore >= 2) {
      if (best.status === "closed") {
        best.status = "active";
        best.reopenedAt = at;
      }
      const merged = [...new Set([...best.keywords, ...kw])].slice(0, 8);
      best.keywords = merged;
      if (m.from === "other" && m.sender && !best.participants.includes(String(m.sender))) {
        best.participants.push(String(m.sender));
      }
      if (m.from === "me") {
        best.selfInvolved = true;
        best.lastSelfAt = at;
        if (best.selfStarted) best.followUpAt = at + followUpMs;
      } else if (m.from === "other" && best.lastSelfAt && at > best.lastSelfAt) {
        // 有人接她的话了，不用再按「自己开的话题没人接」提醒
        best.followUpAt = 0;
      }
      if (m.id) best.msgIds.push(m.id);
      best.recent.push({ who, text: clip(text) });
      best.recent = best.recent.slice(-2);
      best.heat += 1;
      best.lastAt = at;
      best.endAt = at;
      continue;
    }

    const title = kw.slice(0, 2).join("·") || clip(text, 12);
    topics.push({
      id: topicId(title, at),
      title,
      keywords: kw,
      participants: m.from === "other" && m.sender ? [String(m.sender)] : m.from === "me" ? ["我"] : [],
      msgIds: m.id ? [m.id] : [],
      recent: [{ who, text: clip(text) }],
      startAt: at,
      endAt: at,
      lastAt: at,
      heat: 1,
      selfInvolved: m.from === "me",
      ...(m.from === "me"
        ? { selfStarted: true, lastSelfAt: at, followUpAt: at + followUpMs }
        : {}),
      status: "active",
    });
  }

  // 关掉太旧的 / 聊太久的（话题要有结束，不能无限续）
  for (const t of topics) {
    if (t.status !== "active") continue;
    if (now - t.lastAt > idleCloseMs) {
      t.status = "closed";
      continue;
    }
    if (now - t.startAt > maxAgeMs && now - t.lastAt > 5 * 60_000) t.status = "closed";
  }

  // 词面聚类容易把同一件事拆成两三条：先合并高度重合的碎片
  const mergedTopics = mergeSimilar(topics, now);
  topics.length = 0;
  topics.push(...mergedTopics);

  // 活跃话题太多：留最近/最热的 maxActive 个
  const active = topics.filter((t) => t.status === "active").sort((a, b) => b.lastAt - a.lastAt);
  for (const t of active.slice(maxActive)) t.status = "closed";

  const kept = [...topics]
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, maxKeep)
    .sort((a, b) => a.startAt - b.startAt);
  return kept;
}

/** 给提示词看的话题卡（2–4 条，太多模型会贪）。没有活跃话题返回空串。 */
export function renderTopicCards(topics: TopicCard[], now: number, max = 4): string {
  const active = (topics ?? [])
    .filter((t) => t.status === "active")
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, max);
  if (active.length === 0) return "";

  const lines: string[] = [];
  lines.push("群里现在同时在聊这些（不是一条线，先选一个话题；别逐条点评最后几句）：");
  for (let i = 0; i < active.length; i++) {
    const t = active[i]!;
    const mins = Math.max(0, Math.round((now - t.lastAt) / 60_000));
    const recent = t.lastAt ? `${mins} 分钟前` : "";
    const people = t.participants.slice(0, 4).join("、") || "群友";
    const waiting = Boolean(t.selfStarted) && Number(t.lastSelfAt ?? 0) >= Number(t.lastAt ?? 0);
    lines.push(
      `[${i + 1}] ${t.title || "未命名话题"}（${people} · ${t.heat} 条${recent ? ` · 最近 ${recent}` : ""}）${t.selfInvolved ? " · 你也说过话" : ""}${waiting ? " · 你开的头，还没人接" : ""}${t.reopenedAt ? " · 旧话题重新提起" : ""}`,
    );
    for (const r of t.recent.slice(-2)) lines.push(`    ${r.who}：${r.text}`);
    for (const r of (t.history ?? []).slice(0, 3)) lines.push(`    （以前聊过）${r.who}：${r.text}`);
  }
  let text = lines.join("\n");
  if (text.length > 900) text = `${text.slice(0, 899)}…`;
  return text;
}