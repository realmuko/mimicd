/**
 * 认人：群聊里「这句话是谁说的」。
 *
 * 为什么要单独一套（2026-11-23 用户指出「群聊读信息要记人」）：
 * 现在靠 OCR 读气泡上方那行昵称，但昵称是**小字**，OCR 经常读空、读歪、或者两行粘一起
 * （真机见过「魔法师老咸鱼：」被读成「魔法师老咸」「：」）。更麻烦的是它不稳定：
 * 同一个人在两条消息上可能一次读到、一次读空，于是世界模型里同一个人被当成两个人，
 * 接话自然接不到人。
 *
 * 头像比昵称稳得多：同一个人头像几乎不变，尺寸小、颜色块固定，算个 dHash 就能认。
 * 所以这套的做法是：**头像认身份，OCR 的昵称只用来给这个身份起名**（多条投票，读歪一次不影响）。
 *
 * 边界：只做识别，不改手机状态；不联网。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { dhash, type Bitmap, type Rect } from "../image/image.ts";

export interface AvatarSignature {
  /** 头像内容的 dHash（16 位十六进制） */
  dhash: string;
  /** 平均色，当第二判据（有的人头像很淡，dHash 会抖） */
  color: [number, number, number];
}

export interface Person {
  id: string;
  dhash: string;
  /**
   * 这个人见过的几个头像哈希（最多 4 个）。
   *
   * 为什么要多个（2026-11-23 实测）：头像裁切框每次可能差几个像素，dHash 跟着抖；
   * 只存最后一个的话，同一个人会被拆成好几个 id（名册里出现过 Retrovirus×11 和
   * Retrovirus×1 两个条目）。存一组，任何一个对上就算同一个人。
   */
  hashes?: string[];
  color: [number, number, number];
  /** OCR 读到的名字 → 票数。名字是「读出来的」，不是权威，所以只记票 */
  names: Record<string, number>;
  /** 见过多少次（用来判断这个身份稳不稳） */
  seen: number;
  lastSeenAt: number;
}

export interface PeopleFile {
  version: 1;
  people: Person[];
}

/** 头像方块：左侧一条竖带里，非背景色的连续块。 */
export function findAvatarBlocks(bmp: Bitmap, opts: { area?: Rect; bandWidth?: number } = {}): Rect[] {
  const area = opts.area ?? { x: 0, y: Math.round(bmp.height * 0.08), w: bmp.width, h: Math.round(bmp.height * 0.86) };
  // 头像带宽要够放下整个头像（真机 1080 宽时头像约 32..139）；窄了会把头像切掉一半，
  // 算出来的边长为 97 而不是 107，y 也跟着偏移 —— 认人就会错位到上一条消息。
  const bandW = opts.bandWidth ?? Math.round(bmp.width * 0.16);
  const bg = sampleBg(bmp, area);
  const diffAt = (x: number, y: number): number => {
    const p = (y * bmp.width + x) * 4;
    return (
      Math.abs(bmp.data[p]! - bg[0]) + Math.abs(bmp.data[p + 1]! - bg[1]) + Math.abs(bmp.data[p + 2]! - bg[2])
    );
  };

  // 先做行投影：这一行在头像带里有没有东西
  const rows: boolean[] = [];
  for (let y = area.y; y < area.y + area.h; y++) {
    let hit = 0;
    for (let x = area.x; x < Math.min(bmp.width, area.x + bandW); x += 2) if (diffAt(x, y) > 30) hit++;
    rows[y - area.y] = hit > 4;
  }

  // 连续块 → 大概就是头像（高度太小的当噪声丢掉）
  const minSize = Math.round(bmp.width * 0.05);
  const maxSize = Math.round(bmp.width * 0.14);
  const blocks: Rect[] = [];
  let start = -1;
  const flush = (endExclusive: number) => {
    if (start < 0) return;
    const h = endExclusive - start;
    if (h < minSize || h > maxSize * 2) {
      start = -1;
      return;
    }
    const yTop = area.y + start;
    // 横向范围：取这个块中间那一行
    const yMid = yTop + Math.round(h / 2);
    let x0 = -1;
    let x1 = -1;
    for (let x = area.x; x < Math.min(bmp.width, area.x + bandW); x++) {
      if (diffAt(x, yMid) > 30) {
        if (x0 < 0) x0 = x;
        x1 = x;
      }
    }
    if (x0 < 0) {
      start = -1;
      return;
    }
    // 宽高取最小边，保证是正方形（头像就是方的）
    const side = Math.min(h, x1 - x0 + 1);
    blocks.push({ x: x0, y: yTop + Math.round((h - side) / 2), w: side, h: side });
    start = -1;
  };
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && start < 0) start = i;
    else if (!rows[i] && start >= 0) flush(i);
  }
  flush(rows.length);
  return blocks;
}

