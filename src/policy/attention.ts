/**
 * 注意力：这一批消息值不值得「开口」。
 *
 * 为什么要有它（2026-11-30，v4.1 P1）：现在没 @ 的群聊全部原样交给主模型判断，
 * 一场热闹的群聊会把它每一轮都叫醒一次；模型看到"有梗可接"就接，于是显得话多、机械。
 * 成熟做法（MaiBot）是引擎先筛：被点名必看，其它按"基础概率 + 衰减"决定，
 * 连着看十几轮就自己歇一会儿——比固定概率像人。
 *
 * 这一层只做**判断**，不碰世界模型：预算的加减由调用方（world.spendBudget / recoverBudget）
 * 完成，这样 policy 仍然是纯函数、可离线回放。
 */

export type AttentionAction = "must" | "may" | "skip";

export interface AttentionMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
}

export interface AttentionConfig {
  enabled?: boolean;
  /** 基础预算（0..1）：相当于"一次能连着看几轮"的上限，1 ≈ 16 轮 */
  talkValue?: number;
  /** 每看一次扣多少（1/16 是 MaiBot 的取值） */
  decay?: number;
  /** 预算耗尽后歇几轮（默认 16；调小=更活跃） */
  restRounds?: number;
}

export interface AttentionInput {
  kind: "group" | "dm" | "unknown";
  messages: AttentionMessage[];
  selfNames: string[];
  /** 当前剩余预算（0..1）；undefined 当成满 */
  budget?: number;
  /** 还要歇几轮（>0 时一律 skip，等歇完再恢复预算） */
  rest?: number;
  now: number;
}

export interface AttentionResult {
  action: AttentionAction;
  reason: string;
  /** 命中「必须看」的原因（@ / 引用我 / 提到名字 / 私聊） */
  signals: string[];
}

/** 一条消息是不是在叫我：@名字 / 正文提到名字 / 引用我的话。 */
export function callsMe(text: string, selfNames: string[]): string[] {
  const t = String(text ?? "");
  const hits: string[] = [];
  if (/@\s*[^\s，。！？]{1,20}/.test(t)) hits.push("at");
  for (const n of selfNames) {
    if (n && t.includes(n)) {
      hits.push(`name:${n}`);
      break;
    }
  }
  // 引用回复：`[引用 阿鱼：…]` —— 引用的是我说的，就算在跟我说话
  const q = /^\[引用\s*([^：:\]]*)[：:]/.exec(t);
  if (q) {
    const who = (q[1] ?? "").trim();
    if (who && selfNames.some((n) => who.includes(n))) hits.push("quote-me");
  }
  return hits;
}

/**
 * 打分。**注意**：这里不判断"该不该回"，只判断"值不值得看"：
 * — must：点名/引用/私聊，必须进判断；
 * — may：没点名，但可以交给主模型自己决定接不接（保留现在的行为）；
 * — skip：预算用完了，这一轮先歇着。
 */
export function scoreAttention(input: AttentionInput, cfg: AttentionConfig = {}): AttentionResult {
  if (input.kind === "dm") {
    return { action: "must", reason: "私聊", signals: ["dm"] };
  }

  const signals: string[] = [];
  for (const m of input.messages) {
    if (m.from !== "other") continue;
    for (const s of callsMe(m.text, input.selfNames)) if (!signals.includes(s)) signals.push(s);
  }
  if (signals.length > 0) {
    return { action: "must", reason: `被点名（${signals.join("/")}）`, signals };
  }

  const rest = Math.max(0, Math.round(Number(input.rest) || 0));
  if (rest > 0) {
    return { action: "skip", reason: `连着看了很多轮，先歇一会（还剩 ${rest} 轮）`, signals: [] };
  }

  const talkValue = clamp01(cfg.talkValue ?? 1);
  const budget = input.budget === undefined ? talkValue : clamp01(input.budget);
  if (budget <= 0) {
    return { action: "skip", reason: "连着看了很多轮，先歇一会（预算用完）", signals: [] };
  }

  return { action: "may", reason: "没被点名，交给主模型判断要不要接", signals: [] };
}

function clamp01(n: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}