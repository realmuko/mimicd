/**
 * 情景包：把「消息流」压成模型能读懂的「现在是什么局面」。
 *
 * 为什么要有它（2026-11-30）：v4 从 PC 库能读到完整历史，但喂给模型的仍然只是
 * 「这一批新消息里最后 12 条」，而且没有时间、没有谁在回谁、没有「我最后说的是什么」。
 * 模型看到的就是一串没有上下文的句子，接话自然接不上。
 *
 * 这里只做**纯函数**：给定一串消息（老的在前）与「现在」，切出一段「这次对话」，
 * 补上时间轴 / 间隔 / 引用关系 / 谁还没被回，再渲染成提示词里的一段。
 * 不做 IO、不调模型 —— 方便离线用真实数据回放对比。
 */

export type PackSide = "me" | "other" | "unknown";

export interface PackMessage {
  /** 消息时间（毫秒）。OCR 路径可能没有，给 0 */
  at?: number;
  from: PackSide;
  /** 群聊里的发送者昵称 */
  sender?: string;
  text: string;
  /** PC 库给的类型名（文本/图片/表情/链接…），只用于判断要不要特殊提示 */
  type?: string;
}

export interface PackOptions {
  /** 「现在」 */
  now: number;
  chat: string;
  kind?: "group" | "dm" | "unknown";
  /** 一次对话最多带多少条（超出从最老的截） */
  maxMessages?: number;
  /** 两条消息间隔超过这个值，就认为「换了一段对话」，不再往前带 */
  breakMs?: number;
  /** 自己最近发过的话：用来判「这句我是不是刚说过」（复读闸用，渲染时可省） */
  ownRecent?: string[];
}

export interface PackEntry {
  at: number;
  /** 距上一条的毫秒数（第一条为 0） */
  gapMs: number;
  from: PackSide;
  who: string;
  text: string;
  /** 引用了谁的那句话：`[引用 张三：…]` 解出来的 */
  quote?: { who: string; text: string };
  /** 这条是不是别人问的话（粗判，给「他还在等你答」用） */
  asks?: boolean;
  /** 是不是这一段的最后一条 */
  latest?: boolean;
}

export interface ContextPack {
  chat: string;
  kind: "group" | "dm" | "unknown";
  now: number;
  /** 为什么从这段开始：gap=前面断过；cap=到条数上限了（更早的还有）；none=这就是全部 */
  cutReason: "none" | "gap" | "cap";
  /** 这一段对话（老的在前），已剔掉「不该喂给模型」的 */
  entries: PackEntry[];
  /** 这一段开始前，距离上一段有多久（0 = 之前没聊过） */
  breakBeforeMs: number;
  /** 最后一条消息的时间；没消息就是 now */
  lastAt: number;
  /** 我最后说的话（可能不在这一段里 —— 由调用方把更早的 ownRecent 传进来） */
  lastMine?: { at: number; text: string };
  /** 我在这段里说过的话（含更早的 ownRecent），老的在前；渲染时给 3 条就够 */
  myRecent: Array<{ at: number; text: string }>;
  /** 最后一条之后，对方连着发了几条、还没被我回 */
  unanswered: {
    count: number;
    texts: string[];
    /** 其中有没有问句 */
    asks: boolean;
  };
  /** 我最后一句之后，对方有没有接（false = 我那句话掉地上了） */
  myLastWasAnswered: boolean;
  /** 这一段里出现过的人（群聊按发言条数从多到少） */
  speakers: Array<{ who: string; count: number }>;
  /** 渲染时想让人一眼看到的怪东西（空 = 没异常） */
  notes: string[];
}

const DEFAULT_MAX = 60;
const DEFAULT_BREAK_MS = 45 * 60 * 1000;

