/**
 * v7.0 第四阶段：PC 微信收藏表情的实际发送。
 *
 * 实测链路（1102×801 主窗）：
 *   点输入栏的笑脸 → 点面板底部「♡ 收藏」tab → 窗口截图里是收藏贴纸网格（5 列 × 5 行）→
 *   用 StickerLibrary 的颜色直方图把屏幕上的格子和库里的条目对上（PC 收藏与手机是同一批图）→
 *   按 mood/tags 从当前屏候选中选一张 → 点格子 → PC 本地库出现 from=me、type=表情 的新消息。
 *
 * 安全：点格子之前的所有失败都返回 not_sent（可回退手机）；点了格子以后查不到库只同意外，
 * 绝不回退手机重发（避免双表情）。找不到合适情绪/没有匹配格子时也不拿别的情绪凑数。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { crop, decode, hamming, stickerFeatures, cosine, type Bitmap } from "../image/image.ts";
import { findStickerCells, type PanelGrid, type StickerCell } from "../perception/cells.ts";
import type { StickerEntry, StickerLibrary } from "../stickers/library.ts";
import { pickSticker } from "../stickers/pick.ts";
import { normalizeChatTitle, readChatTitle, type PcOcrLike, type PcUiActions } from "./pc-ui.ts";

/**
 * PC 收藏面板的格子参数（比例制，1102×801 实测）：
 * 第一格中心 (176,194)，格距 (110,108)，单格 100×92，5 列 × 5 行，底部到 y≈672。
 */
export const PC_STICKER_GRID: PanelGrid = {
  firstCenterX: 176 / 1102,
  firstCenterY: 194 / 801,
  pitchX: 110 / 1102,
  pitchY: 108 / 801,
  cellW: 100 / 1102,
  cellH: 92 / 801,
  areaX: 120 / 1102,
  areaY: 150 / 801,
  areaW: 590 / 1102,
  areaH: 540 / 801,
  maxRows: 5,
};

export function pcEmojiButtonPoint(w: number, h: number): { x: number; y: number } {
  return { x: Math.round(w * (414 / 1102)), y: Math.round(h * (755 / 801)) };
}

export function pcFavoritesTabPoint(w: number, h: number): { x: number; y: number } {
  return { x: Math.round(w * (289 / 1102)), y: Math.round(h * (705 / 801)) };
}

export interface PcStickerCandidate {
  cell: StickerCell;
  entry: StickerEntry;
  score: number;
}

/**
 * 把 PC 收藏面板截图里的每一个格子匹配回库里（直方图为主，dHash 只作上限兜底）。
 * 实测 1102×801 的收藏首屏 25 格对库里的余弦相似度 0.937~0.999；不同贴纸一般只有 0.6~0.76。
 */
export function matchPcStickerCells(bmp: Bitmap, library: StickerLibrary): PcStickerCandidate[] {
  const out: PcStickerCandidate[] = [];
  const entries = library.list();
  for (const cell of findStickerCells(bmp, PC_STICKER_GRID)) {
    const feat = stickerFeatures(crop(bmp, cell.rect));
    let best: PcStickerCandidate | null = null;
    for (const entry of entries) {
      const score = cosine(feat.hist, entry.hist);
      if (score < 0.93) continue;
      if (hamming(feat.dhash, entry.dhash) > 44) continue;
      if (!best || score > best.score) best = { cell, entry, score };
    }
    if (best) out.push(best);
  }
  return out;
}

/** 只从明确匹配 mood（或 tags 里有 mood）的候选中挑；没有就返回 undefined，不拿别的情绪凑数。 */
export function pickPcStickerCandidate(
  candidates: PcStickerCandidate[],
  mood: string,
  opts: { now?: number; avoidRecentMs?: number } = {},
): PcStickerCandidate | undefined {
  const m = mood.trim();
  if (!m) return undefined;
  const matched = candidates.filter((c) => c.entry.mood === m || c.entry.tags.includes(m));
  if (matched.length === 0) return undefined;
  return pickSticker(matched, m, opts).chosen;
}