function sampleBg(bmp: Bitmap, area: Rect): [number, number, number] {
  // 消息区顶部一小块一般是空的（聊天背景）
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  for (let y = area.y + 2; y < area.y + 12; y++) {
    for (let x = Math.round(bmp.width * 0.4); x < Math.round(bmp.width * 0.6); x += 3) {
      if (x >= bmp.width || y >= bmp.height) continue;
      const p = (y * bmp.width + x) * 4;
      xs.push(bmp.data[p]!);
      ys.push(bmp.data[p + 1]!);
      zs.push(bmp.data[p + 2]!);
    }
  }
  const med = (a: number[]) => (a.length ? a.sort((x, y) => x - y)[Math.floor(a.length / 2)]! : 237);
  return [med(xs), med(ys), med(zs)];
}

/** 取出头像的特征：dHash + 平均色。 */
export function avatarSignature(bmp: Bitmap, rect: Rect): AvatarSignature {
  // 只取中间那一块，绕开气泡头像边缘的白边/圆角
  const inset = Math.round(Math.min(rect.w, rect.h) * 0.12);
  const x0 = Math.max(0, rect.x + inset);
  const y0 = Math.max(0, rect.y + inset);
  const w = Math.max(1, Math.min(bmp.width - x0, rect.w - inset * 2));
  const h = Math.max(1, Math.min(bmp.height - y0, rect.h - inset * 2));
  const sub: Bitmap = { width: w, height: h, data: cropBuffer(bmp, x0, y0, w, h) };
  const [r, g, b] = meanColor(sub);
  return { dhash: dhash(sub), color: [r, g, b] };
}

function cropBuffer(bmp: Bitmap, x: number, y: number, w: number, h: number): Buffer {
  const out = Buffer.alloc(w * h * 4);
  for (let row = 0; row < h; row++) {
    bmp.data.copy(out, row * w * 4, ((y + row) * bmp.width + x) * 4, ((y + row) * bmp.width + x + w) * 4);
  }
  return out;
}

function meanColor(bmp: Bitmap): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const n = bmp.width * bmp.height;
  for (let i = 0; i < bmp.data.length; i += 4) {
    r += bmp.data[i]!;
    g += bmp.data[i + 1]!;
    b += bmp.data[i + 2]!;
  }
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

function popcount(n: number): number {
  let c = 0;
  while (n) {
    n &= n - 1;
    c++;
  }
  return c;
}

/** 两个 dHash 的汉明距离（按十六进制逐位算）。 */
export function hashDistance(a: string, b: string): number {
  if (a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i]!, 16);
    const y = parseInt(b[i]!, 16);
    if (Number.isNaN(x) || Number.isNaN(y)) return 64;
    d += popcount(x ^ y);
  }
  return d;
}

/** 颜色差（欧氏距离，0~441）。 */
function colorDistance(a: readonly number[], b: readonly number[]): number {
  return Math.sqrt((a[0]! - b[0]!) ** 2 + (a[1]! - b[1]!) ** 2 + (a[2]! - b[2]!) ** 2);
}

export const MATCH_HAMMING = 12;
export const MATCH_COLOR = 42;

/** 在一堆人里找最像这个头像的；都不像就返回 null（宁可当新人，也别认错人）。 */
export function matchPerson(people: readonly Person[], sig: AvatarSignature): Person | null {
  let best: { p: Person; d: number } | null = null;
  for (const p of people) {
    const candidates = [p.dhash, ...(p.hashes ?? [])];
    let hd = 64;
    for (const h of candidates) hd = Math.min(hd, hashDistance(h, sig.dhash));
    if (hd > MATCH_HAMMING) continue;
    if (colorDistance(p.color, sig.color) > MATCH_COLOR) continue;
    if (!best || hd < best.d) best = { p, d: hd };
  }
  return best?.p ?? null;
}

/** 记录一个新的头像哈希（同一个人的第 2、3 个样子），最多留 4 个。 */
export function rememberHash(person: Person, hash: string): void {
  const list = person.hashes ?? [];
  if (hash === person.dhash || list.includes(hash)) return;
  list.push(hash);
  person.hashes = list.slice(-4);
}

