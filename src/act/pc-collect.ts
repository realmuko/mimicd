/**
 * v7.0：PC 微信「添加到表情」——把对方发来的图片/表情气泡收进微信收藏。
 *
 * 实测菜单：右键收到的气泡后，全屏/窗口截图里的菜单第一项就是「添加到表情」；
 * 之前只看窗口截图下半截误判为没有入口（菜单可以伸到窗口底边之外，但顶部项常在窗口内）。
 *
 * 这里先只在当前会话屏幕内从最新的图片气泡往上试，最多 3 个；每个先过表情库（已收藏的跳过），
 * 不够好玩（labeler.funny < threshold）也跳过；右键 → OCR 找「添加到表情」→ 点击 → 标记 collectedAt。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { crop, decode } from "../image/image.ts";
import { findImageBubbles } from "../perception/bubbles.ts";
import { stickerFeatures } from "../image/image.ts";
import type { StickerLabeler } from "../stickers/labeler.ts";
import type { StickerLibrary } from "../stickers/library.ts";
import { normalizeChatTitle, readChatTitle, type PcOcrLike, type PcUiActions } from "./pc-ui.ts";

export interface PcStickerCollectorOptions {
  ui: PcUiActions;
  ocr: PcOcrLike;
  library: StickerLibrary;
  labeler: Pick<StickerLabeler, "label">;
  workDir: string;
  switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}

export interface PcCollectResult {
  collected: boolean;
  reason?: string;
  mood?: string;
  funny?: number;
  slot?: number;
}

export class PcStickerCollector {
  readonly #ui: PcUiActions;
  readonly #ocr: PcOcrLike;
  readonly #library: StickerLibrary;
  readonly #labeler: Pick<StickerLabeler, "label">;
  readonly #workDir: string;
  readonly #switchChat?: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (stage: string, detail: Record<string, unknown>) => void;
  readonly #now: () => number;
  #seq = 0;

  constructor(opts: PcStickerCollectorOptions) {
    this.#ui = opts.ui;
    this.#ocr = opts.ocr;
    this.#library = opts.library;
    this.#labeler = opts.labeler;
    this.#workDir = opts.workDir;
    this.#switchChat = opts.switchChat;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = opts.log ?? (() => undefined);
    this.#now = opts.now ?? Date.now;
  }

  async #shot(label: string): Promise<{ png: Buffer; w: number; h: number }> {
    const file = join(this.#workDir, `pc-collect-${this.#now()}-${++this.#seq}-${label}.png`);
    const r = await this.#ui.screenshot(file);
    if (!r.ok || !r.path || !r.w || !r.h) throw new Error(`截图失败：${r.error ?? "unknown"}`);
    return { png: readFileSync(r.path), w: r.w, h: r.h };
  }

  async collect(chat: string, funnyThreshold = 0.7): Promise<PcCollectResult> {
    try {
      const f = await this.#ui.focus();
      if (!f.ok) return { collected: false, reason: `PC 聚焦失败：${f.error ?? "unknown"}` };
      let shot = await this.#shot("before");
      let title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
      if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
        if (!this.#switchChat) return { collected: false, reason: "当前不是目标会话，且没有切会话能力" };
        const sw = await this.#switchChat(chat);
        if (!sw.ok) return { collected: false, reason: `切不到目标会话：${sw.reason ?? "unknown"}` };
        await this.#sleep(500);
        shot = await this.#shot("after-switch");
        title = await readChatTitle(this.#ocr, shot.png, shot.w, shot.h);
        if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) return { collected: false, reason: "PC 会话标题核对失败" };
      }
      const { w, h } = shot;
      // 先回到底部看最新消息。
      if (this.#ui.scroll) {
        try { await this.#ui.scroll(Math.round(w * 0.55), Math.round(h * 0.4), -15); await this.#sleep(350); } catch {}
      }
      if (!this.#ui.rightClick) return { collected: false, reason: "PC 驱动没有右键能力" };
      const area = { x: Math.round(w * 0.33), y: Math.round(h * 0.09), w: Math.round(w * 0.67), h: Math.round(h * 0.69) };
      const seen = new Set<string>();
      let tried = 0;
      // 当前屏没有合适的新表情时往上翻，最多看 4 屏（每屏上滚 12 格）。
      for (let screen = 0; screen < 4; screen++) {
        if (screen > 0) {
          if (!this.#ui.scroll) break;
          const sc = await this.#ui.scroll(Math.round(w * 0.55), Math.round(h * 0.4), 12);
          this.#log("pc-collect.scroll", { chat, screen, ok: sc.ok });
          if (!sc.ok) break;
          await this.#sleep(500);
        }
        shot = await this.#shot(`chat-${screen}`);
        const bmp = decode(shot.png);
        const bubbles = findImageBubbles(bmp, area, { minSize: 60 }).filter((b) => b.side === "left");
        this.#log("pc-collect.screen", { chat, screen, bubbles: bubbles.length });
        if (bubbles.length === 0) continue;
        for (const bubble of bubbles.slice(-3).reverse()) {
        const piece = crop(bmp, bubble.rect);
        const feat = stickerFeatures(piece);
        if (seen.has(feat.dhash)) continue;
        seen.add(feat.dhash);
        tried++;
        const strict = this.#library.findByFeatures(feat.hist, feat.dhash);
        const loose = strict ?? this.#library.findByFeatures(feat.hist, feat.dhash, 0.95, 22);
        this.#log("pc-collect.candidate", {
          chat,
          rect: bubble.rect,
          strict: strict?.id ?? null,
          loose: loose?.id ?? null,
          alreadyCollected: Boolean(loose?.collectedAt),
        });
        if (loose?.collectedAt) continue;
        const label = loose ? { mood: loose.mood, tags: loose.tags, funny: loose.funny } : await this.#labeler.label(piece);
        const entry = this.#library.upsert(
          { dhash: feat.dhash, hist: feat.hist, mood: label.mood, tags: label.tags ?? [], funny: label.funny, source: "received" },
          strict ? { id: strict.id } : {},
        );
        this.#library.save();
        this.#log("pc-collect.label", { chat, mood: entry.mood, funny: entry.funny, threshold: funnyThreshold });
        if (entry.funny < funnyThreshold) continue;
        const cx = Math.round(bubble.rect.x + bubble.rect.w / 2);
        const cy = Math.round(bubble.rect.y + bubble.rect.h / 2);
        const rc = await this.#ui.rightClick(cx, cy);
        if (!rc.ok) return { collected: false, reason: `右键表情失败：${rc.error ?? "unknown"}` };
        await this.#sleep(600);
        const menu = await this.#shot("menu");
        let add: { x: number; y: number; w: number; h: number; text: string } | undefined;
        try {
          const mr = await this.#ocr.recognize(menu.png);
          // OCR 经常把最后那个「情」漏掉，只读到「添加到表」；按前缀匹配，别要求整词。
          add = mr.lines.find((l) => /添加.{0,2}表|添\s*加\s*到\s*表|添加.{0,2}表情/.test(l.text));
          this.#log("pc-collect.menu", { chat, lines: mr.lines.map((l) => l.text).slice(0, 20) });
        } catch {}
        if (!add) {
          try { await this.#ui.key("ESC"); } catch {}
          await this.#sleep(300);
          continue;
        }
        // OCR 到点击之间界面可能变化（新消息滚动 / 菜单被关）：点击前重新截图+OCR。
        // 只有「添加到表情」仍在、且位置和第一次相差不大，才允许点；否则 ESC 关菜单、下一轮重新来。
        const confirm = await this.#shot("menu-confirm");
        let add2: typeof add | undefined;
        try {
          const mr2 = await this.#ocr.recognize(confirm.png);
          add2 = mr2.lines.find((l) => /添加.{0,2}表|添\s*加\s*到\s*表|添加.{0,2}表情/.test(l.text));
        } catch {}
        const c1x = add.x + add.w / 2, c1y = add.y + add.h / 2;
        const c2x = add2?.x !== undefined ? add2.x + add2.w / 2 : NaN;
        const c2y = add2?.y !== undefined ? add2.y + add2.h / 2 : NaN;
        if (!add2 || Math.abs(c2x - c1x) > 40 || Math.abs(c2y - c1y) > 20) {
          this.#log("pc-collect.menu-moved", { chat, first: [c1x, c1y], second: [c2x, c2y], text2: add2?.text ?? null });
          try { await this.#ui.key("ESC"); } catch {}
          await this.#sleep(300);
          continue;
        }
        const clicked = await this.#ui.click(Math.round(c2x), Math.round(c2y));
        if (!clicked.ok) {
          try { await this.#ui.key("ESC"); } catch {}
          return { collected: false, reason: `点击「添加到表情」失败：${clicked.error ?? "unknown"}` };
        }
        await this.#sleep(700);
        entry.collectedAt = this.#now();
        this.#library.save();
        this.#log("pc-collect.sent", { chat, mood: entry.mood, funny: entry.funny, rect: bubble.rect, screen, addAt: [Math.round(add.x + add.w / 2), Math.round(add.y + add.h / 2)] });
        return { collected: true, mood: entry.mood, funny: entry.funny, slot: bubbles.length };
        }
      }
      return { collected: false, reason: tried === 0 ? "PC 最近几屏没有对方发的图片/表情" : "PC 最近几屏的图片/表情都已收藏或不够好玩" };
    } catch (err) {
      return { collected: false, reason: String((err as Error)?.message ?? err).slice(0, 200) };
    }
  }
}
