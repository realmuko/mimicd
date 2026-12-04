/**
 * 记忆抽取（v4.1 P2）：从一段对话里抠出「值得记住的事实」和「没闭合的话题」。
 *
 * 这一版是**规则抽取**，不调模型：
 *  - 引擎在她每次说完话后跑一次，8 秒一拍的链路上不能等 LLM；
 *  - 只认高置信度的句式（我叫… / 我喜欢… / 我养了… / 明天发你…），宁可漏，不可编；
 *  - 以后要接 LLM 抽取，就实现同样的 `Extractor` 接口，规则版当兜底。
 *
 * 纪律：只从**原文**抠，不推测；每条都带 evidence（谁、什么时候、原话）。
 */

import type { Fact, FactKind, Thread } from "./store.ts";

export interface ExtractMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
  at?: number;
}

export interface ExtractResult {
  facts: Fact[];
  threads: Thread[];
}

export interface Extractor {
  readonly name: string;
  extract(messages: ExtractMessage[], ctx: { chat: string; now: number; selfNames?: string[] }): ExtractResult;
}

/** 事实句式的表：pattern 里用命名分组 subject，值在 value 分组。 */
const FACT_RULES: Array<{
  re: RegExp;
  key: string;
  kind: FactKind;
  confidence: number;
}> = [
  { re: /(?:我叫|叫我|名字是|称呼我)([^\s，。！？!?]{1,12})/, key: "名字", kind: "trait", confidence: 0.85 },
  { re: /我在([^\s，。！？!?]{2,12})(?:工作|上班|实习)/, key: "工作", kind: "state", confidence: 0.7 },
  { re: /我在([^\s，。！？!?]{2,12})(?:上学|读书|念书|读研)/, key: "学校", kind: "state", confidence: 0.7 },
  { re: /我住在?([^\s，。！？!?]{2,10})/, key: "住址", kind: "trait", confidence: 0.65 },
  { re: /我(?:很)?喜欢([^\s，。！？!?]{1,16})/, key: "喜欢", kind: "trait", confidence: 0.6 },
  { re: /我(?:不太)?(?:讨厌|不喜欢)([^\s，。！？!?]{1,16})/, key: "讨厌", kind: "trait", confidence: 0.6 },
  { re: /我(?:养|有)(?:了|过)?(?:一只|一个|两只|个)?(猫|狗|鸟|仓鼠|兔子|鱼)/, key: "宠物", kind: "trait", confidence: 0.75 },
  { re: /我(?:的)?生日(?:是)?([0-9]{1,2}[月.\/-][0-9]{1,2}|[^\s，。！？!?]{2,8})/, key: "生日", kind: "trait", confidence: 0.8 },
  { re: /我(换工作|辞职|搬家|分手|结婚了|毕业了|开学了)/, key: "状态", kind: "state", confidence: 0.7 },
  { re: /我(?:是|在做)([^\s，。！？!?]{1,12})(?:工程师|设计师|老师|医生|学生|程序员)/, key: "工作", kind: "state", confidence: 0.65 },
];

/** 承诺：我说过要做什么。只从「我」的消息里取。 */
const PROMISE_RE = /(明天|回头|下次|晚点|待会|一会儿|等会|后天).{0,14}(发|给你|告诉你|说|找|弄|带)/;

export class RuleExtractor implements Extractor {
  readonly name = "rules";

  extract(messages: ExtractMessage[], ctx: { chat: string; now: number; selfNames?: string[] }): ExtractResult {
    const facts: Fact[] = [];
    const threads: Thread[] = [];
    const now = ctx.now || Date.now();
    const selfNames = ctx.selfNames ?? [];

    for (const m of messages) {
      const text = String(m?.text ?? "").trim();
      if (!text || text.length > 200) continue;
      const at = m.at ?? now;
      const who = m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方";

      if (m.from === "other") {
        for (const rule of FACT_RULES) {
          const hit = rule.re.exec(text);
          if (!hit) continue;
          const value = (hit[1] ?? "").trim();
          if (!value || value.length > 20) continue;
          facts.push({
            subject: who,
            key: rule.key,
            value,
            kind: rule.kind,
            validFrom: at,
            confidence: rule.confidence,
            evidence: { chat: ctx.chat, at, quote: text.slice(0, 120) },
          });
          break; // 一条消息只取一条事实，避免"我喜欢…我养…"串味
        }
      }

      if (m.from === "me" && PROMISE_RE.test(text)) {
        threads.push({
          topic: text.slice(0, 16),
          startedAt: at,
          lastAt: at,
          status: "open",
          promise: text.slice(0, 80),
        });
      }

      // 别人在问我（@我 / 提到名字）而且是个问句：记成「还没答的问题」
      if (m.from === "other" && isQuestion(text) && asksMe(text, selfNames)) {
        threads.push({
          topic: text.slice(0, 16),
          startedAt: at,
          lastAt: at,
          status: "open",
          pendingQuestion: { by: who, text: text.slice(0, 60), at },
        });
      }
    }

    // 同一个话题只留最新一条
    const byTopic = new Map<string, Thread>();
    for (const t of threads) byTopic.set(t.topic, t);
    return { facts, threads: [...byTopic.values()] };
  }
}

/** 问句的粗判：问号 / 句尾语气词 / "在吗" 这类。 */
export function isQuestion(text: string): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (/[?？]\s*$/.test(s)) return true;
  if (/(吗|呢|嘛|么|不|没)\s*$/.test(s)) return true;
  if (/^(在吗|在不在|有人吗|咋样了|怎么样了)/.test(s)) return true;
  return false;
}

function asksMe(text: string, selfNames: string[]): boolean {
  if (/@\s*[^\s，。！？]{1,20}/.test(text)) return true;
  return selfNames.some((n) => n && text.includes(n));
}