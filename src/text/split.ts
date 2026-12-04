/**
 * 把一句回复拆成「连着发出去的几条短消息」。
 *
 * 为什么（2026-11-23 用户指出的）：不是「连发两条」这种特殊玩法，而是真人打字就是这样 ——
 * 一句话太长会拆成两条发：「分手才能活」「这剧本也太现实了」，而不是一句 25 字带逗号的长句。
 * 群里 71% 的 AI 味其实就是「每句都是一气呵成的完整句子」。
 *
 * 拆的规矩，都从群里真实发言反推：
 *  - 句号/问号/感叹号/换行 = 硬断点，一定断；
 *  - 逗号只在片段超过 18 字时才断（群里带逗号的只有 12.6%，别把逗号当默认断点）；
 *  - 太碎的片段（<4 字）并回上一条，别发一串「嗯」「对」；
 *  - 最多 3 条，再多就是刷屏（群里真人连发也很少超过三条）；
 *  - 整句不到 9 个字就别拆了，拆了反而奇怪。
 */

export interface SplitOptions {
  /** 最多几条；0 = 不限（只按内容拆） */
  maxSegments?: number;
  /** 整句多短就不拆 */
  minTotalLength?: number;
  /** 单个片段短于这个值就并回上一条 */
  minPieceLength?: number;
  /** 片段超过这个长度才按逗号再拆 */
  commaSplitOver?: number;
  /**
   * 「空格当断点」只在整句够长时才用（默认 12 字）。
   *
   * 2026-11-23 用户指出「现在全是两条两条」——查出来是我把空格当断点，而模型很爱用空格
   * 代替停顿：「光馒头太干 得配点咸菜」这种 10 个字的一句话被硬拆成两条，于是每条回复
   * 都变成两条。空格是弱信号，句号/问号/换行才是明确要分行。
   */
  spaceSplitMin?: number;
}

export const DEFAULT_SPLIT: Required<SplitOptions> = {
  // 0 = 不限条数（凭感觉，按内容来）；给个 8 的兜底是为了防模型抽风刷屏
  maxSegments: 8,
  minTotalLength: 9,
  minPieceLength: 4,
  commaSplitOver: 18,
  spaceSplitMin: 12,
};

/** 去掉句尾的句号（群里没人用句号收尾），顺便清掉多余空白。 */
function tidy(s: string): string {
  return s
    .replace(/[^\S\n]+/g, " ")
    .replace(/[。．.]+$/g, "")
    .trim();
}

export function splitReplySegments(input: string, opts: SplitOptions = {}): string[] {
  const cfg = { ...DEFAULT_SPLIT, ...opts };
  const raw = tidy(String(input ?? "").replace(/\r/g, "\n"));
  if (!raw) return [];

  // 1) 硬断点。感叹号/问号要留在句尾（「能出轨吗？」拆出来还是问句），句号丢掉。
  //    另外：模型有时不写标点、直接拿空格断句（真机：「半价再跑 白天跑就是烧钱」）——
  //    两个汉字之间那个空格就当断点，别把两句硬缝成一句。
  const hardBreak = /[。！？!?\n]/.test(raw);
  const spaced = raw.replace(/([\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, "$1\n");
  const spaceBreak = spaced !== raw;

  // 空格是**弱断点**：只有整句确实长（≥ spaceSplitMin）才当分行用，否则保留原样。
  // 句号/问号/换行是**强断点**：模型明确要分行，照着拆。
  const effective = spaceBreak && !hardBreak && raw.length < cfg.spaceSplitMin ? raw : spaced;
  const hasBreak = hardBreak || (spaceBreak && effective !== raw);
  const rough: string[] = [];
  const re = /([。！？!?\n]+)/;
  const parts = effective.split(re);
  for (let i = 0; i < parts.length; i += 2) {
    const body = parts[i] ?? "";
    const delim = parts[i + 1] ?? "";
    const keep = /[！？!?]/.exec(delim)?.[0] ?? "";
    const t = tidy(`${body}${keep}`);
    if (t) rough.push(t);
  }
  let pieces = rough;

  // 2) 还是太长，按逗号再拆（只拆长的）。逗号拆出来的算「软断点」——
  //    模型只是嫌长才加逗号，拼回去不影响意思；句号/问号/换行拆出来的算「硬断点」，不许拼回去
  //    （「先睡了。晚安」就是两条，拼成「先睡了，晚安」反而不像人说话）。
  type Piece = { text: string; hard: boolean };
  let marked: Piece[] = pieces.map((p) => ({ text: p, hard: true }));
  marked = marked.flatMap((p) =>
    p.text.length > cfg.commaSplitOver
      ? p.text
          .split(/[，,、]/)
          .map(tidy)
          .filter(Boolean)
          .map((t) => ({ text: t, hard: false }))
      : [p],
  );

  // 3) 把太碎的并回上一条（并的时候补个逗号，不然两截会粘在一起）。
  //    分寸：软断点（逗号拆的）按 minPieceLength 判；硬断点只挡「单字」那种碎渣，
  //    三个字的「晚安」该单独发就单独发。
  const merged: Piece[] = [];
  for (const p of marked) {
    const last = merged[merged.length - 1];
    const tooSmall = (x: Piece) => (x.hard ? x.text.length < 2 : x.text.length < cfg.minPieceLength);
    if (last && (tooSmall(last) || tooSmall(p))) {
      last.text = `${last.text}，${p.text}`;
      last.hard = false;
      continue;
    }
    merged.push({ ...p });
  }
  const texts = merged.map((m) => m.text);

  // 4) 超过上限才折（上限默认 8，等于「不限」；真要收紧在 config 里调）
  if (cfg.maxSegments > 0 && texts.length > cfg.maxSegments) {
    const head = texts.slice(0, cfg.maxSegments - 1);
    const tail = texts.slice(cfg.maxSegments - 1).join("，");
    return [...head, tail].filter(Boolean);
  }
  return texts;
}

/** 给日志/体检用：这次拆成了几条、每条多长。 */
export function describeSegments(segments: readonly string[]): string {
  return segments.map((s) => s.length).join("+");
}