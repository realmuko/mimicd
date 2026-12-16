/**
 * 脑子：把「最近的对话」变成「一句回复」。
 *
 * 可插拔：
 *  - ScriptedBrain：确定性，给测试与冒烟用；
 *  - HttpBrain：任何 OpenAI 兼容的 /chat/completions（DeepSeek、本地 vLLM、网关都行）。
 *
 * 引擎不关心是谁在说话——它只要一段文本，发不发由策略管。
 */

import type { Side } from "../world/state.ts";

export interface BrainMessage {
  from: Side;
  text: string;
  /** 群聊里的发送者昵称，用来区分「对方」到底是群里哪个人 */
  sender?: string;
  /** from="me" 时：true=机器人自己发的；false=账号本人（主人）发的 */
  self?: boolean;
  /** PC 库的 local_id / 消息时间（图片快路径和「太旧」判断用） */
  localId?: number;
  at?: number;
}

export interface BrainContext {
  chat: string;
  messages: BrainMessage[];
  /** 会话是群还是私聊，影响称呼与语气 */
  kind?: "group" | "dm" | "unknown";
  /** 群聊里没 @ 我，需要自己判断要不要接话 */
  needsJudgment?: boolean;
  /**
   * v4.1 情景包（已经渲染成文本）。只有 PC 路径会有：时间轴、断点、引用、
   * 「我最后说的是什么」都在里面。缺省时主模型走旧的「最近 12 条」渲染。
   */
  context?: string;
  /** v4.1 记忆：跨天的事实与没闭合的话题（已经渲染成短文本，有硬顶） */
  memory?: string;
  /** 这条不是"接话"，是引擎攒出来的主动搭话机会（模型自己决定说不说） */
  proactive?: boolean;
  /** 4.2 会话状态：这段在聊什么 */
  topic?: string;
  /** 4.2 会话状态：我想说但这次没说的 */
  wantToSay?: string;
  /** 群里最近常出现的表达/梗（自动取样，注入几条给模型"可以用"） */
  slang?: string[];
  /** 这批里有直接点我名：提示词要求至少给一个回合 */
  directed?: boolean;
  /** v5：从群里真实素材检索出来的「接话实录 + 画像」 */
  styleLearn?: string;
  /** 引擎对当前话题的摘要（关键词） */
  topicKeywords?: string[];
  /** 这条像在问具体事实，桥接会先联网查一轮 */
  needSearch?: boolean;
  /** PC 快路径：这个会话在微信缓存里的 hash（md5(会话 id)），用来定位缩略图 */
  pcHash?: string;
  /**
   * v6 Phase 1：这是一次「定时简报」，不是每条都必须回的消息。
   * 桥接会把提示词的第一步改成选择：不说话（无需工具，默认）/ 接一句。
   */
  briefing?: boolean;
  /** v6.1：topic=话题有新进展才叫醒；interval=旧的固定间隔 */
  briefingMode?: "topic" | "interval";
  /** 简报模式下：账号本人上一条发出的原话（别重复、也别接自己的话） */
  lastOwn?: string;
  /** 两次简报之间的最短间隔（分钟），给提示词交代节奏 */
  briefingGapMin?: number;
  /** 这份简报里攒了多少条新消息 */
  newMessageCount?: number;
  /**
   * v6 Phase 2：群体记忆（当前话题 / 参与人 / 答应的事 / 没答的问题 / 梗 / 人物卡），
   * 已渲染成紧凑文本。给提示词当背景，不要逐条复述。
   */
  groupMemory?: string;
  /**
   * v6.1：这一拍是「接着她的话聊」还是「围观群聊」。
   * active = 有人回她/引用她/@她、或私聊里对方在等回答：可以按对话节奏接；
   * idle = 群里闲聊：默认不说。
   */
  conversation?: "active" | "idle";
  /** v6.1：群里同时在聊的 2–4 个话题卡（引擎从 topics 表整理）。模型先选话题再回。 */
  topics?: string;
}

export interface Brain {
  readonly name: string;
  reply(ctx: BrainContext): Promise<string>;
}

export interface ScriptedBrainOptions {
  /** 模板：{chat} {last} {n} */
  template?: string;
  /** 附加延迟，模拟思考 */
  delayMs?: number;
}

export class ScriptedBrain implements Brain {
  readonly name = "scripted";
  readonly #template: string;
  readonly #delayMs: number;

  constructor(opts: ScriptedBrainOptions = {}) {
    this.#template = opts.template ?? "收到「{last}」，我想想怎么说～";
    this.#delayMs = opts.delayMs ?? 0;
  }

  async reply(ctx: BrainContext): Promise<string> {
    if (this.#delayMs > 0) await new Promise((r) => setTimeout(r, this.#delayMs));
    const last = [...ctx.messages].reverse().find((m) => m.from === "other")?.text ?? "";
    return this.#template
      .replace(/\{chat\}/g, ctx.chat)
      .replace(/\{last\}/g, last)
      .replace(/\{n\}/g, String(ctx.messages.length));
  }
}

export interface HttpBrainOptions {
  /** 完整的 chat/completions 地址，或到 /v1 为止的 base */
  url: string;
  model: string;
  apiKey?: string;
  /** 人设与说话风格 */
  system?: string;
  timeoutMs?: number;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
  maxTokens?: number;
  temperature?: number;
}

export class HttpBrain implements Brain {
  readonly name = "http";
  readonly #opts: HttpBrainOptions;

  constructor(opts: HttpBrainOptions) {
    this.#opts = opts;
  }

  async reply(ctx: BrainContext): Promise<string> {
    const fetchImpl = this.#opts.fetchImpl ?? fetch;
    const url = this.#opts.url.endsWith("/chat/completions")
      ? this.#opts.url
      : `${this.#opts.url.replace(/\/$/, "")}/chat/completions`;

    const transcript = ctx.messages
      .slice(-8)
      .map((m) => `${m.from === "me" ? "我" : m.from === "other" ? "对方" : "系统"}：${m.text}`)
      .join("\n");
    const last = ctx.messages[ctx.messages.length - 1];

    const system =
      this.#opts.system ??
      "你在手机上用自己的微信号和人聊天。只回一句自然的口语，不要解释、不要加引号、不要超过 60 字。";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#opts.timeoutMs ?? 20000);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.#opts.apiKey ? { authorization: `Bearer ${this.#opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.#opts.model,
          temperature: this.#opts.temperature ?? 0.7,
          max_tokens: this.#opts.maxTokens ?? 120,
          messages: [
            { role: "system", content: system },
            {
              role: "user",
              content: [
                `会话：${ctx.chat}（${ctx.kind ?? "unknown"}）`,
                transcript,
                "",
                `最后一条是${last?.from === "me" ? "我" : "对方"}说的。`,
                ctx.needsJudgment ? "这是群聊，对方没有 @ 你：只有你觉得这句话适合你接，才回；不想接就回空字符串。" : "如果最后一条是对方说的，直接给出你要回的那一句；如果是我说的，回复空字符串。",
              ].join("\n"),
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content?.trim() ?? "";
      if (!text) throw new Error("模型返回空内容");
      return sanitizeReply(text);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 模型爱加引号/前缀，这里统一收拾干净；顺手压掉换行。 */
export function sanitizeReply(text: string): string {
  let out = text.trim().replace(/^["'「『]|["'」』]$/g, "").replace(/\s*\n+\s*/g, " ").trim();
  out = out.replace(/^(回复|答复)[:：]\s*/, "");
  return out.slice(0, 200);
}