export interface PcStickerAttempt {
  status: "sent" | "not_sent" | "unknown";
  reason?: string;
  entryId?: string;
  slot?: number;
}

export interface PcStickerSenderOptions {
  ui: PcUiActions;
  ocr: PcOcrLike;
  library: StickerLibrary;
  workDir: string;
  switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}

export class PcStickerSender {
  readonly #ui: PcUiActions;
  readonly #ocr: PcOcrLike;
  readonly #library: StickerLibrary;
  readonly #workDir: string;
  readonly #switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (stage: string, detail: Record<string, unknown>) => void;
  readonly #now: () => number;
  #seq = 0;

  constructor(opts: PcStickerSenderOptions) {
    this.#ui = opts.ui;
    this.#ocr = opts.ocr;
    this.#library = opts.library;
    this.#workDir = opts.workDir;
    this.#switchChat = opts.switchChat;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = opts.log ?? (() => undefined);
    this.#now = opts.now ?? Date.now;
  }

  async #capture(label: string): Promise<{ path: string; png: Buffer; w: number; h: number } | { error: string }> {
    const path = join(this.#workDir, `pc-sticker-${this.#now()}-${++this.#seq}-${label}.png`);
    try {
      const r = await this.#ui.screenshot(path);
      if (!r.ok || !r.w || !r.h) return { error: r.error ?? "screenshot failed" };
      const actualPath = r.path ?? path;
      return { path: actualPath, png: readFileSync(actualPath), w: r.w, h: r.h };
    } catch (err) {
      return { error: String((err as Error)?.message ?? err).slice(0, 160) };
    }
  }

