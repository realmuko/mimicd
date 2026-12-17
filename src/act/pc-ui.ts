/**
 * v7.0：PC 微信「发一条文本」的 UI 操作器（坐在 WindowsWechatUi 之上）。
 *
 * 这是把 2026-12-16 手工验证过的流程固化成代码：
 *   focus 前台 → 截图 + OCR 核对当前会话标题 → 点输入框 →
 *   粘贴文本 → 截图 + OCR 确认字进了输入框 → 一次 Enter → 调 verifySent 确认。
 *
 * 安全纪律：
 *   - 标题不是目标会话时，**不点击输入框、不输入、不按 Enter**，返回 not_sent；
 *     这样上层可以安全回退手机。若传了 switchChat，切完也必须重新截图/OCR 核对。
 *   - 按下 Enter 后的任何异常/未确认都返回 unknown（或交给上层查库），不是 not_sent。
 *   - OCR 认不清标题时宁可 not_sent 回退手机，不做模糊猜测。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { PcSendAttempt, PcTextSender } from "./pc-send.ts";
import type { Rect } from "../image/image.ts";
import { pickQuoteBubble, pickQuoteMenuItem, quoteBubbleRegion, quoteTextScore } from "./pc-quote.ts";

/** WindowsWechatUi 满足这个最小接口；单测用假对象。 */
export interface PcUiActions {
  focus(): Promise<{ ok: boolean; error?: string; x?: number; y?: number; w?: number; h?: number }>;
  screenshot(outPath: string): Promise<{ ok: boolean; error?: string; path?: string; x?: number; y?: number; w?: number; h?: number }>;
  click(x: number, y: number): Promise<{ ok: boolean; error?: string }>;
  /** 右键菜单（引用回复需要）。没有该能力的假对象可以省略。 */
  rightClick?(x: number, y: number): Promise<{ ok: boolean; error?: string }>;
  /** 在消息区域向上滚动若干格（引用目标/菜单被遮住时用）；没有能力时跳过滚动。 */
  scroll?(x: number, y: number, notches?: number): Promise<{ ok: boolean; error?: string }>;
  typeText(text: string): Promise<{ ok: boolean; error?: string }>;
  key(key: "ENTER" | "ESC"): Promise<{ ok: boolean; error?: string }>;
  /** 清掉当前输入框的草稿（不发出去）。没有这个能力时，操作器只能报告草稿可能残留。 */
  clearInput?(): Promise<{ ok: boolean; error?: string }>;
}

export interface PcOcrResultLike {
  text: string;
  lines: Array<{ text: string; x: number; y: number; w: number; h: number }>;
}
export interface PcOcrLike {
  recognize(png: Buffer, region?: Rect): Promise<PcOcrResultLike>;
}

export interface PcUiTextSenderOptions {
  ui: PcUiActions;
  ocr: PcOcrLike;
  /** 截图落盘目录（方便复盘；发送成功/失败都留档）。 */
  workDir: string;
  /**
   * 收到「待发送文本」后要不要按 Enter。生产里永远不传；只用于测试/演练把
   * 文本留在输入框里验证流程。默认发送。
   */
  pressEnter?: boolean;
  /** 屏幕/窗口尺寸变了的话按比例缩放；默认按实测的 1102×801 下 (520,650)。 */
  inputPoint?: (w: number, h: number) => { x: number; y: number };
  /** 可选：当前打开的会话不是目标时切会话。返回后仍会重新截图+OCR 核对。 */
  switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 可选：引用回复时要引用的原消息。设置后先右键这条收到的消息 → 点「引用」，再输入正文。 */
  quoteText?: string;
  /** 发送后确认；不给的话按过 Enter 后只能返回 unknown。 */
  verifySent?: (ctx: { chat: string; text: string; beforePng: Buffer; afterPng: Buffer; width: number; height: number }) => Promise<"sent" | "not_sent" | "unknown">;
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}

export function normalizeChatTitle(raw: string): string {
  const clean = String(raw ?? "").replace(/\u200b/g, "");
  // Windows OCR 有时把群人数 “(101)” 认成 “ 0 01）”（左括号变数字/丢失）。
  // 只在「空白 + 一串数字/O/l/I + 右括号」这种明确像人数后缀时才剥掉，避免误伤正常群名里的数字。
  const ocrCount = /\s+[0-9OolIi|]{1,8}(?:\s*[0-9OolIi|]{1,8}){0,3}\s*[)）]\s*$/.exec(clean);
  return (ocrCount ? clean.slice(0, ocrCount.index) : clean)
    .replace(/\u200b/g, "")
    .replace(/\s+/g, "")
    .replace(/[（(]\d+[）)]$/, "")
    .toLowerCase()
    .trim();
}

