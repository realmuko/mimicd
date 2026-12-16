/**
 * 策略：决定「这一条要不要回」。
 *
 * 全部是硬规则，不放在 prompt 里（反模式 7）。每条拒绝都要给出可解释的 reason，
 * 这样事件流里能回答「她为什么没理我」。
 */

import type { ChatState, SeenMessage } from "../world/state.ts";
import { mentionsMe } from "../monitor/chat.ts";
import { scoreAttention, type AttentionConfig, type AttentionResult } from "./attention.ts";
import { debounceWait, type DebounceMode } from "./debounce.ts";

export interface PolicyConfig {
  /** 只理这些会话；空数组表示不限 */
  whitelist: string[];
  /** 静默时段（小时，支持跨零点，如 [23, 8]） */
  quietHours: [number, number] | null;
  /** 同一个会话两次回复的最小间隔 */
  minGapMs: number;
  /** 每小时最多主动回复几条 */
  maxPerHour: number;
  /** 自己刚说完后，非点名消息先静默多久（毫秒；0=关） */
  quietAfterOwnMs?: number;
  /** 只回对方说的话（自己刚发过就不接） */
  requireOtherSide: boolean;
  /** 单条回复最长字符数 */
  maxReplyChars: number;
  /** 群聊策略：mention = 只回 @ 我；judge = 交给主模型判断要不要接话 */
  groupStrategy: "mention" | "judge";
  /** 兼容旧配置：等价于 groupStrategy=mention */
  groupMentionOnly?: boolean;
  /** 合并窗口：真人爱把一句话拆成几条发，窗口内先攒着（旧插件 mergeWindowSec 默认 6 秒） */
  mergeWindowMs: number;
  /**
   * 合并窗口最多拖多久就强制放行（默认 3×window）。
   * 没有这个上限，对方一直发、每一拍都「刚看到新消息」，就会永远等下去 ——
   * 旧插件的 pendingText 靠冷却到点才放；这里给一个绝对上限兜底。
   */
  maxMergeWaitMs: number;
  /** 我自己的昵称（用于识别 @） */
  selfNames: string[];
  /**
   * 注意力（v4.1）：没被点名的群聊先由引擎筛一遍，预算用完就歇几轮。
   * 默认关闭 —— 打开前后行为要有明确开关，V3/V4 都是。
   */
  attention?: AttentionConfig;
  /**
   * 防抖（v4.1）：off / fast / natural / steady。
   * 配了就用这套四档计时，替掉下面的 mergeWindowMs；没配就走老逻辑（向后兼容）。
   */
  debounce?: { mode?: DebounceMode };
}

export const DEFAULT_POLICY: PolicyConfig = {
  whitelist: [],
  quietHours: [23, 8],
  minGapMs: 5 * 60 * 1000,
  maxPerHour: 6,
  quietAfterOwnMs: 0,
  requireOtherSide: true,
  maxReplyChars: 200,
  // 用户 2026-11-18 明确要求：群聊不再强制靠 @ 开启/维持会话，没 @ 也要自己看着回。
  // judge = 没 @ 也放行，但打 needsJudgment 让主模型决定接不接（不是静默不回）。
  groupStrategy: "judge",
  mergeWindowMs: 6000,
  maxMergeWaitMs: 18_000,
  selfNames: [],
  attention: { enabled: false, talkValue: 1, decay: 1 / 16 },
};

export interface Decision {
  reply: boolean;
  reason: string;
  /** 群聊里没 @、但按 judge 策略放行，让主模型决定说不说 */
  needsJudgment?: boolean;
  /** 这一轮是因为「注意力预算用完」才不看的：调用方要把它记回去（recoverBudget） */
  attentionSkip?: boolean;
  /** 注意力判定明细（进事件流，方便解释「她为什么没理」） */
  attention?: AttentionResult;
  /** 这一批里有直接点我名（@/引用/名字）——桥接提示词要它至少给一个回合 */
  directed?: boolean;
}

export interface DecideInput {
  now: number;
  chat: ChatState;
  /** 本轮新看到的消息 */
  fresh: SeenMessage[];
  /**
   * 没处理掉的旧消息（冷却/合并窗口里攒下的）。
   * 不传时会自动读 chat.unsent —— autochat 只要 queueUnsent 就能生效。
   */
  unsent?: SeenMessage[];
  /** v6.1：这一拍是接着她的话聊（有人在回她/私聊）——对话节奏不该被闭麦/最小间隔/注意力拦住 */
  conversationActive?: boolean;
  config?: Partial<PolicyConfig>;
}

export function inQuietHours(hour: number, range: [number, number]): boolean {
  const [start, end] = range;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  // 跨零点，例如 23..8
  return hour >= start || hour < end;
}

