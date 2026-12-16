/**
 * v7.0 第四阶段：PC 微信「引用回复」的定位器（纯 OCR 行匹配，不碰 UI）。
 *
 * 实测（2026-12-16）：
 *   - 在收到的消息气泡上右键 → 菜单最后几项里有「引用」→ 点击后输入框上方出现
 *     「发送者：原消息」引用条（再输入正文按 Enter 就是引用回复）。
 *   - 右键菜单的位置随气泡位置浮动、还可能被屏幕底部截断，不能写死坐标；用 OCR 找「引用」。
 *   - 不是每条收到的消息都适合引用（截图只覆盖当前一屏）；找不到就返回 null，
 *     让上层安全回退原来的手机引用。
 */

import type { Rect } from "../image/image.ts";
import type { PcChatRow } from "./pc-switcher.ts";

/** 聊天正文区域（1102×801 实测：标题下方到输入框上方）。 */
export function quoteBubbleRegion(width: number, height: number): Rect {
  return {
    x: Math.round(width * 0.3),
    y: Math.round(height * 0.06),
    w: Math.round(width * 0.7),
    h: Math.round(height * 0.68),
  };
}

function clean(text: string): string {
  return String(text ?? "")
    .replace(/\s+/g, "")
    .replace(/[，。！？、：；,.!?:;*“”"'（）()【】\[\]<>《》=]/g, "")
    .toLowerCase();
}

/** 引用目标文本与 OCR 行的相似度（0~1）。长文本容忍 OCR 认残，短文本必须精确/包含。 */
export function quoteTextScore(expected: string, lineText: string): number {
  const want = clean(expected);
  const got = clean(lineText);
  if (!want || !got) return 0;
  if (got === want) return 1;
  if (want.length >= 4 && got.includes(want)) return 0.95;
  if (got.length >= 4 && want.includes(got)) return 0.9;
  if (want.length < 4) return 0;
  const chars = [...new Set(want)];
  let hit = 0;
  for (const ch of chars) if (got.includes(ch)) hit++;
  return hit / chars.length;
}

/**
 * 从当前屏的 OCR 行里找引用目标。
 * 只考虑左侧收到的气泡起点（row.x 在窗口左 68% 以内），优先分数高、同分取更靠下（最新）的那条。
 */
export function pickQuoteBubble(lines: PcChatRow[], quoteText: string, width: number): { row: PcChatRow; score: number } | null {
  let best: { row: PcChatRow; score: number } | null = null;
  for (const row of lines) {
    if (row.x > width * 0.68) continue;
    const score = quoteTextScore(quoteText, row.text);
    if (score < 0.78) continue;
    if (!best || score > best.score || (score === best.score && row.y > best.row.y)) best = { row, score };
  }
  return best;
}

/** 右键菜单里的「引用」项。 */
export function pickQuoteMenuItem(lines: PcChatRow[]): PcChatRow | null {
  let best: PcChatRow | null = null;
  for (const row of lines) {
    const t = clean(row.text);
    if (t !== "引用" && t !== "引用回复") continue;
    // 菜单只可能有一个「引用」项；万一消息正文里也有同字样的行，取最靠下的（菜单在气泡下方弹出）。
    if (!best || row.y > best.y) best = row;
  }
  return best;
}
