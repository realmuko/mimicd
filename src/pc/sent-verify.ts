/**
 * v7.0：PC 发送后的本地库回查。
 *
 * 只回答一个问题：在 baseline（发送前该会话的最大 localId）之后，PC 本地库里
 * 有没有出现一条 from=me、文本完全相等的消息？
 *
 * - 查到 → `sent`（可以压过 UI 截图/模型判断的不确定）
 * - 查不到 / 库不可用 / 读表异常 → `unknown`。**不轻易说 not_sent**：微信写库有延迟，
 *   「这一秒没读到」不等于「没发出去」。上层只对按 Enter 前明确失败的 not_sent 回退手机。
 */

import type { PcChatSummary, PcMessage, PcReadResult, PcSource } from "./types.ts";
import { normalizeChatTitle } from "../act/pc-ui.ts";
import type { PcDeliveryEvidence } from "../act/pc-send.ts";

export interface PcSendBaseline {
  /** 只带 readChat 需要的字段；不依赖整个 summary 是否最新。 */
  chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">;
  maxLocalId: number;
}

export interface PcSentVerifierOptions {
  /** 轮询次数（第一次立即读，其余每次隔 pollMs）。 */
  attempts?: number;
  pollMs?: number;
  /** 每次读多少个尾部消息；默认 60。 */
  tail?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, detail: Record<string, unknown>) => void;
}

export function normalizeMessageText(text: string): string {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

export function outgoingAfter(
  messages: PcMessage[],
  text: string,
  baselineMaxLocalId: number,
  opts: { quote?: boolean } = {},
): PcMessage | undefined {
  const want = normalizeMessageText(text);
  if (!want) return undefined;
  return messages.find((m) => {
    if (m.from !== "me" || m.localId <= baselineMaxLocalId) return false;
    const got = normalizeMessageText(m.text);
    if (got === want) return true;
    // 引用回复在本地库里的文本是「[引用 某人：原话] 回复正文」；正文必须原样在末尾。
    return Boolean(opts.quote && got.includes("[引用") && got.endsWith(want));
  });
}

/** 点完表情后回查：baseline 之后有没有 from=me 的「表情」消息。 */
export function outgoingStickerAfter(messages: PcMessage[], baselineMaxLocalId: number): PcMessage | undefined {
  return messages.find((m) => m.from === "me" && m.localId > baselineMaxLocalId && m.type === "表情");
}

type MaybeReadReason = PcReadResult & { reason?: string };

export class PcDbSentVerifier {
  readonly #source: PcSource;
  readonly #attempts: number;
  readonly #pollMs: number;
  readonly #tail: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (stage: string, detail: Record<string, unknown>) => void;

  constructor(source: PcSource, opts: PcSentVerifierOptions = {}) {
    this.#source = source;
    this.#attempts = Math.max(1, Math.round(opts.attempts ?? 5));
    this.#pollMs = Math.max(0, opts.pollMs ?? 700);
    this.#tail = Math.max(5, Math.round(opts.tail ?? 60));
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = opts.log ?? (() => undefined);
  }

  /** 发送前记录该会话的本地库水位；健康检查/找不到会话时返回 null。 */
  async snapshot(chatName: string): Promise<PcSendBaseline | null> {
    try {
      const h = await this.#source.health();
      if (!h?.ok) return null;
      const chats = await this.#source.listChats(80);
      const target = normalizeChatTitle(chatName);
      const c = chats.find((x) => normalizeChatTitle(x.name) === target);
      if (!c) return null;
      const res = (await this.#source.readChat(c, 1)) as MaybeReadReason;
      if (res.reason) return null;
      const chat = { id: c.id, name: c.name, ...(c.table ? { table: c.table } : {}), ...(c.db ? { db: c.db } : {}) };
      return { chat, maxLocalId: Number(res.cursor) || 0 };
    } catch {
      return null;
    }
  }

  /** 轮询回查。只有「确实看到自己的消息且 localId 超过 baseline」才返回 sent，否则 unknown。 */
  async verify(baseline: PcSendBaseline, text: string, opts: { quote?: boolean } = {}): Promise<PcDeliveryEvidence> {
    for (let i = 0; i < this.#attempts; i++) {
      if (i > 0) await this.#sleep(this.#pollMs);
      try {
        const h = await this.#source.health();
        if (!h?.ok) continue;
        const res = (await this.#source.readChat(baseline.chat, this.#tail)) as MaybeReadReason;
        if (res.reason) continue;
        const hit = outgoingAfter(res.messages, text, baseline.maxLocalId, opts);
        if (hit) {
          this.#log("pc-db-verify.sent", { chat: baseline.chat.name, localId: hit.localId, attempt: i + 1 });
          return "sent";
        }
      } catch (err) {
        this.#log("pc-db-verify.error", { chat: baseline.chat.name, error: String((err as Error)?.message ?? err).slice(0, 160) });
      }
    }
    this.#log("pc-db-verify.unknown", { chat: baseline.chat.name, chars: normalizeMessageText(text).length, attempts: this.#attempts });
    return "unknown";
  }

  /** 表情发送后的轮询回查（与文字同样：只有确实看到新消息才 sent，否则 unknown）。 */
  async verifySticker(baseline: PcSendBaseline): Promise<PcDeliveryEvidence> {
    for (let i = 0; i < this.#attempts; i++) {
      if (i > 0) await this.#sleep(this.#pollMs);
      try {
        const h = await this.#source.health();
        if (!h?.ok) continue;
        const res = (await this.#source.readChat(baseline.chat, this.#tail)) as MaybeReadReason;
        if (res.reason) continue;
        const hit = outgoingStickerAfter(res.messages, baseline.maxLocalId);
        if (hit) {
          this.#log("pc-db-verify.sticker-sent", { chat: baseline.chat.name, localId: hit.localId, attempt: i + 1 });
          return "sent";
        }
      } catch (err) {
        this.#log("pc-db-verify.error", { chat: baseline.chat.name, error: String((err as Error)?.message ?? err).slice(0, 160) });
      }
    }
    this.#log("pc-db-verify.sticker-unknown", { chat: baseline.chat.name, attempts: this.#attempts });
    return "unknown";
  }
}
