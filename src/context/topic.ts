/**
 * 话题摘要（v5.1）：每拍给「当前在聊什么」一个轻量指纹，用于「同一话题别每句都接」。
 *
 * 不调模型，纯词面：中文取 2-gram + 英文/数字词，按出现次数取前 k 个。
 * 指纹相同 = 话题没换；配合「上次发言时间」决定要不要闭嘴听。
 */

export interface TopicMessage {
  from: string;
  text: string;
  sender?: string;
}

export interface TopicDigest {
  /** 关键词（给模型看的摘要） */
  keywords: string[];
  /** 指纹：关键词排序后拼起来取短 hash */
  hash: string;
}

const STOP = new Set([
  "这个", "那个", "什么", "怎么", "就是", "不是", "可以", "我们", "你们", "他们",
  "现在", "已经", "还是", "因为", "所以", "但是", "然后", "感觉", "真的", "有点",
  "一个", "一下", "这么", "那么", "如果", "觉得", "知道", "没什", "时候", "自己",
  "哈哈", "表情", "链接", "引用", "图片", "哈哈", "不是", "没有",
]);

function hashOf(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** 从最近消息里抽关键词；只看对方说的话（自己说的不算新话题）。 */
export function summarizeTopic(messages: TopicMessage[], k = 8): TopicDigest {
  const counts = new Map<string, number>();
  const bump = (w: string) => {
    if (!w || STOP.has(w)) return;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  };
  for (const m of messages) {
    if (!m || m.from !== "other") continue;
    const text = String(m.text ?? "")
      .replace(/\[(链接|图片|表情|引用)[^\]]*\]/g, " ")
      .replace(/<[^>]{0,200}>/g, " ");
    for (const chunk of text.match(/[A-Za-z0-9]{2,}|[\u4e00-\u9fa5]+/g) ?? []) {
      if (/^[A-Za-z0-9]+$/.test(chunk)) {
        bump(chunk.toLowerCase());
        continue;
      }
      for (let i = 0; i + 2 <= chunk.length; i++) bump(chunk.slice(i, i + 2));
    }
  }
  const keywords = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(3, Math.min(12, k)))
    .map(([w]) => w);
  const hash = hashOf(keywords.slice(0, 6).sort().join("|"));
  return { keywords, hash };
}

/**
 * 这条像是在问「具体事物」吗（新闻/版本/价格/研究/事件…）？
 * 用来提示桥接先联网查一下再回答，减少信口开河（2026-12-10 用户要求）。
 */
const FACTUAL_RE =
  /(是什么|什么(东西|玩意|情况|梗)|怎么(样|办|回事|弄)|为什么|为啥|多少(钱|人|次|个)|哪(个|里|家|年|部)|是不是|真的(吗|假的)|有没有|谁知道|查(一下|查)|搜(一下|搜)|求(问|证)|更新(了|内容)|新(版本|补丁)|版本|补丁|发布(会|时间)?|发售|上映|价格|多少钱|新闻|消息|研究|论文|数据|资料)/;

export function looksFactual(text: string): boolean {
  const t = String(text ?? "").trim();
  if (t.length < 4) return false;
  return FACTUAL_RE.test(t);
}
