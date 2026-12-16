/**
 * 待回复队列：引擎发现「该回了」，但不自己编话——把上下文挂起，等主模型（DSH 会话）或人来给文本。
 *
 * 为什么要有它：本地 4B 只能把链路跑通，说话质量远不如主模型；
 * 而主模型只能从 DSH 会话里叫醒（旧插件用 schedule.create）。所以引擎把「决定要回」与「说什么」
 * 拆开：决定在引擎（可解释、可回放），文本由主模型给（有记忆、有人格）。
 */

import { randomUUID } from "node:crypto";

import type { BrainContext } from "../brain/brain.ts";

export interface PendingItem {
  id: string;
  chat: string;
  kind: "group" | "dm" | "unknown";
  /** 群聊里每条消息带上发送者昵称，主模型才知道是群里哪个人说的 */
  messages: Array<{ from: string; text: string; sender?: string; self?: boolean; at?: number; localId?: number }>;
  createdAt: number;
  /** 过期时间：太久没回就别回了，避免翻旧账 */
  expiresAt: number;
  /** 插件成功叫醒过一次的时间；过期时用来区分「模型沉默」和「桥接没叫醒」 */
  wokeAt?: number;
  wakes?: number;
  /** 已回复 / 已跳过 */
  /** 群聊没 @，等主模型判断要不要接 */
  needsJudgment?: boolean;
  /**
   * v4.1：PC 路径渲染好的「这一段的局面」（时间轴/断点/引用/我上一句）。
   * 可选字段 —— V3（OCR）没有它，插件侧就按旧的 12 条渲染，行为逐字不变。
   */
  context?: string;
  /** v4.1 记忆摘录（事实 + 话题线），和 context 一样是可选字段 */
  memory?: string;
  /** 主动搭话：不是回复谁，是引擎觉得"该说句话了" */
  proactive?: boolean;
  /** 4.2 会话状态（给 Planner 看的） */
  topic?: string;
  wantToSay?: string;
  /** 群里最近常这么说（自动取样） */
  slang?: string[];
  /** 这批里有直接点我名 */
  directed?: boolean;
  /** v5：群里的接话实录（学口气） */
  styleLearn?: string;
  topicKeywords?: string[];
  needSearch?: boolean;
  /** PC 快路径：会话 hash（缩略图目录名） */
  pcHash?: string;
  /**
   * v6 Phase 1：这是「定时简报」而不是逐条消息的待办。
   * 桥接看到它就把提示词改成「先选择：不说话（默认，无需工具）/ 接一句」。
   */
  briefing?: boolean;
  briefingMode?: "topic" | "interval";
  /** 简报模式：账号本人上一条发出的原话 */
  lastOwn?: string;
  /** 简报模式：两次简报的最短间隔（分钟） */
  briefingGapMin?: number;
  /** 简报模式：这份简报攒了多少条新消息 */
  newMessageCount?: number;
  /** v6 Phase 2：这个群的近况（引擎整理的群体记忆，已渲染成文本） */
  groupMemory?: string;
  /** v6.1：接着她说（active）/ 群聊围观（idle） */
  conversation?: "active" | "idle";
  /** v6.1：并行话题卡（先选一个话题再回） */
  topics?: string;
  status: "open" | "replied" | "skipped" | "expired";
  reply?: string;
}

export interface PendingOptions {
  /** 挂起多久算过期（默认 5 分钟） */
  ttlMs?: number;
  /** 最多挂几个（防止刷屏） */
  capacity?: number;
  /** 待办过期（主模型没回也没 skip）时回调；用来记一条 model_skip 沉默 */
  onExpire?: (item: PendingItem) => void;
}

export class PendingQueue {
  readonly #ttlMs: number;
  readonly #capacity: number;
  readonly #onExpire?: (item: PendingItem) => void;
  #items = new Map<string, PendingItem>();

  constructor(opts: PendingOptions = {}) {
    this.#ttlMs = opts.ttlMs ?? 5 * 60 * 1000;
    this.#capacity = opts.capacity ?? 20;
    this.#onExpire = opts.onExpire;
  }