/** 一句「像在问」的粗判。不追求准，只用来提示「他还在等你答」。 */
export function looksLikeQuestion(text: string): boolean {
  const s = String(text ?? "").trim();
  if (!s) return false;
  if (/[?？]\s*$/.test(s)) return true;
  if (/(吗|呢|嘛|么|不|没)\s*$/.test(s)) return true;
  if (/^(在吗|在不在|有人吗|咋样了|怎么样了)/.test(s)) return true;
  return false;
}

/** 从 `[引用 张三：原文]` 里解出被引的话；解不出就是 null。 */
export function parseQuote(text: string): { who: string; text: string } | null {
  const m = /^\[引用\s*([^：:\]]*)[：:]([^\]]*)\]/.exec(String(text ?? ""));
  if (!m) return null;
  return { who: (m[1] ?? "").trim(), text: cleanQuote((m[2] ?? "").trim()) };
}

/** 被引用的是卡片/小程序时，原文是一段 XML —— 给人看的是「一张卡片」，不是标签。 */
function cleanQuote(s: string): string {
  const t = s.trim();
  if (!t) return "";
  if (/^<[a-z!/?]/i.test(t) || /<msg>|<appmsg/i.test(t)) return "一张卡片";
  return t;
}

/**
 * 切出「这一段对话」：从最后一条往前收，遇到超过 breakMs 的空档或条数上限就停。
 * 返回的 entries 老的在前。
 */
export function segment(
  messages: PackMessage[],
  opts: PackOptions,
): { entries: PackEntry[]; breakBeforeMs: number; cutReason: "none" | "gap" | "cap" } {
  const now = Number(opts.now) || Date.now();
  const breakMs = opts.breakMs ?? DEFAULT_BREAK_MS;
  const max = Math.max(2, Math.min(500, Math.round(opts.maxMessages ?? DEFAULT_MAX)));

  // 先清掉空的 / 系统行
  const rows = (messages || [])
    .map((m) => ({ ...m, text: String(m?.text ?? "").trim() }))
    .filter((m) => m.text && m.from !== "unknown");
  if (rows.length === 0) return { entries: [], breakBeforeMs: 0, cutReason: "none" };

  // 从末尾往前收：time 缺失（OCR 路径）时只按条数收
  const picked: typeof rows = [];
  let cutReason: "none" | "gap" | "cap" = "none";
  for (let i = rows.length - 1; i >= 0; i--) {
    if (picked.length >= max) {
      cutReason = "cap";
      break;
    }
    const cur = rows[i]!;
    const prevNewer = picked[0];
    if (cur.at && prevNewer?.at && prevNewer.at - cur.at > breakMs) {
      cutReason = "gap";
      break;
    }
    picked.unshift(cur);
  }

  // 这一段之前那条 → 算出「这段开始前空档多久」
  const firstIdx = rows.indexOf(picked[0]!);
  const before = firstIdx > 0 ? rows[firstIdx - 1] : undefined;
  const breakBeforeMs = before?.at && picked[0]?.at ? Math.max(0, (picked[0].at ?? 0) - before.at) : 0;

  const entries: PackEntry[] = [];
  for (let i = 0; i < picked.length; i++) {
    const m = picked[i]!;
    const prev = picked[i - 1];
    const at = m.at ?? (prev?.at ? prev.at + 1000 : now);
    const gapMs = prev ? Math.max(0, (prev.at ? at - (prev.at ?? at) : 0)) : 0;
    const who = m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方";
    const quote = parseQuote(m.text);
    // 引用前缀已经进了 quote：正文里再留一份会读成「〔回 X「…」〕[引用 X：…] 正文」
    const body = quote ? m.text.slice(m.text.indexOf("]") + 1).trim() : m.text;
    entries.push({
      at,
      gapMs: i === 0 ? 0 : gapMs,
      from: m.from,
      who,
      text: body || m.text,
      ...(quote ? { quote } : {}),
      ...(m.from === "other" && looksLikeQuestion(m.text) ? { asks: true } : {}),
      ...(i === picked.length - 1 ? { latest: true } : {}),
    });
  }
  return { entries, breakBeforeMs, cutReason };
}

