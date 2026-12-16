/**
 * v7.0：PC 优先、手机兜底的文本发送路由器（第一层，不直接碰 UI）。
 *
 * 真正的 PC 操作器放在它下面：它负责把微信切到前台、定位目标会话、输入并发送，
 * 然后把结果归到下面三种之一。这个文件只做「选哪条路、失败后能不能安全兜底」。
 *
 * 为什么要把三种结果分开：
 *   - `not_sent` 只能发生在**还没有按过发送键**之前失败，此时回退手机是安全的；
 *   - `sent` 表示 PC 已经确认发出，绝不能再让手机发一遍；
 *   - `unknown` 表示按键之后超时/报错，不能靠猜。必须先查 PC 本地库：
 *       查到 → 已发；确认没查到 → 手机兜底；查不到也确认不了 → 停下并发警报。
 *
 * 宁可这一轮少说一句，也不能同一句在群里发两遍。
 */

export type PcSendAttempt =
  | { status: "sent"; detail?: string }
  | { status: "not_sent"; reason: string }
  | { status: "unknown"; reason: string };

/** PC 端「文本」发送器。实现见后续的 Windows/CUA 操作层。 */
export interface PcTextSender {
  sendText(chat: string, text: string): Promise<PcSendAttempt>;
}

/** 手机发送器现有返回结构的最小公共部分。 */
export interface PhoneSendOutcome {
  ok: boolean;
  reason?: string;
  textSent?: boolean;
  stickerSent?: boolean;
  mood?: string;
}

/** 发完之后查 PC 本地库得到的证据。 */
export type PcDeliveryEvidence = "sent" | "not_sent" | "unknown";

export type SendRouteMode = "auto" | "pc" | "phone";

export interface SendTextWithFallbackOptions {
  chat: string;
  text: string;
  /** auto = PC 优先，安全时回退手机；pc = 只走 PC；phone = 只走手机。 */
  mode: SendRouteMode;
  /** 没配置/没注入 PC 操作器时当作不可用。 */
  pc?: PcTextSender | null;
  /** 现有手机发送：daemon 里就是原来的 sendReplyInner。 */
  phone: () => Promise<PhoneSendOutcome>;
  /**
   * 在 PC 端结果不明时核对本地库。返回：
   *  - sent：这个会话里已经出现这条 outgoing 消息；
   *  - not_sent：明确没有（含时间/水位线过滤，不能只是「现在没读到」就乱判）；
   *  - unknown：库不可用/暂时读不到，不能据此兜底。
   */
  verifyByPcDb?: () => Promise<PcDeliveryEvidence>;
  /** 事件日志：传 (stage, detail)，保持和引擎其他 note 事件一致的风格。 */
  log?: (stage: string, detail: Record<string, unknown>) => void;
}

export interface SendTextRouteResult {
  ok: boolean;
  via: "pc" | "phone";
  textSent: boolean;
  reason?: string;
  fallback?: boolean;
  uncertain?: boolean;
  pcStatus?: PcSendAttempt["status"] | "skipped" | "unavailable" | "error";
  detail?: string;
}

function describeError(err: unknown): string {
  return String((err as Error)?.message ?? err);
}

export async function sendTextWithFallback(options: SendTextWithFallbackOptions): Promise<SendTextRouteResult> {
  const log = options.log ?? (() => undefined);
  const { chat, text, mode, pc } = options;

  /** 手机兜底：返回时把 PC 侧的结果一并带上，方便 /health、复盘和统计。 */
  const viaPhone = async (pcStatus: SendTextRouteResult["pcStatus"], fallback: boolean, extra: Record<string, unknown> = {}): Promise<SendTextRouteResult> => {
    log("pc-send.fallback", { chat, via: "phone", pcStatus, ...extra });
    let res: PhoneSendOutcome;
    try {
      res = await options.phone();
    } catch (err) {
      const reason = describeError(err);
      return { ok: false, via: "phone", textSent: false, reason: `手机发送异常：${reason}`, pcStatus, fallback };
    }
    return {
      ok: Boolean(res.ok),
      via: "phone",
      textSent: Boolean(res.textSent ?? res.ok),
      ...(res.reason ? { reason: res.reason } : {}),
      pcStatus,
      fallback,
      ...(res.ok ? {} : { reason: res.reason ?? "手机发送失败" }),
    };
  };

  if (mode === "phone") {
    log("pc-send.skip", { chat, reason: "mode=phone" });
    return viaPhone("skipped", false);
  }

  if (!pc) {
    log("pc-send.skip", { chat, reason: "no-pc-sender" });
    if (mode === "pc") {
      return { ok: false, via: "pc", textSent: false, reason: "没有可用的 PC 发送器", pcStatus: "unavailable" };
    }
    return viaPhone("unavailable", true);
  }

  log("pc-send.attempt", { chat, chars: text.length, mode });
  let attempt: PcSendAttempt;
  try {
    attempt = await pc.sendText(chat, text);
  } catch (err) {
    // 发出去之后的超时/异常也会走到这里：绝对不能自动回手机。
    attempt = { status: "unknown", reason: `PC 发送器异常：${describeError(err)}` };
  }
  log("pc-send.result", { chat, status: attempt.status, ...(attempt.status === "sent" ? {} : { reason: attempt.reason }) });

  if (attempt.status === "sent") {
    return { ok: true, via: "pc", textSent: true, pcStatus: "sent", ...(attempt.detail ? { detail: attempt.detail } : {}) };
  }

  if (attempt.status === "not_sent") {
    if (mode === "pc") {
      return { ok: false, via: "pc", textSent: false, reason: attempt.reason, pcStatus: "not_sent" };
    }
    return viaPhone("not_sent", true, { reasonFromPc: attempt.reason });
  }

  // unknown：先查 PC 库，只有「明确没发」才允许手机兜底。
  let evidence: PcDeliveryEvidence = "unknown";
  if (options.verifyByPcDb) {
    try {
      evidence = await options.verifyByPcDb();
    } catch (err) {
      evidence = "unknown";
      log("pc-send.verify-error", { chat, error: describeError(err) });
    }
  }
  log("pc-send.verify", { chat, evidence, reason: attempt.reason });

  if (evidence === "sent") {
    return { ok: true, via: "pc", textSent: true, pcStatus: "unknown", detail: "PC 结果不明，但本地库已确认消息存在" };
  }
  if (mode === "pc") {
    return { ok: false, via: "pc", textSent: false, reason: attempt.reason, pcStatus: "unknown", uncertain: true };
  }
  if (evidence === "not_sent") {
    return viaPhone("unknown", true, { reasonFromPc: attempt.reason, evidence });
  }

  // 库也确认不了：停在这一句。少回一句比重复发送可控得多。
  return {
    ok: false,
    via: "pc",
    textSent: false,
    uncertain: true,
    pcStatus: "unknown",
    reason: `PC 发送结果不确定，PC 库也无法确认，已停止且没有回退手机：${attempt.reason}`,
  };
}
