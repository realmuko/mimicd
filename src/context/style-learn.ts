/**
 * v5 · 风格模仿：直接从群里的真实聊天素材学「这个群的人怎么说话」。
 *
 * 为什么（2026-12-01）：规则/禁令改来改去都只能压输出；真正有效的拟人是**拿群友的原话当范本**。
 * 做法不是训练模型（贵且慢），而是每个群建一个小语料库：
 *   - 从历史里抽「前几句 → 某个群友怎么回」的对照；
 *   - 按当前上下文做词面检索（中文用二元组），挑几条最像的实录塞进提示词；
 *   - 同时算一份群聊画像（长度中位数、短句比例、问句比例、句号使用率、笑声频率）。
 *
 * 纯函数，输入是 PC 读到的消息；不做 IO、不调模型。
 */

import { tokens } from "../memory/store.ts";

export interface LearnMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
  at?: number;
}

export interface StylePair {
  /** 前面 2~3 条（谁说的 + 内容），拼成一段 */
  ctx: string;
  /** 群友的一句回复（短、非链接/图片） */
  reply: string;
  sender: string;
  at: number;
}

export interface StyleProfile {
  /** 回复长度中位数 */
  medianLen: number;
  /** ≤6 字的比例 */
  shortRatio: number;
  /** 带问号/吗呢的比例 */
  questionRatio: number;
  /** 结尾带句号的比例（真人一般很低） */
  periodRatio: number;
  /** 含笑/哈哈/草 的比例 */
  laughRatio: number;
  /** 最常出现的短句（2~6 字） */
  topPhrases: string[];
}

export interface StyleLearn {
  examples: StylePair[];
  profile: StyleProfile | null;
}

const MAX_CTX = 3;

function clean(t: unknown): string {
  return String(t ?? "").replace(/\s+/g, " ").trim();
}

function usableReply(t: string): boolean {
  if (t.length < 1 || t.length > 30) return false;
  if (/^\[/.test(t)) return false;
  if (/https?:|www\.|\.com|\.cn/i.test(t)) return false;
  if (/^[0-9:：\-/. ]+$/.test(t)) return false;
  return true;
}

/**
 * 从消息流里抽「上下文 → 群友回复」的对照。
 * 只用**别人的**消息当示例：用她自己的旧话当范本，只会强化现有毛病。
 */
export function buildPairs(messages: LearnMessage[], opts: { max?: number } = {}): StylePair[] {
  const max = Math.max(10, Math.min(1000, opts.max ?? 300));
  const rows = (messages || []).filter((m) => m && clean(m.text));
  const out: StylePair[] = [];
  for (let i = 1; i < rows.length; i++) {
    const cur = rows[i]!;
    if (cur.from !== "other") continue;
    const reply = clean(cur.text);
    if (!usableReply(reply)) continue;
    // 同一个人连发第二条不是「接话」，是独白；拿它当范例会教出复读/自说自话
    const prev = rows[i - 1];
    if (prev && prev.from === "other" && cur.sender && prev.sender && String(prev.sender) === String(cur.sender)) {
      continue;
    }
    const ctxParts: string[] = [];
    for (let j = Math.max(0, i - MAX_CTX); j < i; j++) {
      const m = rows[j]!;
      const text = clean(m.text);
      if (!text) continue;
      const who = m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方";
      ctxParts.push(`${who}：${text.slice(0, 40)}`);
    }
    if (ctxParts.length === 0) continue;
    out.push({
      ctx: ctxParts.join(" / "),
      reply: reply.slice(0, 40),
      sender: cur.sender ? String(cur.sender) : "",
      at: Number(cur.at) || i,
    });
  }
  return out.slice(-max);
}

/** 群聊画像：让人一眼知道「这个群说话多长、用不用问号、笑不笑」。 */
export function buildProfile(messages: LearnMessage[], pairs: StylePair[]): StyleProfile | null {
  const replies = pairs.map((p) => p.reply).filter(Boolean);
  if (replies.length < 3) return null;
  const lens = replies.map((r) => r.length).sort((a, b) => a - b);
  const medianLen = lens[Math.floor(lens.length / 2)] ?? 0;
  const ratio = (fn: (s: string) => boolean) => replies.filter(fn).length / replies.length;
  const all = (messages || []).map((m) => clean(m.text)).filter(Boolean);

  const short = new Map<string, number>();
  for (const t of all) {
    if (t.length < 2 || t.length > 6) continue;
    if (/^\[/.test(t)) continue;
    short.set(t, (short.get(t) ?? 0) + 1);
  }
  const topPhrases = [...short.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([s]) => s);

  return {
    medianLen,
    shortRatio: Math.round(ratio((s) => s.length <= 6) * 100) / 100,
    questionRatio: Math.round(ratio((s) => /[?？]|吗$|呢$|嘛$/.test(s)) * 100) / 100,
    periodRatio: Math.round(ratio((s) => /[。．.]$/.test(s)) * 100) / 100,
    laughRatio: Math.round(ratio((s) => /笑|哈哈|草|绷|乐/.test(s)) * 100) / 100,
    topPhrases,
  };
}

/**
 * 按当前上下文检索最像的几条实录。
 * 中文没有空格：用二元组重叠 + 「最近优先」；不做 embedding，够用且快。
 */
export function retrieveExamples(pairs: StylePair[], query: string, k = 4): StylePair[] {
  const q = new Set(tokens(query));
  if (q.size === 0) return pairs.slice(-k);
  const scored = pairs.map((p, idx) => {
    const hay = `${p.ctx} ${p.reply}`;
    const toks = tokens(hay);
    let hit = 0;
    for (const t of toks) if (q.has(t)) hit++;
    // 词面命中为主，轻微偏新
    const recency = idx / Math.max(1, pairs.length);
    return { p, s: hit + recency * 0.5 };
  });
  return scored
    .filter((x) => x.s > 0.5)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.p);
}

/** 渲染成提示词里的一段。 */
export function renderStyleLearn(learn: StyleLearn): string {
  const { examples, profile } = learn;
  if (examples.length === 0) return "";
  const lines: string[] = [];
  if (profile) {
    const bits = [
      `回复长度中位 ${profile.medianLen} 字`,
      `${Math.round(profile.shortRatio * 100)}% 是 6 字以内`,
      `问句 ${Math.round(profile.questionRatio * 100)}%`,
      `句号收尾 ${Math.round(profile.periodRatio * 100)}%`,
      `带笑/草 ${Math.round(profile.laughRatio * 100)}%`,
    ];
    lines.push(`这个群说话的样子：${bits.join("，")}。`);
    if (profile.topPhrases.length) lines.push(`常听到：${profile.topPhrases.join(" / ")}`);
    lines.push("");
  }
  lines.push("群友是这么接话的（实录，学口气和长度，别照抄内容）：");
  for (const e of examples.slice(0, 5)) {
    lines.push(`  「${e.ctx}」→「${e.reply}」`);
  }
  return lines.join("\n");
}