/** 实测：1102×801 的微信主窗，右侧标题在 (396,60) 附近；裁剪后 OCR 更准。 */
export function titleRegion(width: number, height: number): Rect {
  return {
    x: Math.round(width * 0.33),
    y: Math.round(height * 0.04),
    w: Math.round(width * 0.42),
    h: Math.round(height * 0.09),
  };
}

export function composerRegion(width: number, height: number): Rect {
  return {
    x: Math.round(width * 0.34),
    y: Math.round(height * 0.72),
    w: Math.round(width * 0.64),
    h: Math.round(height * 0.24),
  };
}

export async function readChatTitle(
  ocr: PcOcrLike,
  png: Buffer,
  width: number,
  height: number,
): Promise<{ ok: true; title: string } | { ok: false; reason: string }> {
  try {
    const r = await ocr.recognize(png, titleRegion(width, height));
    const title = String(r?.text ?? "").replace(/\s+/g, " ").trim();
    if (!title) return { ok: false, reason: "OCR 没读到会话标题" };
    return { ok: true, title };
  } catch (err) {
    return { ok: false, reason: `标题 OCR 失败：${String((err as Error)?.message ?? err).slice(0, 160)}` };
  }
}

/** 判断输入框 OCR 里是否出现了我们刚粘贴的文字（允许 OCR 漏字，但不能完全不是）。 */
export function composerLooksLike(ocrText: string, expected: string): boolean {
  const clean = (s: string) => String(s ?? "").replace(/\s+/g, "").replace(/[，。！？、：；,.!?:;]/g, "").toLowerCase();
  const want = clean(expected);
  if (!want) return false;
  const got = clean(ocrText);
  if (!got) return false;
  if (got === "长按鼠标语音输入") return false; // 占位符 = 还没输入进去
  if (want.includes(got) || got.includes(want)) return got.length >= Math.min(4, want.length);
  // OCR 可能把中文识别残：要求去掉空白后，目标字符出现在 OCR 结果里达到 40% 以上。
  // 实测真机把「电脑端已经接上了」读成「囟端已纟刭妾上了 0」，8 个目标字里对 4 个（50%）。
  // 这里只用于 Enter 前的输入确认：读不准就清掉草稿、不发送，不会被用来宣称发送成功。
  const wantChars = [...want.replace(/[a-z0-9]/g, "")];
  if (wantChars.length === 0) return false;
  let hit = 0;
  for (const ch of wantChars) if (got.includes(ch)) hit++;
  return hit / wantChars.length >= 0.4;
}

export class PcWechatTextSender implements PcTextSender {
  readonly #ui: PcUiActions;
  readonly #ocr: PcOcrLike;
  readonly #workDir: string;
  readonly #pressEnter: boolean;
  readonly #inputPoint: (w: number, h: number) => { x: number; y: number };
  readonly #switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  readonly #quoteText?: string;
  readonly #verifySent?: PcUiTextSenderOptions["verifySent"];
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (stage: string, detail: Record<string, unknown>) => void;
  readonly #now: () => number;

  constructor(opts: PcUiTextSenderOptions) {
    this.#ui = opts.ui;
    this.#ocr = opts.ocr;
    this.#workDir = opts.workDir;
    this.#pressEnter = opts.pressEnter ?? true;
    this.#inputPoint = opts.inputPoint ?? ((w, h) => ({ x: Math.round(w * (520 / 1102)), y: Math.round(h * (650 / 801)) }));
    this.#switchChat = opts.switchChat;
    this.#quoteText = opts.quoteText;
    this.#verifySent = opts.verifySent;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#log = opts.log ?? (() => undefined);
    this.#now = opts.now ?? (() => Date.now());
  }