function dedupeById(list: SeenMessage[]): SeenMessage[] {
  const seen = new Set<string>();
  const out: SeenMessage[] = [];
  for (const m of list) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

export function decide(input: DecideInput): Decision {
  const cfg = { ...DEFAULT_POLICY, ...input.config };
  const chat = input.chat;
  const now = input.now;

  // T5：上几拍因为冷却/静默/合并窗口没处理掉的消息，和这一拍的新消息合成一批。
  // 旧插件的教训：冷却期里消息已经进 seen，短窗口预算会把它们抵掉；
  // 等冷却解除再进会话，微信又清了未读 —— 消息就永久丢了。
  const unsent = input.unsent ?? chat.unsent ?? [];
  const engaged = input.conversationActive === true;
  const pending = dedupeById([...unsent, ...input.fresh]).sort((a, b) => a.firstSeenAt - b.firstSeenAt);
  const backlog = pending.filter((m) => unsent.some((u) => u.id === m.id)).length;

  /** 拒绝时把「还有几条要补」说清楚，事件流里能看出是丢不了、只是缓一缓。 */
  const reject = (reason: string): Decision =>
    backlog > 0 ? { reply: false, reason: `${reason}（补发 ${backlog} 条：先攒着）` } : { reply: false, reason };
  /** 放行时也标出来：这次不是只回最新一条，是把攒下的一起补。 */
  const acceptReason = (reason: string): string => (backlog > 0 ? `${reason}（补发 ${backlog} 条）` : reason);

  if (pending.length === 0) return { reply: false, reason: "没有新消息" };

  if (cfg.whitelist.length > 0 && !cfg.whitelist.includes(chat.name)) {
    return { reply: false, reason: `「${chat.name}」不在白名单` };
  }

  if (cfg.quietHours) {
    const hour = new Date(now).getHours();
    if (inQuietHours(hour, cfg.quietHours)) {
      return reject(`静默时段（${cfg.quietHours[0]}–${cfg.quietHours[1]} 点）`);
    }
  }

  // @ 是强信号：既跳过合并窗口，也不打 needsJudgment（但**不能**跳过下面的防刷屏预算）。
  let mentioned = false;
  let needsJudgment = false;
  if (chat.kind === "group") {
    mentioned = pending.some((m) => m.from === "other" && mentionsMe(m.text, cfg.selfNames));
    const strategy = cfg.groupMentionOnly === true ? "mention" : cfg.groupStrategy;
    if (!mentioned) {
      // 旧配置显式写 mention 仍然生效（向后兼容）；groupMentionOnly:true 等价。
      if (strategy === "mention") return reject("群里没 @ 我（mention 策略）");
      needsJudgment = true;
    }
  }

  if (cfg.requireOtherSide) {
    const last = pending[pending.length - 1]!;
    // 被 @ 了就不看"最后一条是不是我"：群里先 @ 再补一句、或者我的消息在上一条，
    // 都不该把这一次点名吞掉（2026-12-01 真机：有人说 @阿鱼 收录一下，被这句拒了）。
    if (last.from === "me" && !mentioned) return reject("最后一条是我自己发的");
    if (!pending.some((m) => m.from === "other")) {
      return reject("这轮没有对方的新消息");
    }
  }

  if (chat.repliedTo && pending.every((m) => m.id === chat.repliedTo)) {
    return reject("这条已经回过了");
  }

  // 被点名（@/引用/叫名字）不受冷却限制：点名就是必须给个回合。
  if (!mentioned && chat.cooldownUntil > now) {
    return reject(`会话冷却到 ${new Date(chat.cooldownUntil).toISOString()}`);
  }

  const lastReply = chat.replies[chat.replies.length - 1] ?? 0;
  if (!mentioned && !engaged && now - lastReply < cfg.minGapMs) {
    return reject(`距上次回复不足 ${Math.round(cfg.minGapMs / 60000)} 分钟`);
  }

  // 刚说完先闭嘴：不是被点名时，自己上一条发出后的几分钟内不接，
  // 否则每句都接会变成一问一答的乒乓（2026-12-04 用户：「一句一句接话，频率太高」）。
  const quietAfter = cfg.quietAfterOwnMs ?? 0;
  if (quietAfter > 0 && !mentioned && !engaged) {
    const own = (chat.ownReplies ?? []).filter((r) => now - r.at >= 0 && now - r.at < quietAfter);
    if (own.length > 0) {
      return reject(`刚说完，先等他们接（静默 ${Math.round(quietAfter / 60000)} 分钟）`);
    }
  }

  const hourAgo = now - 60 * 60 * 1000;
  const recent = chat.replies.filter((t) => t >= hourAgo).length;
  // maxPerHour=0 表示不设上限（话题模式在「话题有进展」时会这样放行）
  if (cfg.maxPerHour > 0 && recent >= cfg.maxPerHour) {
    return reject(`这一小时已回 ${recent} 条，到上限`);
  }

  // 注意力（v4.1）：没被点名的群聊先过一遍预算。点名/引用/私聊不受影响。
  // 放在硬闸（冷却/限频）之后、合并窗口之前：该等还是等，只是"值不值得看"先筛掉。
  let mustWake = mentioned;
  let attention: AttentionResult | undefined;
  if (cfg.attention?.enabled && chat.kind !== "dm" && !engaged) {
    attention = scoreAttention(
      {
        kind: chat.kind === "group" ? "group" : "unknown",
        messages: pending.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
        selfNames: cfg.selfNames,
        now,
        ...(chat.talkBudget !== undefined ? { budget: chat.talkBudget } : {}),
        ...(chat.talkRest !== undefined ? { rest: chat.talkRest } : {}),
      },
      cfg.attention,
    );
    if (attention.action === "skip") {
      return { reply: false, reason: attention.reason, attentionSkip: true, attention };
    }
    if (attention.action === "must") mustWake = true;
  }

  // T4 防抖：真人会把一句话拆几条发，刚看到的最新一条还很「新」时先等等，
  // 让下一拍把这一波看全再一起回。
  //
  // 两种模式：
  //   - 配了 cfg.debounce.mode（v4.1）：按"安静/活跃 + 同人续发/换人 + 整批上限"计时；
  //   - 没配：走老的单窗口 mergeWindowMs（旧插件 mergeWindowSec 默认 6 秒），保持兼容。
  //
  // 豁免三种，避免永远等下去 / 把该回的不回：
  //   - 有 @：强信号，立刻放行；群里被点名还等 6 秒没道理。
  //   - 私聊第一条：对方主动开聊，先接住（真实私聊里很少会拆句拆到需要等的程度）。
  //   - 已经等够上限：从最早一条待处理消息算，到点必须放行。
  const dmFirst = chat.kind !== "group" && (chat.replies.length ?? 0) === 0;
  const debounceMode = cfg.debounce?.mode;
  if (!mustWake && !engaged && !dmFirst && debounceMode && debounceMode !== "off") {
    const wait = debounceWait(
      pending.map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        firstSeenAt: m.firstSeenAt,
      })),
      now,
      debounceMode,
    );
    if (wait) return reject(`${wait.reason}，再等等`);
  } else if (!mustWake && !engaged && cfg.mergeWindowMs > 0) {
    const latestOther = [...pending].reverse().find((m) => m.from === "other");
    const earliestOther = pending.find((m) => m.from === "other");
    const maxWait = Math.max(cfg.mergeWindowMs, cfg.maxMergeWaitMs || cfg.mergeWindowMs * 3);
    const waitedEnough = earliestOther ? now - earliestOther.firstSeenAt >= maxWait : false;
    if (latestOther && !dmFirst && !waitedEnough && now - latestOther.firstSeenAt < cfg.mergeWindowMs) {
      return reject("合并窗口内，再等等");
    }
  }

  const reason = needsJudgment ? "群里没 @，交给主模型判断" : "可以回";
  return {
    reply: true,
    reason: acceptReason(reason),
    ...(needsJudgment ? { needsJudgment } : {}),
    ...(attention ? { attention } : {}),
    ...(mentioned ? { directed: true } : {}),
  };
}