  add(ctx: BrainContext): PendingItem {
    this.sweep();
    const now = Date.now();
    const item: PendingItem = {
      id: randomUUID(),
      chat: ctx.chat,
      kind: ctx.kind ?? "unknown",
      messages: ctx.messages.map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        ...(m.self !== undefined ? { self: m.self } : {}),
        ...(typeof (m as { at?: number }).at === "number" ? { at: (m as { at?: number }).at } : {}),
        ...(typeof (m as { localId?: number }).localId === "number" ? { localId: (m as { localId?: number }).localId } : {}),
      })),
      needsJudgment: ctx.needsJudgment,
      ...(ctx.context ? { context: ctx.context } : {}),
      ...(ctx.memory ? { memory: ctx.memory } : {}),
      ...(ctx.proactive ? { proactive: true } : {}),
      ...(ctx.topic ? { topic: ctx.topic } : {}),
      ...(ctx.wantToSay ? { wantToSay: ctx.wantToSay } : {}),
      ...(ctx.slang?.length ? { slang: ctx.slang.slice(0, 8) } : {}),
      ...(ctx.directed ? { directed: true } : {}),
      ...(ctx.styleLearn ? { styleLearn: ctx.styleLearn } : {}),
      ...(ctx.topicKeywords?.length ? { topicKeywords: ctx.topicKeywords.slice(0, 8) } : {}),
      ...(ctx.needSearch ? { needSearch: true } : {}),
      ...(ctx.pcHash ? { pcHash: ctx.pcHash } : {}),
      ...(ctx.briefing ? { briefing: true } : {}),
      ...(ctx.briefingMode ? { briefingMode: ctx.briefingMode } : {}),
      ...(ctx.lastOwn ? { lastOwn: ctx.lastOwn.slice(0, 200) } : {}),
      ...(typeof ctx.briefingGapMin === "number" ? { briefingGapMin: ctx.briefingGapMin } : {}),
      ...(typeof ctx.newMessageCount === "number" ? { newMessageCount: ctx.newMessageCount } : {}),
      ...(ctx.groupMemory ? { groupMemory: ctx.groupMemory.slice(0, 900) } : {}),
      ...(ctx.conversation ? { conversation: ctx.conversation } : {}),
      ...(ctx.topics ? { topics: ctx.topics.slice(0, 1200) } : {}),
      createdAt: now,
      expiresAt: now + this.#ttlMs,
      status: "open",
    };
    this.#items.set(item.id, item);
    // 超容量：丢掉最老的
    if (this.#items.size > this.#capacity) {
      const oldest = [...this.#items.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (oldest) this.#items.delete(oldest.id);
    }
    return item;
  }

  list(): PendingItem[] {
    this.sweep();
    return [...this.#items.values()].filter((i) => i.status === "open").sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): PendingItem | undefined {
    this.sweep();
    return this.#items.get(id);
  }

  /**
   * 先占住这条待办再发送：发送要 10–20s，这段窗口里如果又来一条同 id 的回复
   * （插件重载会让 bridge 的去重表清空、真机上就撞到过），两边都会过「状态是不是 open」
   * 的检查、各发一遍。占住之后第二个人直接拿不到。
   */
  claim(id: string): PendingItem | null {
    const item = this.#items.get(id);
    if (!item || item.status !== "open") return null;
    item.status = "replied";
    return item;
  }

  /** 插件成功 schedule.create 后调用：记一次「确实叫醒过」。 */
  markWoken(id: string, now = Date.now()): boolean {
    const item = this.#items.get(id);
    if (!item || item.status !== "open") return false;
    item.wokeAt = now;
    item.wakes = (item.wakes ?? 0) + 1;
    return true;
  }

  /** 发送失败时把占位还回去，别让这条待办凭空消失。 */
  release(id: string): void {
    const item = this.#items.get(id);
    if (item && item.status === "replied" && !item.reply) item.status = "open";
  }

  /** 便捷：占位 + 记内容（不同步发送；测试和不需要等发送的路径用）。 */
  reply(id: string, text: string): PendingItem | null {
    const item = this.claim(id);
    if (!item) return null;
    item.reply = text;
    return item;
  }

  /** 发送成功后把回的内容记上（claim 已经改过状态）。 */
  finish(id: string, text: string): PendingItem | null {
    const item = this.#items.get(id);
    if (!item) return null;
    item.reply = text;
    return item;
  }

  /** 这个会话有没有正在发送/等结果的待办（已认领、还没写回）。 */
  busy(chat: string): boolean {
    for (const item of this.#items.values()) {
      if (item.chat === chat && item.status === "replied" && !item.reply) return true;
    }
    return false;
  }

  skip(id: string): PendingItem | null {
    const item = this.#items.get(id);
    if (!item || item.status !== "open") return null;
    item.status = "skipped";
    return item;
  }

  /** 过期的标掉；太久远的直接删，避免无限增长。 */
  sweep(now = Date.now()): void {
    for (const [id, item] of this.#items) {
      if (item.status === "open" && now > item.expiresAt) {
        item.status = "expired";
        try {
          this.#onExpire?.(item);
        } catch {
          /* 回调失败不影响队列 */
        }
      }
      if (now - item.createdAt > 30 * 60 * 1000) this.#items.delete(id);
    }
  }

  get size(): number {
    return this.list().length;
  }
}