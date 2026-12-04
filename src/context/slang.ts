/**
 * 群里的「表达」取样（2026-12-01，借鉴 MaiBot 的 expression/jargon 学习）。
 *
 * 为什么：光靠"说话方式"样本，模型学到的是句式；真正让回复像本群人的，是群里反复出现的
 * 那几个词/梗（笑死 / 逆天 / 绷不住 / 啊这）。这里从最近的消息里数出来，注入几条，
 * 让它可以顺手用——但只是"可以用"，不是"每条都塞"。
 *
 * 纯函数，不读文件；由 autochat 把 PC 读到的消息传进来。
 */

export interface SlangMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
}

export interface SlangOptions {
  /** 至少出现在几条消息里才算"常这么说" */
  minCount?: number;
  /** 最多给几条 */
  max?: number;
}

/** 中文网络里常见、且放进群聊不会出错的表达。只收 2 字以上的，单字太吵。 */
const CANDIDATES = [
  "笑死",
  "笑不活",
  "逆天",
  "离谱",
  "绷不住",
  "难绷",
  "啊这",
  "属于是",
  "绝了",
  "破防",
  "好家伙",
  "我服了",
  "救命",
  "麻了",
  "不是吧",
  "真的假的",
  "太草了",
  "有一说一",
  "没绷住",
  "乐死",
  "典中典",
  "急了",
  "这下",
  "怎么说呢",
];

/** 这些短句到处都是，不算"群里的表达" */
const STOP = new Set([
  "好的",
  "哈哈",
  "哈哈哈",
  "哈哈哈哈",
  "在吗",
  "没有",
  "可以",
  "收到",
  "谢谢",
  "晚安",
  "早上好",
  "行吧",
  "好吧",
  "对的",
  "是的",
  "不是",
  "什么",
  "怎么",
  "这个",
  "那个",
]);

export function extractSlang(messages: SlangMessage[], opts: SlangOptions = {}): string[] {
  const minCount = Math.max(2, Math.round(opts.minCount ?? 2));
  const max = Math.max(1, Math.min(12, Math.round(opts.max ?? 8)));
  const rows = (messages || [])
    .filter((m) => m && m.from === "other")
    .map((m) => ({
      text: String(m.text ?? "").trim(),
      sender: m.sender ? String(m.sender) : "",
    }))
    .filter((r) => r.text && r.text.length <= 200)
    // 占位符（[图片]/[表情]/[链接]）不是群里的话
    .filter((r) => !/^\[[^\]]{1,8}\]/.test(r.text));
  if (rows.length === 0) return [];

  const hits = new Map<string, number>();
  for (const word of CANDIDATES) {
    let n = 0;
    for (const r of rows) if (r.text.includes(word)) n++;
    if (n >= minCount) hits.set(word, n);
  }

  // 群里反复出现的短句（整条等于它），比如「难绷」「这下真成小丑了」
  // 整条重复的短句：要求至少两个人说过，否则只是某个人的口头禅
  const short = new Map<string, { n: number; who: Set<string> }>();
  for (const r of rows) {
    const t = r.text.replace(/[。！!？?~～\s]+$/g, "").trim();
    if (t.length < 2 || t.length > 10) continue;
    if (STOP.has(t)) continue;
    if (/[0-9]{3,}|https?:|www\./.test(t)) continue;
    const cur = short.get(t) ?? { n: 0, who: new Set<string>() };
    cur.n++;
    if (r.sender) cur.who.add(r.sender);
    short.set(t, cur);
  }
  for (const [t, v] of short) {
    if (v.n >= minCount && v.who.size >= 2 && !hits.has(t)) hits.set(t, v.n);
  }

  return [...hits.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, max)
    .map(([word]) => word);
}