/** 给这个人投一票名字；读歪的少数票不会盖掉多数票。 */
export function voteName(person: Person, rawName: string): string | null {
  const name = String(rawName ?? "").replace(/\s+/g, "").replace(/[：:]$/, "").trim();
  if (!name || name.length > 12) return null;
  if (/^\d+$/.test(name)) return null;
  person.names[name] = (person.names[name] ?? 0) + 1;
  return name;
}

/** 这个人现在最可靠的名字：票最多的那个。 */
export function bestName(person: Person): string | null {
  const entries = Object.entries(person.names ?? {});
  if (entries.length === 0) return null;
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0]![0];
}

/** 名字脱敏/裁剪：太长或明显是噪声的就不要。 */
export function displayName(person: Person, fallback: string): string {
  const n = bestName(person);
  return n && n.length <= 12 ? n : fallback;
}

export class PeopleBook {
  readonly #file?: string;
  #people: Person[] = [];

  constructor(file?: string) {
    this.#file = file;
  }

  load(): void {
    if (!this.#file || !existsSync(this.#file)) return;
    try {
      const data = JSON.parse(readFileSync(this.#file, "utf8")) as PeopleFile;
      this.#people = Array.isArray(data.people) ? data.people : [];
    } catch {
      this.#people = [];
    }
  }

  save(): void {
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    const data: PeopleFile = { version: 1, people: this.#people };
    writeFileSync(this.#file, JSON.stringify(data, null, 2), "utf8");
  }

  get size(): number {
    return this.#people.length;
  }

  list(): Person[] {
    return [...this.#people];
  }

  /**
   * 认一个人：认出来就更新，认不出来就新建。
   * `ocrName` 只是投票用的线索，可以为空（读不到昵称照样能记这个头像）。
   */
  identify(sig: AvatarSignature, ocrName?: string, now = Date.now()): { person: Person; isNew: boolean } {
    const hit = matchPerson(this.#people, sig);
    if (hit) {
      hit.seen++;
      hit.lastSeenAt = now;
      // 同一张头像在不同帧里 dHash 会抖：把新的样子也收进这组哈希，
      // 而不是直接覆盖（覆盖会让老样子再也认不出来，一个人裂成好几个 id）
      rememberHash(hit, sig.dhash);
      hit.color = sig.color;
      if (ocrName) voteName(hit, ocrName);
      if (this.#people.length > 400) this.#people.sort((a, b) => b.lastSeenAt - a.lastSeenAt).splice(300);
      return { person: hit, isNew: false };
    }
    const person: Person = {
      id: `p${createHash("sha1").update(`${sig.dhash}|${sig.color.join(",")}`).digest("hex").slice(0, 8)}`,
      dhash: sig.dhash,
      color: sig.color,
      names: {},
      seen: 1,
      lastSeenAt: now,
    };
    if (ocrName) voteName(person, ocrName);
    this.#people.push(person);
    return { person, isNew: true };
  }
}

/**
 * 消息的纵坐标和头像方块有重叠就算这个头像属于这条消息。
 *
 * 重叠不到时，退一步找「离这条消息最近的头像」——连发的几条消息、或者头像恰好被识别成
 * 上一条的，都靠这个兜底；但距离限死在 1.2 个头像高以内，太远宁可认不出（认错人比认不出更糟）。
 */
export function avatarForMessage(
  blocks: readonly Rect[],
  msg: { y: number; h: number },
  opts: { maxGapFactor?: number } = {},
): Rect | null {
  const msgTop = msg.y;
  const msgBottom = msg.y + Math.max(msg.h, 12);
  let best: { r: Rect; overlap: number } | null = null;
  for (const r of blocks) {
    const top = Math.max(msgTop, r.y);
    const bottom = Math.min(msgBottom, r.y + r.h);
    const overlap = bottom - top;
    if (overlap <= 0) continue;
    if (!best || overlap > best.overlap) best = { r, overlap };
  }
  if (best) return best.r;

  const gapFactor = opts.maxGapFactor ?? 1.2;
  let near: { r: Rect; gap: number } | null = null;
  for (const r of blocks) {
    const gap = r.y + r.h < msgTop ? msgTop - (r.y + r.h) : r.y > msgBottom ? r.y - msgBottom : 0;
    if (gap > r.h * gapFactor) continue;
    if (!near || gap < near.gap) near = { r, gap };
  }
  return near?.r ?? null;
}