/** 从 entries + 更早的 ownRecent，算出「局面」。 */
export function buildContextPack(messages: PackMessage[], opts: PackOptions): ContextPack {
  const now = Number(opts.now) || Date.now();
  const kind = opts.kind ?? "unknown";
  const { entries, breakBeforeMs, cutReason } = segment(messages, opts);

  // 我最后说的话：优先这一段里的，退到调用方给的更早记录
  let lastMine: ContextPack["lastMine"];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.from === "me") {
      lastMine = { at: e.at, text: e.text };
      break;
    }
  }
  if (!lastMine && opts.ownRecent?.length) {
    lastMine = { at: 0, text: opts.ownRecent[opts.ownRecent.length - 1]! };
  }

  // 我在这段/更早说过的话：给模型对齐「自己刚才说了什么」用，别重复、也别装没说过
  const myRecent: Array<{ at: number; text: string }> = [];
  for (const e of entries) {
    if (e.from !== "me") continue;
    myRecent.push({ at: e.at, text: e.text });
  }
  if (myRecent.length === 0 && opts.ownRecent?.length) {
    for (const t of opts.ownRecent.slice(-5)) myRecent.push({ at: 0, text: t });
  }

  // 最后一条之后对方连着发了几条
  let i = entries.length - 1;
  const tail: PackEntry[] = [];
  while (i >= 0 && entries[i]!.from === "other") {
    tail.unshift(entries[i]!);
    i--;
  }
  const unanswered = {
    count: tail.length,
    texts: tail.map((e) => e.text),
    asks: tail.some((e) => e.asks),
  };

  // 我最后一句之后有没有人接：这一段最后一条是对方说的，就说明我那句话被接住了
  const myLastWasAnswered = entries.length > 0 && entries[entries.length - 1]!.from === "other";

  // 发言人统计
  const tally = new Map<string, number>();
  for (const e of entries) {
    if (e.from === "other") tally.set(e.who, (tally.get(e.who) ?? 0) + 1);
  }
  const speakers = [...tally.entries()]
    .map(([who, count]) => ({ who, count }))
    .sort((a, b) => b.count - a.count);

  const notes: string[] = [];
  const lastAt = entries.length ? entries[entries.length - 1]!.at : now;
  if (entries.length && entries.every((e) => e.from === "other") && entries.length > 3) {
    notes.push("这一整段都是对方在说，你一句没接");
  }

  return {
    chat: String(opts.chat ?? ""),
    kind,
    now,
    entries,
    breakBeforeMs,
    cutReason,
    lastAt,
    ...(lastMine ? { lastMine } : {}),
    myRecent: myRecent.slice(-5),
    unanswered,
    myLastWasAnswered,
    speakers,
    notes,
  };
}

/** 毫秒 → 人话（3 小时 20 分 / 4 分钟 / 2 天） */
export function formatGap(ms: number): string {
  const s = Math.max(0, Math.round(Number(ms) || 0)) / 1000;
  if (s < 60) return `${Math.round(s) || 1} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const restM = m % 60;
  if (h < 24) return restM ? `${h} 小时 ${restM} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  const restH = h % 24;
  return restH ? `${d} 天 ${restH} 小时` : `${d} 天`;
}

/** 时间戳 → 「11-30 23:14」；跨年了才带年份。 */
export function formatWhen(at: number, now = Date.now()): string {
  if (!at) return "";
  const d = new Date(at);
  const n = new Date(now);
  const pad = (x: number) => String(x).padStart(2, "0");
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getFullYear() === n.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}

const WEEK = ["日", "一", "二", "三", "四", "五", "六"];

/** 现在几点、周几、大概什么时段 —— 很多人接不上话是没意识到「几点了」。 */
export function describeNow(now: number): string {
  const d = new Date(now);
  const h = d.getHours();
  const period = h < 5 ? "凌晨" : h < 9 ? "早上" : h < 12 ? "上午" : h < 14 ? "中午" : h < 18 ? "下午" : h < 23 ? "晚上" : "深夜";
  return `${formatWhen(now, now)}（周${WEEK[d.getDay()]}，${period}）`;
}

