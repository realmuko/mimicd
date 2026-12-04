/**
 * 4.2 的「计划」：模型这一回合不直接吐正文，而是先说要怎么回。
 *
 * 为什么（2026-12-01）：4.1 的契约是「引擎决定回不回 → 模型写一句」，所以每条都是接最新那句、
 * 一次只出一句。成熟插件的差别在回合：先计划（说不说、接哪句、分几点、要不要过会儿补），
 * 再执行。这个文件只做**校验**，执行在 server 的 /pending/plan。
 */

export interface PlanMessage {
  text?: string;
  stickerMood?: string;
  /** 这条之前停多久（毫秒）：模拟打字/想一下，第一条忽略 */
  afterMs?: number;
}

export interface Plan {
  speak: boolean;
  /** 接的是哪条（给人看的描述，进事件流） */
  replyTo?: string;
  /** 这一回合在聊什么（写回会话状态） */
  topic?: string;
  /** 我想说但这次没说的（下次接着） */
  wantToSay?: string;
  /** 对这段话题懂不懂：yes / no / guess（不懂就别装懂） */
  know?: "yes" | "no" | "guess";
  /** 这一回合想干嘛：接梗 / 附和 / 问回去 / 说自己的事 / 不懂就问 / 不接 */
  intent?: string;
  messages: PlanMessage[];
  reason?: string;
}

export interface PlanLimits {
  maxMessages?: number;
  maxReplyChars?: number;
  /** 单条最多停多久（默认 60s，最多合起来 180s） */
  maxDelayMs?: number;
  maxTotalDelayMs?: number;
}

export interface PlanCheck {
  ok: boolean;
  plan?: Plan;
  error?: string;
}

export function normalizePlan(raw: unknown, limits: PlanLimits = {}): PlanCheck {
  const maxMessages = Math.max(1, Math.min(5, limits.maxMessages ?? 3));
  const maxReplyChars = Math.max(10, Math.min(2000, limits.maxReplyChars ?? 200));
  const maxDelay = Math.max(0, Math.min(120_000, limits.maxDelayMs ?? 60_000));
  const maxTotal = Math.max(0, Math.min(300_000, limits.maxTotalDelayMs ?? 180_000));

  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const speak = o.speak !== false;
  const reason = o.reason === undefined ? undefined : String(o.reason).slice(0, 120);
  const topic = o.topic === undefined ? undefined : String(o.topic).trim().slice(0, 30);
  const wantToSay = o.wantToSay === undefined ? undefined : String(o.wantToSay).trim().slice(0, 120);
  const replyTo = o.replyTo === undefined ? undefined : String(o.replyTo).trim().slice(0, 80);
  const knowRaw = String(o.know ?? "").trim().toLowerCase();
  const know = knowRaw === "yes" || knowRaw === "no" || knowRaw === "guess" ? (knowRaw as "yes" | "no" | "guess") : undefined;
  const intent = o.intent === undefined ? undefined : String(o.intent).trim().slice(0, 12);

  const rawMsgs = Array.isArray(o.messages) ? o.messages.slice(0, maxMessages) : [];
  const messages: PlanMessage[] = [];
  let totalDelay = 0;
  for (const m of rawMsgs) {
    const mm = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    const text = mm.text === undefined ? "" : String(mm.text).replace(/\r/g, "").trim().slice(0, maxReplyChars);
    const stickerMood = mm.stickerMood === undefined ? "" : String(mm.stickerMood).trim().slice(0, 20);
    if (!text && !stickerMood) continue;
    let afterMs = Math.max(0, Math.min(maxDelay, Math.round(Number(mm.afterMs) || 0)));
    if (messages.length === 0) afterMs = 0; // 第一条不延迟
    if (totalDelay + afterMs > maxTotal) afterMs = Math.max(0, maxTotal - totalDelay);
    totalDelay += afterMs;
    messages.push({
      ...(text ? { text } : {}),
      ...(stickerMood ? { stickerMood } : {}),
      afterMs,
    });
  }

  if (speak && messages.length === 0) return { ok: false, error: "speak=true 但 messages 是空的" };

  return {
    ok: true,
    plan: {
      speak,
      messages: speak ? messages : [],
      ...(replyTo ? { replyTo } : {}),
      ...(topic ? { topic } : {}),
      ...(wantToSay ? { wantToSay } : {}),
      ...(reason ? { reason } : {}),
      ...(know ? { know } : {}),
      ...(intent ? { intent } : {}),
    },
  };
}

/** 计划里所有要发出去的文字（验收/日志用）。 */
export function planTexts(plan: Plan): string[] {
  return plan.messages.map((m) => m.text ?? `[表情:${m.stickerMood ?? ""}]`);
}