  async sendText(chat: string, text: string): Promise<PcSendAttempt> {
    const tag = `${this.#now()}-${Math.random().toString(36).slice(2, 8)}`;
    const capture = async (name: string): Promise<{ path: string; w: number; h: number; png: Buffer } | { error: string }> => {
      const path = join(this.#workDir, `pc-ui-${tag}-${name}.png`);
      const r = await this.#ui.screenshot(path);
      if (!r.ok || !r.path || !r.w || !r.h) return { error: r.error ?? "screenshot failed" };
      try {
        return { path: r.path, w: r.w, h: r.h, png: readFileSync(r.path) };
      } catch (err) {
        return { error: `读不到截图：${String((err as Error)?.message ?? err).slice(0, 160)}` };
      }
    };
    const notSent = (reason: string): PcSendAttempt => {
      this.#log("pc-ui.not-sent", { chat, reason });
      return { status: "not_sent", reason };
    };
    const unknown = (reason: string): PcSendAttempt => {
      this.#log("pc-ui.unknown", { chat, reason });
      return { status: "unknown", reason };
    };

    const fg = await this.#ui.focus();
    if (!fg.ok) return notSent(`PC 微信前台切换失败：${fg.error ?? "unknown"}`);
    await this.#sleep(200);

    let shot = await capture("before");
    if ("error" in shot) return notSent(`发送前截图失败：${shot.error}`);
    let title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
    // 刚登录时没有打开的会话（右侧空白）→ 读不到标题，也应该尝试切到目标会话。
    if (!title.ok && !this.#switchChat) return notSent(title.reason);
    if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
      if (!this.#switchChat) {
        return notSent(`当前打开的会话是「${title.ok ? title.title : "无法读取"}」，不是目标「${chat}」`);
      }
      this.#log("pc-ui.switch-chat", { chat, from: title.ok ? title.title : "(unreadable)" });
      let sw: { ok: boolean; reason?: string };
      try {
        sw = await this.#switchChat(chat);
      } catch (err) {
        sw = { ok: false, reason: String((err as Error)?.message ?? err) };
      }
      if (!sw.ok) return notSent(`切不到目标会话：${sw.reason ?? "unknown"}`);
      await this.#sleep(450);
      shot = await capture("after-switch");
      if ("error" in shot) return notSent(`切会话后截图失败：${shot.error}`);
      title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
      if (!title.ok) return notSent(title.reason);
      if (normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
        return notSent(`切会话后标题仍是「${title.title}」，不是目标「${chat}」`);
      }
    }

    let armedQuote = false;
    if (this.#quoteText) {
      if (!this.#ui.rightClick) return notSent("PC 驱动没有右键能力，引用回复改走手机");
      let qShot = shot;
      let lastReason = "引用原文不在当前 PC 屏幕可见区域";
      const scrollX = Math.round(shot.w * 0.55);
      const scrollY = Math.round(shot.h * 0.4);
      // 先回到底部（最近的消息）：待引用原文通常是最近的；上次失败/手动滚动可能让视图停在半空。
      if (this.#ui.scroll) {
        const toBottom = await this.#ui.scroll(scrollX, scrollY, -15);
        this.#log("pc-ui.quote-scroll", { chat, direction: "down", notches: 15, ok: toBottom.ok, reason: "find-recent-quote" });
        if (toBottom.ok) {
          await this.#sleep(500);
          const bottomShot = await capture("quote-bottom");
          if ("error" in bottomShot) lastReason = `引用回到底部后截图失败：${bottomShot.error}`;
          else qShot = bottomShot;
        }
      }
      for (let attempt = 0; attempt < 4 && !armedQuote; attempt++) {
        let bubble: { row: { x: number; y: number; w: number; h: number }; score: number } | null = null;
        try {
          const rr = await this.#ocr.recognize(qShot.png, quoteBubbleRegion(qShot.w, qShot.h));
          bubble = pickQuoteBubble(rr.lines ?? [], this.#quoteText, qShot.w);
        } catch (err) {
          lastReason = `引用目标 OCR 失败：${String((err as Error)?.message ?? err).slice(0, 160)}`;
          break;
        }
        if (!bubble) {
          if (attempt >= 3 || !this.#ui.scroll) break;
          const sc = await this.#ui.scroll(scrollX, scrollY, 3);
          this.#log("pc-ui.quote-scroll", { chat, attempt, direction: "up", notches: 3, ok: sc.ok, reason: "target-not-visible" });
          if (!sc.ok) break;
          await this.#sleep(350);
          const next = await capture(`quote-scroll-${attempt}`);
          if ("error" in next) { lastReason = `引用滚动后截图失败：${next.error}`; break; }
          qShot = next;
          continue;
        }
        const rx = Math.round(bubble.row.x + bubble.row.w / 2);
        const ry = Math.round(bubble.row.y + bubble.row.h / 2);
        const rc = await this.#ui.rightClick(rx, ry);
        if (!rc.ok) { lastReason = `右键消息失败：${rc.error ?? "unknown"}`; break; }
        await this.#sleep(350);
        const menuShot = await capture(`quote-menu-${attempt}`);
        if ("error" in menuShot) {
          await this.#closeQuoteMenu();
          lastReason = `右键菜单截图失败：${menuShot.error}`;
          break;
        }
        let menuLines: Array<{ text: string; x: number; y: number; w: number; h: number }> = [];
        try {
          menuLines = (await this.#ocr.recognize(menuShot.png)).lines ?? [];
        } catch {
          /* 下面按找不到菜单项处理 */
        }
        const item = pickQuoteMenuItem(menuLines, { allowInfer: true });
        if (!item) {
          await this.#closeQuoteMenu();
          lastReason = "右键菜单里没找到「引用」项，也没有可推断的「复制」锚点";
          break;
        }
        const mc = await this.#ui.click(Math.round(item.x + item.w / 2), Math.round(item.y + item.h / 2));
        if (!mc.ok) {
          await this.#closeQuoteMenu();
          lastReason = `点击「引用」失败：${mc.error ?? "unknown"}`;
          break;
        }
        await this.#sleep(500);
        const armedShot = await capture("quote-armed");
        if ("error" in armedShot) return unknown(`已点引用但截图失败，引用状态未确认：${armedShot.error}`);
        let armedText = "";
        try {
          armedText = (await this.#ocr.recognize(armedShot.png, composerRegion(armedShot.w, armedShot.h))).text ?? "";
        } catch (err) {
          return unknown(`已点引用但输入框确认 OCR 失败：${String((err as Error)?.message ?? err).slice(0, 160)}`);
        }
        if (quoteTextScore(this.#quoteText, armedText) < 0.78) {
          return unknown("已点引用但 OCR 没确认到引用条（已停止，未输入/未按 Enter）");
        }
        this.#log("pc-ui.quote-armed", { chat, quoteChars: this.#quoteText.length, attempt });
        shot = armedShot;
        armedQuote = true;
      }
      if (!armedQuote) return notSent(lastReason);
    }

    const pt = this.#inputPoint(shot.w, shot.h);
    const clicked = await this.#ui.click(pt.x, pt.y);
    if (!clicked.ok) return notSent(`点击输入框失败：${clicked.error ?? "unknown"}`);
    await this.#sleep(450);

    const typedRes = await this.#ui.typeText(text);
    if (!typedRes.ok) {
      await this.#clearDraft();
      return unknown(`文字粘贴命令失败，输入框状态未确认（已尝试清空草稿）：${typedRes.error ?? "unknown"}`);
    }
    await this.#sleep(700);

    const typedShot = await capture("typed");
    if ("error" in typedShot) return unknown(`输入后截图失败，未按 Enter：${typedShot.error}`);
    let composerText = "";
    try {
      composerText = (await this.#ocr.recognize(typedShot.png, composerRegion(typedShot.w, typedShot.h))).text ?? "";
    } catch (err) {
      return unknown(`输入框确认 OCR 失败，未按 Enter：${String((err as Error)?.message ?? err).slice(0, 160)}`);
    }
    if (!composerLooksLike(composerText, text)) {
      const cleared = await this.#clearDraft();
      return unknown(
        `输入后 OCR 没确认到文字（已停止，未按 Enter；清草稿：${cleared ? "ok" : "没有 clear 能力或失败"}）：OCR=「${composerText.replace(/\s+/g, " ").slice(0, 80)}」`,
      );
    }
    this.#log("pc-ui.typed", { chat, chars: text.length });
    if (armedQuote) this.#log("pc-ui.quote-typed", { chat, chars: text.length });

    if (!this.#pressEnter) {
      return unknown("演练模式：文字已在输入框，没有按 Enter（不能算已发送）");
    }

    const enter = await this.#ui.key("ENTER");
    if (!enter.ok) return unknown(`Enter 派发失败：${enter.error ?? "unknown"}`);
    await this.#sleep(800);

    const after = await capture("after");
    if ("error" in after) return unknown(`已按 Enter，但发后截图失败：${after.error}`);
    if (!this.#verifySent) return unknown("已按 Enter，但没有 verifySent 确认器");
    let evidence: "sent" | "not_sent" | "unknown" = "unknown";
    try {
      evidence = await this.#verifySent({ chat, text, beforePng: shot.png, afterPng: after.png, width: after.w, height: after.h });
    } catch (err) {
      return unknown(`已按 Enter，verifySent 异常：${String((err as Error)?.message ?? err).slice(0, 160)}`);
    }
    if (evidence === "sent") {
      this.#log("pc-ui.sent", { chat, chars: text.length });
      return { status: "sent", detail: `via UI，before=${shot.path} after=${after.path}` };
    }
    // Enter 已经按过了；即使确认器说 not_sent 也交给上层查库，不在这里直接判 not_sent。
    return unknown(`已按 Enter，verifySent=${evidence}（交由上层查库再决定是否回退手机）`);
  }

  async #clearDraft(): Promise<boolean> {
    if (!this.#ui.clearInput) return false;
    try {
      const r = await this.#ui.clearInput();
      this.#log("pc-ui.clear-draft", { ok: r.ok, ...(r.error ? { error: r.error } : {}) });
      return r.ok;
    } catch (err) {
      this.#log("pc-ui.clear-draft", { ok: false, error: String((err as Error)?.message ?? err).slice(0, 160) });
      return false;
    }
  }

  /** 关闭右键菜单（ESC 在菜单打开时只关菜单；不要在无菜单时按，会隐藏主窗）。 */
  async #closeQuoteMenu(): Promise<void> {
    try {
      await this.#ui.key("ESC");
      this.#log("pc-ui.quote-menu-close", { ok: true });
    } catch (err) {
      this.#log("pc-ui.quote-menu-close", { ok: false, error: String((err as Error)?.message ?? err).slice(0, 120) });
    }
  }
}
