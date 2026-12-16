/**
 * v6 Phase 0.4：沉默评分 —— 这一轮没说话，后来看是「对」还是「错过了」。
 *
 * 只看之后几分钟的群聊：
 *  - 有人 @/叫名字 → wrong_missed（本来该接）
 *  - 群里继续聊、但没人找她 → right（围观是对的）
 *  - 之后什么都没发生 → unknown
 */

export interface SilenceMessage {
  text: string;
  fromMe: boolean;
  at?: number;
}

export interface SilenceOutcome {
  outcome: "right" | "wrong_missed" | "unknown";
  detail: string;
  directed: boolean;
  messages: number;
}

export function scoreSilenceOutcome(input: {
  messages: SilenceMessage[];
  selfNames?: string[];
  windowMs?: number;
}): SilenceOutcome {
  const selfNames = (input.selfNames ?? []).filter(Boolean);
  const after = (input.messages ?? []).filter((m) => !m.fromMe && String(m.text ?? "").trim());
  const directed = after.some((m) => {
    const t = String(m.text ?? "").replace(/\s+/g, "");
    return selfNames.some((n) => t.includes(String(n).replace(/\s+/g, "")));
  });
  if (directed) {
    return {
      outcome: "wrong_missed",
      detail: "沉默后有人 @/叫名字，本来该接",
      directed: true,
      messages: after.length,
    };
  }
  if (after.length > 0) {
    return {
      outcome: "right",
      detail: "群里继续聊，但没人找她，围观是对的",
      directed: false,
      messages: after.length,
    };
  }
  return {
    outcome: "unknown",
    detail: "沉默后这个窗口没有新消息",
    directed: false,
    messages: 0,
  };
}