/** 会话名归一：去空白与常见标点（OCR 会带进来「[]（）:，」这些）。 */
function normChatName(text: string): string {
  return String(text ?? "")
    .replace(/\s+/g, "")
    .replace(/[\[\]（）()【】·,，.。:：!！?？]/g, "");
}

/**
 * 两个会话名是不是同一个。
 *
 * 不能要求一字不差：列表里带「有人@我」时，OCR 实测会把群名读成「以摸鱼闲聊群」，
 * 严格比较就永远不在白名单里，群里 @ 了也不回（2026-11-18 真机撞到）。
 */
export function sameChatName(a: string, b: string): boolean {
  const x = normChatName(a);
  const y = normChatName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // 只允许"包含"这种容错，且短的那个至少 3 个字，免得一个「以」把什么都匹配上
  if (x.length >= 3 && y.includes(x)) return true;
  if (y.length >= 3 && x.includes(y)) return true;
  return false;
}

/** 从会话列表里挑一个该处理的（白名单优先、未读优先）。返回白名单里的规范名字。 */
export function pickChat(rows: Array<{ name: string; unread: number }>, whitelist: string[]): string | null {
  if (whitelist.length === 0) {
    const unread = rows.filter((r) => r.unread > 0);
    return (unread[0] ?? rows[0])?.name ?? null;
  }
  const matched = rows
    .map((row) => ({ row, canon: whitelist.find((w) => sameChatName(row.name, w)) ?? null }))
    .filter((x): x is { row: { name: string; unread: number }; canon: string } => x.canon !== null);
  const unread = matched.filter((x) => x.row.unread > 0);
  return (unread[0] ?? matched[0])?.canon ?? null;
}