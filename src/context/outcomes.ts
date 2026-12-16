/**
 * v6 Phase 0.5：零人工反馈 —— 用回复后的群聊反应给这次发言打分。
 *
 * 不调模型、不靠人点按钮：发送后 5～10 分钟里，群里有没有人接、引用、@ 她、
 * 还是完全无视，就是最直接的信号。这里只做纯计算，读写 DB 由引擎负责。
 */

export interface OutcomeMessage {
  text: string;
  fromMe: boolean;
  at?: number;
  sender?: string;
}

export interface OutcomeInput {
  replyText: string;
  replyAt: number;
  messages: OutcomeMessage[];
  /** 5 分钟内接话算正常响应；10 分钟还没人理算弱负反馈 */
  windowMs?: number;
  selfNames?: string[];
}

export interface ReplyOutcome {
  replies: number;
  mentions: number;
  quotes: number;
  firstReplyMs?: number;
  score: number;
  label: "auto_reply" | "auto_engaged" | "auto_ignored";
  detail: string;
}

function norm(s: string): string {
  return String(s ?? "").replace(/\s+/g, "").trim();
}

/**
 * 打分规则（先保守，只用来观察）：
 *  - 10 分钟内没人接：0，auto_ignored
 *  - 有人接：1；5 分钟内接 +0.5；被引用/被 @/叫名字 再 +0.5，最高 2
 */
export function scoreReplyOutcome(input: OutcomeInput): ReplyOutcome {
  const windowMs = input.windowMs ?? 10 * 60_000;
  const selfNames = (input.selfNames ?? []).filter(Boolean);
  const replyNorm = norm(input.replyText);
  const quoteProbe = replyNorm.slice(0, Math.min(8, replyNorm.length));
  const after = (input.messages ?? []).filter(
    (m) => !m.fromMe && norm(m.text) && Number(m.at ?? 0) >= input.replyAt,
  );
  const replies = after.length;
  if (replies === 0) {
    return {
      replies: 0,
      mentions: 0,
      quotes: 0,
      score: 0,
      label: "auto_ignored",
      detail: "10 分钟内没人接",
    };
  }

  const first = after[0]!;
  const firstReplyMs = Math.max(0, Number(first.at ?? 0) - input.replyAt);
  const mentions = after.filter((m) => {
    const t = norm(m.text);
    return selfNames.some((n) => t.includes(n)) || /@\S+/.test(t) && selfNames.some((n) => t.includes(n));
  }).length;
  const quotes = after.filter((m) => {
    const t = norm(m.text);
    return t.includes("[引用") && quoteProbe.length >= 4 && t.includes(quoteProbe);
  }).length;

  let score = 1;
  if (firstReplyMs <= 5 * 60_000) score += 0.5;
  if (mentions > 0 || quotes > 0) score += 0.5;
  score = Math.min(2, score);
  const label = mentions > 0 || quotes > 0 ? "auto_engaged" : "auto_reply";
  return {
    replies,
    mentions,
    quotes,
    firstReplyMs,
    score,
    label,
    detail: `${Math.round(firstReplyMs / 1000)}s 后有人接${mentions ? "，被 @" : ""}${quotes ? "，被引用" : ""}`,
  };
}