/**
 * 渲染成提示词里的「最近对话」段。
 *
 * 尽量短：每条一行，空档用「（隔了 …）」单独一行，不加解释性文字 ——
 * 提示词里每多一句说明，模型的注意力就少一分给真正的内容。
 */
export function renderContextPack(pack: ContextPack, opts: { withTime?: boolean } = {}): string {
  const withTime = opts.withTime ?? true;
  const lines: string[] = [];
  const head = describeNow(pack.now);
  lines.push(`现在是 ${head}。`);
  if (pack.cutReason === "gap" && pack.breakBeforeMs > 0) {
    lines.push(`上一段对话是 ${formatGap(pack.breakBeforeMs)}前，已经断了。`);
  } else if (pack.cutReason === "cap") {
    lines.push(`前面还有更早的消息（没带进来），这里从 ${formatWhen(pack.entries[0]?.at ?? 0, pack.now)} 开始。`);
  } else if (pack.entries.length) {
    const first = pack.entries[0]!;
    const last = pack.entries[pack.entries.length - 1]!;
    lines.push(`这段是连着聊下来的（${formatWhen(first.at, pack.now)} 到 ${formatWhen(last.at, pack.now)}，${pack.entries.length} 条）。`);
  }

  if (pack.entries.length === 0) {
    lines.push("（这一段没读到能用的文字）");
    return lines.join("\n");
  }

  for (let i = 0; i < pack.entries.length; i++) {
    const e = pack.entries[i]!;
    const prev = pack.entries[i - 1];
    // 空档：换人 + 超过 5 分钟就标一下；同一人连发不标（那是打字快）
    if (i > 0 && e.gapMs >= 5 * 60 * 1000 && (!prev || prev.from !== e.from)) {
      lines.push(`（隔了 ${formatGap(e.gapMs)}）`);
    }
    const at = withTime ? `${formatWhen(e.at, pack.now)} ` : "";
    const quote = e.quote ? `〔回 ${e.quote.who || "某人"}「${clip(e.quote.text, 30)}」〕` : "";
    const last = e.latest ? "   ← 最新这句" : "";
    lines.push(`${at}${e.who}：${quote}${clip(e.text, 200)}${last}`);
  }

  lines.push("");
  if (pack.lastMine) {
    const answered = pack.myLastWasAnswered ? "" : "，之后没人接";
    lines.push(`你最后说的是「${clip(pack.lastMine.text, 60)}」${pack.lastMine.at ? `（${formatWhen(pack.lastMine.at, pack.now)}）` : ""}${answered}。`);
    // 再往前 1~3 句：避免"刚说完就忘"，也避免重复自己
    const earlier = pack.myRecent.slice(0, -1).slice(-3);
    for (const m of earlier) {
      lines.push(`再往前你说过「${clip(m.text, 50)}」${m.at ? `（${formatWhen(m.at, pack.now)}）` : ""}。`);
    }
  }
  if (pack.unanswered.count > 1 && pack.unanswered.count < pack.entries.length) {
    lines.push(`他最后连发了 ${pack.unanswered.count} 条，你还没回${pack.unanswered.asks ? "，里面有问题" : ""}。`);
  }
  if (pack.kind === "group" && pack.speakers.length > 1) {
    lines.push(`这一段说话的人：${pack.speakers.slice(0, 5).map((s) => `${s.who}（${s.count} 条）`).join("、")}。`);
  }
  const staleMs = () => pack.now - pack.lastAt;
  if (pack.entries.length && staleMs() > 20 * 60 * 1000) {
    lines.push(`（最后一条是 ${formatGap(staleMs())}前发的，会话现在静着）`);
  }
  for (const n of pack.notes) lines.push(`（${n}）`);
  return lines.join("\n");
}

function clip(s: string, n: number): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}