  async #dismissPanel(w: number, h: number): Promise<void> {
    try {
      // 点标题栏（不在任何可发送/操作控件上）：实测能把弹出的表情面板关掉。
      await this.#ui.click(Math.round(w * 0.45), Math.round(h * 0.04));
      await this.#sleep(300);
    } catch {
      /* cleanup best effort */
    }
  }

  /**
   * 在当前已核对的会话里发一张 mood 对应的收藏表情。
   * verifySticker 在点击后由调用方用 PC 本地库确认（from=me 且 localId>baseline 的「表情」）。
   */
  async sendSticker(chat: string, mood: string, verifySticker: () => Promise<"sent" | "not_sent" | "unknown">): Promise<PcStickerAttempt> {
    const focus = await this.#ui.focus();
    if (!focus.ok) return { status: "not_sent", reason: `PC 微信聚焦失败：${focus.error ?? "unknown"}` };
    let shot = await this.#capture("before");
    if ("error" in shot) return { status: "not_sent", reason: `发表情前截图失败：${shot.error}` };
    let title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
    if (!title.ok && !this.#switchChat) return { status: "not_sent", reason: title.reason };
    if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
      if (!this.#switchChat) return { status: "not_sent", reason: `当前会话不是「${chat}」` };
      const sw = await this.#switchChat(chat);
      if (!sw.ok) return { status: "not_sent", reason: `切不到目标会话：${sw.reason ?? "unknown"}` };
      await this.#sleep(450);
      shot = await this.#capture("after-switch");
      if ("error" in shot) return { status: "not_sent", reason: `切会话后截图失败：${shot.error}` };
      title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
      if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
        return { status: "not_sent", reason: `会话标题核对失败：${title.ok ? title.title : title.reason}` };
      }
    }

    const { w, h } = shot;
    const smile = pcEmojiButtonPoint(w, h);
    const smileClick = await this.#ui.click(smile.x, smile.y);
    if (!smileClick.ok) return { status: "not_sent", reason: `点表情按钮失败：${smileClick.error ?? "unknown"}` };
    await this.#sleep(450);
    const tab = pcFavoritesTabPoint(w, h);
    const tabClick = await this.#ui.click(tab.x, tab.y);
    if (!tabClick.ok) {
      await this.#dismissPanel(w, h);
      return { status: "not_sent", reason: `点收藏 tab 失败：${tabClick.error ?? "unknown"}` };
    }
    await this.#sleep(500);
    // 一屏只有 25 格（实测一屏 5 列×5 行）；找不到情绪就滚轮向下翻屏，最多 6 屏。
    const MAX_SCREENS = 6;
    let chosen: PcStickerCandidate | undefined;
    let lastCells = 0;
    let lastMatched = 0;
    let screens = 0;
    let prevPng: Buffer | undefined;
    for (let s = 0; s < MAX_SCREENS; s++) {
      const panel = await this.#capture(s === 0 ? "panel" : `panel-${s}`);
      if ("error" in panel) {
        await this.#dismissPanel(w, h);
        return { status: "not_sent", reason: `表情面板截图失败：${panel.error}` };
      }
      let bmp: Bitmap;
      try {
        bmp = decode(panel.png);
      } catch (err) {
        await this.#dismissPanel(w, h);
        return { status: "not_sent", reason: `表情面板截图解码失败：${String((err as Error)?.message ?? err).slice(0, 120)}` };
      }
      const cells = findStickerCells(bmp, PC_STICKER_GRID);
      const candidates = matchPcStickerCells(bmp, this.#library);
      chosen = pickPcStickerCandidate(candidates, mood, { now: this.#now(), avoidRecentMs: 20 * 60 * 1000 });
      screens = s + 1;
      lastCells = cells.length;
      lastMatched = candidates.length;
      this.#log("pc-sticker.scan", {
        chat,
        mood,
        screen: s,
        cells: cells.length,
        matched: candidates.length,
        chosen: chosen ? chosen.entry.id : null,
      });
      if (chosen || s === MAX_SCREENS - 1 || !this.#ui.scroll) break;
      // 到最后了滚也滚不动 → 截图会完全一样，别空转。
      if (prevPng && panel.png.equals(prevPng)) break;
      prevPng = panel.png;
      const sc = await this.#ui.scroll(Math.round(w * 0.36), Math.round(h * 0.5), -3);
      this.#log("pc-sticker.scroll", { chat, mood, screen: s, notches: -3, ok: sc.ok });
      if (!sc.ok) break;
      await this.#sleep(650);
    }
    this.#log("pc-sticker.pick", {
      chat,
      mood,
      cells: lastCells,
      matched: lastMatched,
      screens,
      chosen: chosen ? chosen.entry.id : null,
      score: chosen ? Math.round(chosen.score * 1000) / 1000 : undefined,
    });
    if (!chosen) {
      await this.#dismissPanel(w, h);
      return { status: "not_sent", reason: `PC 收藏前 ${screens} 屏没有匹配情绪「${mood}」的表情` };
    }
    const cx = Math.round(chosen.cell.rect.x + chosen.cell.rect.w / 2);
    const cy = Math.round(chosen.cell.rect.y + chosen.cell.rect.h / 2);
    const clicked = await this.#ui.click(cx, cy);
    if (!clicked.ok) {
      await this.#dismissPanel(w, h);
      return { status: "not_sent", reason: `点表情格子失败：${clicked.error ?? "unknown"}` };
    }
    await this.#sleep(700);
    let evidence: "sent" | "not_sent" | "unknown" = "unknown";
    try {
      evidence = await verifySticker();
    } catch (err) {
      this.#log("pc-sticker.verify-error", { chat, mood, error: String((err as Error)?.message ?? err).slice(0, 120) });
    }
    if (evidence === "sent") {
      try {
        this.#library.markSent(chosen.entry);
        chosen.entry.collectedAt = chosen.entry.collectedAt ?? this.#now();
        this.#library.save();
      } catch (err) {
        this.#log("pc-sticker.mark-error", { chat, error: String((err as Error)?.message ?? err).slice(0, 120) });
      }
      this.#log("pc-sticker.sent", { chat, mood, id: chosen.entry.id, slot: chosen.cell.index });
      return { status: "sent", entryId: chosen.entry.id, slot: chosen.cell.index };
    }
    // 已经点过格子了：只敢报 unknown，绝不能回退手机造成双发表情。
    await this.#dismissPanel(w, h);
    return { status: "unknown", reason: "已点表情格子，但 PC 本地库还没确认到这条表情消息", entryId: chosen.entry.id, slot: chosen.cell.index };
  }
}
