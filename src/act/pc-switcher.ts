/**
 * v7.0 第二阶段：用 PC 微信搜索框切会话。
 *
 * 实测（2026-12-16）：
 *   - 点左上搜索框（1102×801 下约 180,71）→ 输入 alice；
 *   - 搜索结果里出现联系人/群聊/聊天记录多个同名条目；
 *   - 直接按 Enter 不可靠（实测只是关掉搜索回到原会话）；要**点搜索结果里的目标行**；
 *   - OCR 搜索框的结果区能读出行位置（比左侧列表的带未读红点文字准）。
 *
 * 安全边界：
 *   - 点完搜索结果后，PcWechatTextSender 会重新截图 + OCR 右侧标题严格核对；
 *     不匹配就 not_sent → 手机兜底，所以这里只负责「尝试切」，不授予发送权。
 *   - 没找到目标结果时，会按 Ctrl+A/Backspace 清搜索框再按 ESC 关闭搜索，不留查询词。
 *   - 目前不用滚动/更多历史；结果区没有同名行就失败、回手机。
 */

import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Rect } from "../image/image.ts";
import type { PcOcrLike, PcUiActions } from "./pc-ui.ts";
import { normalizeChatTitle } from "./pc-ui.ts";

export interface PcChatRow {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrChatSwitcherOptions {
  ui: Pick<PcUiActions, "screenshot" | "click" | "typeText" | "key" | "clearInput">;
  ocr: PcOcrLike;
  workDir: string;
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}

/** 左侧搜索框的点击点（按窗口尺寸缩放；实测 1102×801 → 180,71）。 */
export function searchBoxPoint(width: number, height: number): { x: number; y: number } {
  return { x: Math.round(width * (180 / 1102)), y: Math.round(height * (71 / 801)) };
}

/** 搜索结果浮层范围（覆盖联系人/群聊/聊天记录；1102×801 下约 x=70..520, y=90..710）。 */
export function searchResultRegion(width: number, height: number): Rect {
  return {
    x: Math.round(width * 0.063),
    y: Math.round(height * 0.11),
    w: Math.round(width * 0.41),
    h: Math.round(height * 0.78),
  };
}

function compact(text: string): string {
  return String(text ?? "").replace(/\s+/g, "");
}

/**
 * OCR 一行文本与目标聊天的匹配分（0~1）。
 * 搜索结果显示的包括「包含:xxx」「共 N 条相关聊天记录」；用严格匹配优先，长名字用字符覆盖兜底。
 */
export function chatRowScore(lineText: string, chat: string): number {
  const line = compact(lineText)
    .replace(/[，。！？、：；,.!?:;*“”"'（）()【】\[\]<>《》=]/g, "")
    .toLowerCase();
  const want = normalizeChatTitle(chat);
  if (!line || !want) return 0;
  if (line === want) return 1;
  if (want.length >= 3 && line.includes(want)) return 0.95;
  if (line.length >= 3 && want.includes(line)) return 0.9;
  // OCR 认残（「雅」→「牙隹」）的容错；只在较长名字上启用，短名字必须靠精确/包含。
  if (want.length < 4) return 0;
  const chars = [...want];
  let hit = 0;
  for (const ch of chars) if (line.includes(ch)) hit++;
  return hit / chars.length;
}

/**
 * 从 OCR 行里挑目标会话的**最上面**一行；低于阈值/没有就返回 null（不猜）。
 *
 * 为什么不选最高分：群名搜索时，真正的会话行可能被 OCR 读残一位（分数 0.875），
 * 而下方「搜索网络结果」里的查询词读得更准（0.95）。实测按最高分会点到网页搜索，
 * 把主窗撑成 1525 宽还要手动恢复。真正的会话标题在结果区最上面，所以选 topmost。
 */
export function pickChatRow(lines: PcChatRow[], chat: string): { row: PcChatRow; score: number } | null {
  let best: { row: PcChatRow; score: number } | null = null;
  for (const row of lines) {
    const score = chatRowScore(row.text, chat);
    if (score < 0.72) continue;
    if (!best || row.y < best.row.y) best = { row, score };
  }
  return best;
}

export function createOcrChatSwitcher(opts: OcrChatSwitcherOptions): (chat: string) => Promise<{ ok: boolean; reason?: string }> {
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (() => Date.now());
  let seq = 0;

  /** 清搜索框并退出搜索浮层；任何一步失败都不抛。 */
  const cleanupSearch = async (): Promise<void> => {
    try {
      if (opts.ui.clearInput) await opts.ui.clearInput();
    } catch {
      /* ignore */
    }
    try {
      await opts.ui.key("ESC");
    } catch {
      /* ignore */
    }
  };

  return async (chat: string): Promise<{ ok: boolean; reason?: string }> => {
    try {
      mkdirSync(opts.workDir, { recursive: true });
      const tag = `${now()}-${++seq}`;
      const pre = await opts.ui.screenshot(join(opts.workDir, `pc-switch-${tag}-pre.png`));
      if (!pre.ok || !pre.path || !pre.w || !pre.h) return { ok: false, reason: `切换前截图失败：${pre.error ?? "unknown"}` };

      const box = searchBoxPoint(pre.w, pre.h);
      const clickedBox = await opts.ui.click(box.x, box.y);
      if (!clickedBox.ok) return { ok: false, reason: `点击搜索框失败：${clickedBox.error ?? "unknown"}` };
      await sleep(350);

      // 搜索框里可能残留上次的查询（包括上一次失败）；先清空。
      if (opts.ui.clearInput) {
        const cleared = await opts.ui.clearInput();
        if (!cleared.ok) {
          await cleanupSearch();
          return { ok: false, reason: `清空搜索框失败：${cleared.error ?? "unknown"}` };
        }
      }
      const typed = await opts.ui.typeText(chat);
      if (!typed.ok) {
        await cleanupSearch();
        return { ok: false, reason: `搜索词粘贴失败：${typed.error ?? "unknown"}` };
      }

      let picked: { row: PcChatRow; score: number } | null = null;
      for (let attempt = 0; attempt < 2 && !picked; attempt++) {
        await sleep(800);
        const shot = await opts.ui.screenshot(join(opts.workDir, `pc-switch-${tag}-search${attempt}.png`));
        if (!shot.ok || !shot.path || !shot.w || !shot.h) continue;
        let png: Buffer;
        try {
          png = readFileSync(shot.path);
        } catch {
          continue;
        }
        try {
          const r = await opts.ocr.recognize(png, searchResultRegion(shot.w, shot.h));
          picked = pickChatRow(r.lines ?? [], chat);
        } catch (err) {
          log("pc-switch.ocr-error", { chat, error: String((err as Error)?.message ?? err).slice(0, 120) });
        }
      }
      if (!picked) {
        await cleanupSearch();
        log("pc-switch.not-found", { chat });
        return { ok: false, reason: "搜索结果里找不到目标会话" };
      }

      const x = Math.round(picked.row.x + picked.row.w / 2);
      const y = Math.round(picked.row.y + picked.row.h / 2);
      const clicked = await opts.ui.click(x, y);
      if (!clicked.ok) {
        await cleanupSearch();
        return { ok: false, reason: `点击搜索结果失败：${clicked.error ?? "unknown"}` };
      }
      log("pc-switch.clicked", { chat, x, y, score: picked.score, ocr: picked.row.text.slice(0, 40) });
      await sleep(700);
      return { ok: true };
    } catch (err) {
      await cleanupSearch();
      return { ok: false, reason: `切换会话异常：${String((err as Error)?.message ?? err).slice(0, 160)}` };
    }
  };
}
