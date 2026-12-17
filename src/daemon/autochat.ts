/**
 * 自动聊天循环：一次 tick = 看一眼列表 → 进会话 → 读尾部 → 判要不要回 → 回 → 回列表。
 *
 * 每个 tick 只处理**一个**会话：单窗口是物理约束（同一时刻只有一个聊天页），
 * 多会话只在时间上轮流。所有判断都落事件，失败也落，方便事后复盘。
 */

import type { DevicePorts, Frame } from "../device/types.ts";
import type { EventLog } from "../eventlog.ts";
import type { Bitmap, Rect } from "../image/image.ts";
import { decode } from "../image/image.ts";
import type { Ocr } from "../perception/ocr.ts";
import { decodeFrame, detectPage, rectOf, type PageGraph } from "../perception/page.ts";
import { waitStable, waitScrollSettle } from "../perception/stable.ts";
import { bubbleSide, messagesFromOcr, mergeBubbles } from "../monitor/read.ts";
import { avatarForMessage, avatarSignature, displayName, findAvatarBlocks } from "../perception/people.ts";
import { systemDialogPackage } from "../perception/page.ts";
import { findCardTitle } from "../perception/cards.ts";
import { findImageBubbles } from "../perception/bubbles.ts";
import { cleanName, isNameLine, scanList } from "../monitor/scan.ts";
import { detectChatKind, mentionsMe, titleFromOcr, titleMatches } from "../monitor/chat.ts";
import { decide, pickChat, sameChatName, type PolicyConfig } from "../policy/policy.ts";
import type { Brain, BrainContext } from "../brain/brain.ts";
import { enterChat, findMentionTag, scrollToBottom } from "./navigate.ts";
import type { ImePort } from "../device/types.ts";

import type { SeenMessage, World } from "../world/state.ts";
import type { Actuator } from "../act/actuator.ts";
import type { PcChatSummary, PcConfig, PcHealth, PcSource } from "../pc/types.ts";
import { buildContextPack, renderContextPack } from "../context/pack.ts";
import { createHash } from "node:crypto";
import { dropSensitive, looksSensitive } from "../text/sensitive.ts";
import { extractSlang } from "../context/slang.ts";
import { DEBOUNCE_PRESETS } from "../policy/debounce.ts";
import {
  buildPairs,
  buildProfile,
  retrieveExamples,
  renderStyleLearn,
  type StylePair,
  type StyleProfile,
} from "../context/style-learn.ts";
import { looksFactual, summarizeTopic } from "../context/topic.ts";
import { renderTopicCards, updateTopics, type TopicCard } from "../context/topics.ts";
import { scoreReplyOutcome } from "../context/outcomes.ts";
import { scoreSilenceOutcome } from "../context/silence-outcomes.ts";
import type { DbTopic } from "../db/store.ts";
import { MemoryStore, recallMemory } from "../memory/store.ts";
import { GroupMemoryStore, renderGroupMemory, shouldRefreshGroupMemory, summarizeGroup } from "../memory/group.ts";
import { RuleExtractor } from "../memory/extract.ts";
import { dreamAll } from "../memory/dream.ts";
import { extractSemantic } from "../memory/llm.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export interface AutoChatConfig {
  policy: Partial<PolicyConfig>;
  /** 点击列表行的 x 像素 */
  rowTapX: number;
  /** 同一会话两次处理之间的最小间隔 */
  perChatCooldownMs: number;
  /** 一轮里最多退几次回到列表 */
  maxBackSteps: number;
  /** 定向跑一个会话（不看未读；只允许配合 no-send/dry-run 使用） */
  forceChat?: string;
  /** 只走流程不真发：允许点击/翻页/读屏，但绝不打字和按发送 */
  noSend?: boolean;
  /** 前台不是微信时是否把它拉到前台（默认不拉，避免打断人） */
  allowLaunch?: boolean;
  /** 看到对方发的贴纸就自动收藏（按好玩程度筛选） */
  collectStickers?: boolean;
  /** 每小时最多自动收藏几张 */
  collectPerHour?: number;
  /** 交接模式：policy 决定要回后，把上下文交给主模型，引擎不自己编话也不发 */
  handoff?: (ctx: BrainContext) => Promise<string>;
  /**
   * 欠账（unsent）超过这么久就不再追（默认 30 分钟）。
   * 隔了几个小时的「补发」不是回复，是诈尸：旧的那个群早聊完了，回去补 15 条只会刷屏。
   */
  unsentMaxAgeMin?: number;
  /** 最新一句超过这么多分钟就不回（被 @ 除外） */
  staleAfterMin?: number;
  /**
   * v4.0 主感知：PC 本地库。没配 / mode=ocr 时整轮走 v3 的截图 + OCR 老路径。
   * 默认 mode=auto：能读 PC 就用 PC，PC 不可用就退回 OCR。
   */
  pc?: PcConfig;
  /**
   * v4.1 情景包：把 PC 读到的这一段整理成「局面」文本交给主模型。
   *  - pack=false 关掉，回到旧的「最近 12 条」渲染；
   *  - maxMessages 是这一段最多带多少条（默认 30）；
   *  - breakMs 是「空多久算换了一段」（默认 45 分钟）。
   * 只影响 V4：V3 没有时间戳，永远不会挂 context。
   */
  context?: { pack?: boolean; maxMessages?: number; breakMs?: number };
  /**
   * v4.1 记忆：事实 + 话题线（本机 JSON，不上网）。
   * 默认关闭；打开后每拍注入一撮（硬顶条数/字符），发送成功后按规则抽一次。
   */
  /**
   * 主动搭话（v4.1）：引擎发现「有旧话题该接上」且群里静了一阵，就挂一条 proactive 待办，
   * 让主模型自己决定说不说。严格限频，默认关。
   */
  proactive?: {
    enabled?: boolean;
    /** 群里安静多久才考虑主动（默认 30 分钟） */
    minIdleMs?: number;
    /** 两次主动之间至少隔多久（默认 90 分钟） */
    minGapMs?: number;
    /** 一天最多主动几次（默认 4） */
    maxPerDay?: number;
    /** 允许主动的时段（默认 9-23 点） */
    hours?: [number, number];
    /** 只在这些会话里主动（测试/灰度用；空 = 白名单都行） */
    chats?: string[];
  };
  /**
   * v6 Phase 1「持续在场 / 低频简报」：
   * 有新消息、且距上次简报 ≥ minGapMs 才叫醒主模型；一次简报 = 一次唤醒，
   * 不再每条消息一个待办。被点名（@/叫名字）时默认不排队，立刻简报。
   *
   * 这是 v6 里真正改「说多少」的开关；关掉退回 v5 行为（每批一个待办）。
   */
  briefing?: {
    enabled?: boolean;
    /** v6.1：topic = 按话题进展叫醒（默认）；interval = 旧的固定间隔/条数 */
    mode?: "topic" | "interval";
    /** 话题模式下，消息刚进来先等它落定（默认 20 秒） */
    settleMs?: number;
    /** 她主动开的话题多久没人接就提醒补一句（默认 10 分钟） */
    followUpMs?: number;
    /** 群聊两次简报的最短间隔（默认 10 分钟） */
    minGapMs?: number;
    /**
     * 私聊两次简报的最短间隔（默认 3 分钟）。
     * 私聊是直接对话，不该按群聊的节奏把她变慢；只防一问一答的乒乓。
     */
    dmMinGapMs?: number;
    /** 群里至少攒够几条别人的新消息才值得叫醒主模型（默认 3；私聊 1） */
    minNewMessages?: number;
    dmMinNewMessages?: number;
    /** 每个会话每小时最多简报几次（默认 4；私聊 8）。被点名也受这个上限约束 */
    maxPerHour?: number;
    dmMaxPerHour?: number;
    /** 被点名时跳过「间隔/条数」限制（默认 true；每小时上限仍然生效） */
    directedBypass?: boolean;
    /**
     * v6.1 对话态：如果这是「接着她的话聊」（有人 @/引用/回她，或私聊），
     * 用下面这套更短的节奏，允许正常一来一回；群聊围观仍按上面的低频规则。
     */
    activeWindowMs?: number;
    activeGapMs?: number;
    activeMinNewMessages?: number;
    activeMaxPerHour?: number;
  };
  /**
   * v6 Phase 2：群体记忆（每 15 分钟 / 话题切换整理一次）。
   * 生成「当前话题 / 参与人 / 答应过的事 / 没答的问题 / 群里的梗 / 人物卡」，
   * 注入简报当背景。默认关；只影响提示词，不改发言频率。
   */
  groupMemory?: {
    enabled?: boolean;
    /** 每隔多久整理一次（默认 15 分钟） */
    refreshMs?: number;
    /** 话题指纹变了就提前整理（默认 true） */
    onTopicSwitch?: boolean;
    /** 存哪里（默认 data/memory/groups） */
    dir?: string;
    /** 只给这些会话整理/注入（空 = 白名单里都做）；灰度时先填测试群甲 */
    chats?: string[];
    /** 最近多少条消息拿去整理（默认 80） */
    maxMessages?: number;
    /**
     * OpenAI 兼容接口。不填时沿用 memory.llm 的配置，再缺省百炼 qwen。
     * 想用本机 qwen 就填 http://127.0.0.1:11434/v1 + qwen2.5:7b。
     */
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    apiKeyFile?: string;
    timeoutMs?: number;
  };
  /**
   * v6.1：多话题跟踪。用 DB 里的消息把群聊归到 2–4 条并行话题线，提示词先给话题卡，
   * 模型选一个话题再回，而不是对最后一句做反应。需要 db.enabled。
   */
  topics?: {
    enabled?: boolean;
    /** 多久没消息算话题结束（默认 45 分钟） */
    idleCloseMs?: number;
    /** 同时保留几个活跃话题（默认 5） */
    maxActive?: number;
    /** 用本机/云端模型给话题起名（默认开；需要 DB） */
    labelEnabled?: boolean;
    labelRefreshMs?: number;
    /** 命名空结果/失败后多久重试（默认 2 分钟） */
    labelRetryMs?: number;
    /** 同一个话题两次叫醒之间至少隔多久（默认 3 分钟；被点名/到点补话不受限） */
    topicCooldownMs?: number;
  };
  /** v6 Phase 0.5：回复后的自动打分（outcomes/feedback），只采集不改行为 */
  scoring?: {
    enabled?: boolean;
    /** 发完等多久再算（默认 10 分钟） */
    waitMs?: number;
    /** 观察窗口（默认 10 分钟） */
    windowMs?: number;
    maxPerTick?: number;
  };
  /**
   * v5 风格模仿：从群里真实聊天素材里抽「上下文→群友怎么回」，按当前对话检索几条塞进提示词。
   * 只读、纯本地；缓存 10 分钟。
   */
  styleLearn?: { enabled?: boolean; refreshMs?: number; examples?: number };
  memory?: {
    enabled?: boolean;
    dir?: string;
    maxFacts?: number;
    maxChars?: number;
    dreamHour?: number;
    /** 语义抽取（v4.1）：任意 OpenAI 兼容接口；不配就只用规则抽取 */
    llm?: {
      enabled?: boolean;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
      apiKeyFile?: string;
      timeoutMs?: number;
    };
  };
}

export const DEFAULT_AUTOCHAT: AutoChatConfig = {
  policy: {},
  rowTapX: 300,
  perChatCooldownMs: 5 * 60 * 1000,
  maxBackSteps: 3,
  unsentMaxAgeMin: 30,
  staleAfterMin: 5,
  pc: { mode: "auto" },
  context: { pack: true, maxMessages: 30, breakMs: 45 * 60 * 1000 },
  memory: { enabled: false },
  // Phase 2 默认关：先让 Phase 1 稳定，再按群灰度打开
  groupMemory: { enabled: false, refreshMs: 15 * 60_000, onTopicSwitch: true, maxMessages: 80 },
  topics: { enabled: true, idleCloseMs: 45 * 60_000, maxActive: 5, labelEnabled: true, labelRefreshMs: 5 * 60_000, labelRetryMs: 2 * 60_000, topicCooldownMs: 3 * 60_000 },
  scoring: { enabled: true, waitMs: 10 * 60_000, windowMs: 10 * 60_000, maxPerTick: 10 },
  styleLearn: { enabled: true, refreshMs: 10 * 60_000, examples: 4 },
  proactive: { enabled: false, minIdleMs: 30 * 60_000, minGapMs: 90 * 60_000, maxPerDay: 4, hours: [9, 23] },
  // v6 Phase 1：默认开低频简报（群聊 10 分钟一次起、至少攒 3 条；私聊 3 分钟）。要回 v5 就配 false。
  briefing: {
    enabled: true,
    mode: "topic",
    settleMs: 20_000,
    followUpMs: 10 * 60_000,
    minGapMs: 10 * 60_000,
    dmMinGapMs: 3 * 60_000,
    minNewMessages: 3,
    dmMinNewMessages: 1,
    maxPerHour: 4,
    dmMaxPerHour: 8,
    directedBypass: true,
    activeWindowMs: 10 * 60_000,
    activeGapMs: 45_000,
    activeMinNewMessages: 1,
    activeMaxPerHour: 10,
  },
};

/** PC 连续读失败后的冷却：这段时间内 auto 模式不再试 PC，直接走 OCR，免得每轮都卡在同一处失败上。 */
const PC_FAIL_COOLDOWN_MS = 30_000;
/** PC 连续失败几次算「这条路现在不可用」（可在 pc.fallbackAfter 覆盖）。 */
const DEFAULT_PC_FALLBACK_AFTER = 3;
/**
 * 一个会话「有未读、但消息表读不出东西」之后，这段时间内先别选它。
 *
 * 真机（2026-11-28）：`brandsessionholder` 这种服务号聚合会话在 SessionTable 里
 * unread=2 但 message 库里没有它的 Msg_ 表 —— 读一次空一次、未读又永远清不掉，
 * 每拍都挑它，真正的群消息就永远轮不到。冷却是为了不让它霸占队首。
 */
const PC_EMPTY_CHAT_COOLDOWN_MS = 60_000;

export interface TickResult {
  acted: boolean;
  chat?: string;
  replied?: boolean;
  reply?: string;
  reason: string;
  ms: number;
  /** 这一轮实际用的感知源：PC 本地库 / 截图 OCR（/health 与调试用） */
  source?: "pc" | "ocr";
}

export interface AutoChatDeps {
  device: DevicePorts;
  actuator: Actuator;
  ocr: Ocr;
  graph: PageGraph;
  world: World;
  brain: Brain;
  /** v4.0 主感知端口（src/pc/types.ts）。没给就永远走 v3 的 OCR 路径。 */
  pc?: PcSource;
  /** 真正把一句话发出去（daemon 里接到 send_text 技能） */
  sendReply: (text: string, chat: string) => Promise<{ ok: boolean; reason?: string }>;
  /** 收藏对方发的贴纸（daemon 里接到 collect_sticker 技能） */
  collectSticker?: (chat?: string) => Promise<{ ok: boolean; reason?: string }>;
  eventLog?: EventLog;
  config?: Partial<AutoChatConfig>;
  /** 搜索兜底要打字（navigate.enterChat 用） */
  ime?: Pick<ImePort, "type">;
  /** 打字前后切/还输入法（daemon 里的 withAutomationIme） */
  withIme?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * 认人名册：头像认身份、OCR 昵称投票起名。
   * 没有就退回「只靠 OCR 昵称」（老行为），不会报错。
   */
  people?: import("../perception/people.ts").PeopleBook;
  /** 这个会话是不是已经有一条没处理的待办（防同一批消息每拍都挂新待办） */
  pendingOpen?: (chat: string) => boolean;
}

/**
 * 图片气泡的标签：近似正方形当表情包，其余当图片。
 *
 * 为什么（2026-11-23）：两个都标 [表情] 的话，主模型分不出「他发了张照片」和
 * 「他发了个贴纸」，于是一律不去看图。宽高差 8% 以内的才认表情包。
 */
export function imageBubbleLabel(rect: { w: number; h: number }): string {
  const w = Math.abs(rect.w);
  const h = Math.abs(rect.h);
  if (!w || !h) return "[表情]";
  const square = Math.abs(w - h) <= Math.max(w, h) * 0.08;
  return square ? "[表情]" : "[图片]";
}

export class AutoChat {
  readonly #d: AutoChatDeps;
  readonly #cfg: AutoChatConfig;
  #busy = false;
  #collectTimes: number[] = [];
  /** 一次性定向到某个会话（调试/补跑用） */
  forceChatOnce?: string;

  /** PC 连续失败计数（readChat/listChats 抛错）；成功一轮就清零 */
  #pcFails = 0;
  /** 冷却到这个时间之前不再试 PC（auto 模式直接走 OCR） */
  #pcCooldownUntil = 0;
  /** 最近一次 PC health 结果，/health 展示用 */
  #pcHealth: PcHealth | null = null;
  /** 最近一轮实际用的感知源；还没跑过时按 ocr 算 */
  #lastSource: "pc" | "ocr" = "ocr";
  #memory: MemoryStore | null = null;
  #groupMem: GroupMemoryStore | null = null;
  /** 正在整理群体记忆的会话（同一会话单飞，别并发打模型） */
  #groupBusy = new Set<string>();
  /** 正在让模型给话题起名的会话 */
  #topicBusy = new Set<string>();
  #extractor = new RuleExtractor();
  #extracting = new Set<string>();
  #semantic = new Set<string>();
  #lastDreamDay = "";
  #styleCache = new Map<string, { at: number; pairs: StylePair[]; profile: StyleProfile | null }>();
  /** 同一批内容反复被判「再等等」时，用它兜底放行（防抖不能无限等） */
  #batchSig = new Map<string, { sig: string; at: number }>();
  /** 会话 id → 在这之前别再选它（有未读但读不出消息，见 PC_EMPTY_CHAT_COOLDOWN_MS） */
  #pcEmptyUntil = new Map<string, number>();

  constructor(deps: AutoChatDeps) {
    this.#d = deps;
    this.#cfg = {
      ...DEFAULT_AUTOCHAT,
      ...deps.config,
      briefing: { ...DEFAULT_AUTOCHAT.briefing, ...(deps.config?.briefing ?? {}) },
      topics: { ...DEFAULT_AUTOCHAT.topics, ...(deps.config?.topics ?? {}) },
      policy: { ...DEFAULT_AUTOCHAT.policy, ...(deps.config?.policy ?? {}) },
    };
    if (this.#cfg.memory?.enabled) {
      this.#memory = new MemoryStore(
        this.#cfg.memory.dir ?? resolve(import.meta.dirname, "../../data/memory/chats"),
      );
    }
    // Phase 0.4：历史 engine_gate 沉默不是模型选择，统一改 unknown（幂等）
    if (this.#d.world.dbEnabled) {
      const fixed = this.#d.world.reclassifyGateSilences();
      if (fixed > 0) this.#d.eventLog?.append("note", { stage: "silence-reclassify", changed: fixed }, { src: "context" });
    }
    // v6 Phase 0.2：把已有 JSON 记忆补写进 DB memories（幂等），新抽取继续实时镜像
    if (this.#memory && this.#d.world.dbEnabled) {
      for (const chat of this.#memory.listChats()) {
        const mem = this.#memory.load(chat);
        this.#mirrorMemories(chat, mem.facts, mem.threads);
      }
    }
    if (this.#cfg.groupMemory?.enabled) {
      this.#groupMem = new GroupMemoryStore(
        this.#cfg.groupMemory.dir ?? resolve(import.meta.dirname, "../../data/memory/groups"),
      );
    }
  }

  /** 最近一轮用的感知源（/health 的 source.active） */
  get lastSource(): "pc" | "ocr" {
    return this.#lastSource;
  }

  /** 最近一次 PC health 快照（/health 的 source.pc）；还没探测过时为 null */
  get pcHealth(): PcHealth | null {
    return this.#pcHealth;
  }

  /** PC 失败冷却到什么时候（0 = 没在冷却）；/health 的 source.pc.cooldownUntil */
  get pcCooldownUntil(): number {
    return this.#pcCooldownUntil;
  }

  /** PC 连续失败次数（成功一轮清零）；/health 的 source.pc.fails */
  get pcFails(): number {
    return this.#pcFails;
  }

  /**
   * v6 Phase 0.4：待办过期（主模型既没回也没 skip）——补一条 model_skip 沉默。
   * 这样沉默评分才有样本，也能看出模型是不是经常「看完就结束」。
   */
  notePendingExpired(item: { chat: string; messages?: Array<{ localId?: number; at?: number; text?: string }>; createdAt?: number; expiresAt?: number; wokeAt?: number }): void {
    const now = Date.now();
    const ids = (item.messages ?? [])
      .map((m, i) => `${item.chat}:${m.localId ?? m.at ?? i}:${String(m.text ?? "").slice(0, 12)}`)
      .filter(Boolean)
      .slice(-20);
    const woke = Number(item.wokeAt ?? 0) > 0;
    const id = this.#d.world.addSilence({
      chat: item.chat,
      stage: woke ? "model_skip" : "engine_gate",
      ruleReason: woke ? "待办过期：主模型没回也没跳过" : "待办过期：桥接没有唤醒（DSH/插件可能离线）",
      thought: woke ? "看完未处理" : "未被叫醒",
      triggerMsgIds: ids,
      windowStart: item.createdAt ?? now,
      windowEnd: item.expiresAt ?? now,
      createdAt: now,
    });
    this.#d.eventLog?.append(
      "note",
      { stage: "silence-pending-expired", chat: item.chat, silenceId: id ?? null, woke },
      { src: "handoff" },
    );
  }

  async tick(): Promise<TickResult> {
    if (this.#busy) return { acted: false, reason: "上一轮还没跑完", ms: 0, source: this.#lastSource };
    this.#busy = true;
    this.#maybeDream(Date.now());
    try {
      const res = await this.#routeTick();
      if (!res.acted) {
        const pro = await this.#maybeProactive(Date.now());
        if (pro) return pro;
      }
      return res;
    } finally {
      this.#busy = false;
      try {
        this.#maybeScoreReplies(Date.now());
        this.#maybeScoreSilences(Date.now());
      } catch {
        /* 评分失败不影响聊天 */
      }
    }
  }

  /**
   * v4.0 的路由：先按 pc.mode 决定这一轮用哪个感知源。
   *
   * - ocr / 没配 pc 依赖：v3 原路径，行为不变；
   * - auto：先 health()，ok 就走 PC；health 失败、readChat/listChats 抛错都退回 OCR
   *   （连续失败到 fallbackAfter 之后加 30s 冷却，避免每轮卡在同一次失败上）；
   * - pc：只走 PC，失败就如实返回 acted:false，不偷偷回退（调试用）。
   *
   * 手机只在「发」的时候用：PC 分支不截图、不进会话，sendReply 自己带设备互斥。
   */
  async #routeTick(): Promise<TickResult> {
    const mode = this.#cfg.pc?.mode ?? "auto";
    const pc = this.#d.pc;
    if (mode === "ocr" || !pc) return this.#asSource(await this.#tickOcr(), "ocr");

    const now = Date.now();
    if (now < this.#pcCooldownUntil) {
      const left = Math.ceil((this.#pcCooldownUntil - now) / 1000);
      if (mode === "pc") {
        return this.#asSource({ acted: false, reason: `PC 数据源冷却中（还剩 ${left}s）`, ms: 0 }, "pc");
      }
      const r = await this.#tickOcr();
      return this.#asSource({ ...r, reason: `PC 冷却中（还剩 ${left}s），本轮退回 OCR：${r.reason}` }, "ocr");
    }

    let health: PcHealth;
    try {
      health = await pc.health();
    } catch (err) {
      health = { ok: false, reason: `health 抛错：${(err as Error).message}` };
    }
    this.#pcHealth = health;

    if (!health.ok) {
      const reason = health.reason ?? "未知原因";
      // pc 模式：如实报错，不偷偷回退（调试时最怕「以为在用 PC，其实一直在 OCR」）
      if (mode === "pc") {
        return this.#asSource({ acted: false, reason: `PC 数据源不可用：${reason}`, ms: 0 }, "pc");
      }
      this.#d.eventLog?.append("note", { stage: "pc-unavailable", reason }, { src: "pc" });
      const r = await this.#tickOcr();
      return this.#asSource({ ...r, reason: `PC 不可用（${reason}），本轮退回 OCR：${r.reason}` }, "ocr");
    }

    try {
      const r = await this.#tickPc(health);
      this.#pcFails = 0;
      return this.#asSource(r, "pc");
    } catch (err) {
      const reason = (err as Error).message;
      this.#pcFails++;
      const limit = Math.max(1, this.#cfg.pc?.fallbackAfter ?? DEFAULT_PC_FALLBACK_AFTER);
      this.#d.eventLog?.append(
        "note",
        { stage: "pc-error", reason, fails: this.#pcFails, limit },
        { src: "pc" },
      );
      // pc 模式不静默换源：这一轮就是失败，由调用方决定怎么处理
      if (mode === "pc") {
        return this.#asSource({ acted: false, reason: `PC 数据源出错：${reason}`, ms: 0 }, "pc");
      }
      // auto 模式：这一轮先退回 OCR 把该回的回掉；连续失败到上限再冷却 30s
      if (this.#pcFails >= limit) {
        this.#pcCooldownUntil = Date.now() + PC_FAIL_COOLDOWN_MS;
        this.#d.eventLog?.append(
          "note",
          { stage: "pc-fallback", reason, fails: this.#pcFails, cooldownMs: PC_FAIL_COOLDOWN_MS },
          { src: "pc" },
        );
      }
      const r = await this.#tickOcr();
      return this.#asSource({ ...r, reason: `PC 出错（${reason}），本轮退回 OCR：${r.reason}` }, "ocr");
    }
  }

  /** 打上「这一轮用的源」并记住它（/health 的 active）。 */
  #asSource(result: TickResult, source: "pc" | "ocr"): TickResult {
    this.#lastSource = source;
    return { ...result, source };
  }

  async #tickOcr(): Promise<TickResult> {
    const d = this.#d;
    const t0 = Date.now();

    // 0) 锁屏/息屏就别折腾了：截图全黑会让页面判定一路 unknown，反复按返回还可能
    //    触发锁屏动效（旧插件 screenAwake 就是干这个的）。查不到状态时按"醒着"处理，别误停。
    if (d.device.adb.screenAwake) {
      const awake = await d.device.adb.screenAwake().catch(() => true);
      if (!awake) return { acted: false, reason: "手机息屏/锁屏，本轮跳过", ms: Date.now() - t0 };
    }

    // 1) 回到列表
    const atList = await this.#ensureList();
    if (!atList) {
      return { acted: false, reason: "前台不是微信（或回不到列表），本轮跳过", ms: Date.now() - t0 };
    }

    // 2) 扫列表：红点 + OCR（先等列表稳定，刚拉起微信时还在加载）
    await waitStable(d.device.adb, { frames: 2, timeoutMs: 4000 });
    const screen = d.graph.device.screen;
    const listArea = rectOf(d.graph, "list", "list_area", screen.w, screen.h);
    const readList = async () => {
      const shot = await d.device.adb.screencap();
      const ocr = await d.ocr.recognize(shot.png, listArea);
      return { ocr, scan: scanList(decode(shot.png), ocr.lines, listArea) };
    };
    let { ocr: listOcr, scan } = await readList();

    // 兜底：页面判定说"这是列表"，但列表区域里**读到了字、却一行会话名都没有** —— 那是浮层盖住了。
    // （一个字都读不到时不动手：可能只是这一帧还没渲染好，乱按返回会把正常的列表也退了。）
    // 2026-11-18 真机撞到：收藏表情后表情面板留在群里，页面判定把表情网格当成了底部 tab 栏，
    // 于是每一轮都"列表里没有未读"，群里 @ 了半小时没人回。按返回把它收掉再扫一遍。
    const noNamesYet = (o: typeof listOcr) => o.lines.length > 0 && !o.lines.some((l) => isNameLine(l));
    if (scan.rows.length === 0 && noNamesYet(listOcr)) {
      for (let i = 0; i < 2; i++) {
        if (scan.rows.length > 0 || !noNamesYet(listOcr)) break;
        d.eventLog?.append("note", { stage: "scan-empty", recover: "back", attempt: i + 1 }, { src: "monitor" });
        await d.device.adb.shell("input keyevent KEYCODE_BACK", 15000);
        await new Promise((r) => setTimeout(r, 500));
        if (!(await this.#ensureList())) break;
        await waitStable(d.device.adb, { frames: 2, timeoutMs: 3000 });
        ({ ocr: listOcr, scan } = await readList());
      }
      if (scan.rows.length === 0 && noNamesYet(listOcr)) {
        return { acted: false, reason: "回不到列表（界面被浮层盖住）", ms: Date.now() - t0 };
      }
    }

    d.eventLog?.append(
      "frame.captured",
      { tag: "list", unreadRows: scan.rows.length, badges: scan.badges, rows: scan.rows.map((r) => r.name) },
      { src: "monitor" },
    );

    let name: string | null;
    let rowY: number;

    const forced = this.#cfg.forceChat || this.forceChatOnce;
    if (this.forceChatOnce) this.forceChatOnce = undefined;

    if (forced) {
      // 定向模式：不要求未读。先在列表 OCR 里找这一行，并用白名单规范名归一化
      // （列表那行可能被 OCR 读歪，比如「以摸鱼…」；后面所有 patch 都按名字走）。
      const want = forced.replace(/\s+/g, "");
      const hit = listOcr.lines.find((l) => isNameLine(l) && cleanName(l.text).includes(want));
      if (hit) {
        const hitName = cleanName(hit.text);
        name = (this.#cfg.policy.whitelist ?? []).find((n) => sameChatName(n, hitName)) ?? hitName;
        rowY = hit.y + hit.h / 2;
        d.eventLog?.append("note", { stage: "force-chat", hit: { text: hit.text, y: hit.y, h: hit.h }, tapY: Math.round(rowY) }, { src: "monitor" });
      } else {
        // 这一屏里没有它 ≠ 进不去：群名会被读歪、也可能要滚动才出现。
        // 直接返回「列表里没找到」的话，补发欠账（靠定向模式进会话）就永远补不出去——
        // 每两拍空转一次的死循环（2026-11-19 真机卡了 10 小时）。交给 enterChat 的搜索兜底。
        name = (this.#cfg.policy.whitelist ?? []).find((n) => sameChatName(n, forced)) ?? forced;
        d.eventLog?.append("note", { stage: "force-chat-search", chat: name }, { src: "monitor" });
      }
    } else {
      const wl = (this.#cfg.policy.whitelist ?? []).slice();
      // 「欠着没回」的消息（冷却 / 合并窗口期间攒下的）。微信只要进过一次会话就把红点清了，
      // 列表扫描永远发现不了它们 —— 不主动回去补发，这些消息就再没人理了
      // （旧插件的 flushPending 就是干这个的）。
      const unsentMaxAgeMs = (this.#cfg.unsentMaxAgeMin ?? 30) * 60_000;
      const owedFirst = () => {
        const chats = d.world.snapshot().chats ?? {};
        for (const x of d.world.listUnsent()) {
          if (!(wl.length === 0 || wl.some((n) => sameChatName(n, x.name)))) continue;
          // 太旧的欠账不再追：隔了半个钟头以上才「补发」，对话早翻篇了。
          // 一条都不剩就把这个会话的欠账清掉，否则它会一直霸占队首、每两拍空转。
          const items = d.world.peekUnsent(x.name);
          const fresh = items.filter((m) => Date.now() - (m.firstSeenAt ?? 0) <= unsentMaxAgeMs);
          if (fresh.length === 0) {
            d.world.clearUnsent(x.name);
            d.eventLog?.append("note", { stage: "unsent-expired", chat: x.name, count: items.length }, { src: "policy" });
            continue;
          }
          if (fresh.length < items.length) {
            d.world.clearUnsent(x.name);
            d.world.queueUnsent(x.name, fresh);
            d.eventLog?.append(
              "note",
              { stage: "unsent-partial-expire", chat: x.name, dropped: items.length - fresh.length },
              { src: "policy" },
            );
          }
          // 还在会话冷却里就先别回去：进去了 policy 也只会再判一次「冷却中，先攒着」，
          // 白白多一轮进会话 + 十几张截图（真机每 20 秒重复撞到过一次）。
          const cooldown = chats[x.name]?.cooldownUntil ?? 0;
          if (cooldown > Date.now()) continue;
          return { name: x.name, count: fresh.length };
        }
        return undefined;
      };

      // 回去补发：靠 forceChatOnce 下一拍定向进这个会话（定向模式不要求红点）。
      const flushOwed = (): TickResult => {
        const owed = owedFirst()!;
        // 会话名可能是 OCR 读歪的（实测读到过「以摸鱼闲聊群」，比真名多了个「以」）。
        // 拿歪名字进会话会一直判「不在白名单」，欠账永远补不出去 —— 死循环。
        // 先归一化到白名单里的规范名，再把欠账迁过去。
        const canonical = wl.find((n) => sameChatName(n, owed.name)) ?? owed.name;
        if (canonical !== owed.name) {
          const moved = d.world.peekUnsent(owed.name);
          if (moved.length > 0) d.world.queueUnsent(canonical, moved);
          d.world.clearUnsent(owed.name);
          d.eventLog?.append(
            "note",
            { stage: "unsent-rename", from: owed.name, to: canonical, count: moved.length || owed.count },
            { src: "policy" },
          );
        }
        this.forceChatOnce = canonical;
        d.eventLog?.append("note", { stage: "unsent-flush", chat: canonical, count: owed.count }, { src: "policy" });
        return { acted: false, reason: `回去补发「${canonical}」欠着的 ${owed.count} 条`, ms: Date.now() - t0 };
      };

      if (scan.rows.length === 0) {
        if (owedFirst()) return flushOwed();
        return { acted: false, reason: "列表里没有未读", ms: Date.now() - t0 };
      }
      name = pickChat(scan.rows, wl);
      if (!name) {
        // 有未读、但一个都不在白名单里 —— 别在这一句上每拍干等：欠着的照样要回去补。
        // （2026-11-18 真机：其它群有未读时，合并窗口攒下的那 9 条一直没被补发。）
        if (owedFirst()) return flushOwed();
        return { acted: false, reason: "未读都不在白名单", ms: Date.now() - t0 };
      }
      const wanted = name;
      // pickChat 返回的是白名单里的规范名；列表里那行可能被 OCR 读歪（「以摸鱼…」），按模糊找
      const row = scan.rows.find((r) => r.name === wanted) ?? scan.rows.find((r) => sameChatName(r.name, wanted));
      if (!row) return { acted: false, reason: `列表里找不到「${wanted}」`, ms: Date.now() - t0 };
      rowY = row.y;
    }

    // 4) 进去并核对标题：交给 navigate.enterChat。
    //    以前这里自己内联了点行循环，点不进去就每拍重烧一遍。旧插件的教训是：
    //    列表在「截图」和「点击」之间会重排，盲点行必踩，所以它早就改成了搜索优先；
    //    enterChat 现在带「点行失败就转搜索」的兜底，并把 via / attempts 回报出来。
    const nav = await enterChat(this.#navDeps(), name, { tapX: this.#cfg.rowTapX });
    if (!nav.ok) {
      await this.#backToList();
      // 进不去就挂冷却。旧插件的 perChatCooldownSec 就是干这个的：否则这个会话会被
      // 每一拍重试一次（每次十几张截图），永远出不来，还会一直刷「进错会话」。
      d.world.patch(name, { cooldownUntil: Date.now() + this.#cfg.perChatCooldownMs });
      d.eventLog?.append(
        "note",
        { stage: "enter-chat-failed", chat: name, reason: nav.reason ?? null, attempts: nav.attempts },
        { src: "monitor" },
      );
      return { acted: false, chat: name, reason: nav.reason ?? "进不去会话", ms: Date.now() - t0 };
    }
    const title: string | null = nav.title ?? null;

    // 等画面稳定只看静区（标题栏 / 输入栏）：聊天区有动图表情，整帧永远不稳（device-probes 实测）。
    const headerArea = rectOf(d.graph, "chat", "title_strip", screen.w, screen.h);
    // 页面图里没有 input_bar 也不该把整轮 tick 搞崩（老配置 / 测试桩都会缺元素）。
    let inputBar: Rect | null = null;
    try {
      inputBar = rectOf(d.graph, "chat", "input_bar", screen.w, screen.h);
    } catch {
      inputBar = null;
    }

    // (a) 顶部如果挂着「有人@我」，先点它（旧插件 findMentionTag）。它返回的是提示条中心，
    //     点"上沿"会点到标题栏（旧实现有这个坑）。
    try {
      const pre = await d.device.adb.screencap();
      const tag = await findMentionTag(pre.png, d.ocr, rectOf(d.graph, "chat", "mention_tag", screen.w, screen.h));
      if (tag) {
        d.eventLog?.append("note", { stage: "mention-tag", chat: name, x: tag.x, y: tag.y }, { src: "monitor" });
        await d.actuator.tapPoint(tag.x, tag.y, 70);
      }
    } catch (err) {
      d.eventLog?.append("note", { stage: "mention-tag", chat: name, error: (err as Error).message }, { src: "monitor" });
    }

    // (b) 带未读进来时微信停在"第一条未读"，不滑到底就看不到最新的话
    //     （旧插件 scrollToBottom；否则读到的是最旧那一屏，会据此回错话）。
    await scrollToBottom(d.device.adb, 3, { screen });
    // (c) 等滚停，并把这一帧直接拿去读消息（省一张截图）。
    const settled = await waitScrollSettle(d.device.adb, {
      regions: inputBar ? [headerArea, inputBar] : [headerArea],
      frames: 2,
      timeoutMs: 3000,
    });
    const chatShot: Frame = {
      png: settled.lastPng,
      width: screen.w,
      height: screen.h,
      ms: 0,
      bmp: settled.lastFrame,
    };

    // 5) 定群/私聊：标题只是第一条线索，正文里出现 ≥2 个不同发送者才算硬证据
    //    （world.patch 里保证 group 不会被一次误判降级成 dm —— 旧插件踩过这个坑：
    //    群被当成私聊 → 没人 @ 也在群里回话）。
    const kind = detectChatKind(title || name);
    d.world.patch(name, { kind });

    const chatBmp: Bitmap = chatShot.bmp ?? decode(chatShot.png);
    const chatArea = rectOf(d.graph, "chat", "message_area", screen.w, screen.h);
    const chatOcr = await d.ocr.recognize(chatShot.png, chatArea);
    // 群聊昵称行 /「昵称：内容」都要认出来。问题是「这是不是群」本身就靠标题判断，
    // 而标题会被 OCR 读歪（真机：群名「周末爬山小分队…」读成「…领了 50 人份（1）」，
    // 判不出成员数 → 当成私聊 → 昵称不拆 → 永远攒不出「≥2 个发送者」的判群证据，
    // 于是一直按私聊回话，群聊策略（judge/@）全不生效）。
    // 所以先按群读，再用「同一屏 ≥2 个不同发送者」当证据；证据不足就原样拼回去。
    const parsed = mergeBubbles(
      messagesFromOcr(chatOcr.lines, { width: screen.w, meRatio: 0.55, minHeight: 20, bmp: chatBmp, group: true }),
    );
    const distinctSenders = new Set(parsed.map((m) => m.sender).filter(Boolean));
    if (kind !== "group" && distinctSenders.size < 2) {
      // 私聊里偶尔有「注意：明天……」这种句子被拆成昵称，证据不够就把前缀拼回正文
      for (const m of parsed) {
        if (!m.sender) continue;
        m.text = `${m.sender}：${m.text}`;
        delete m.sender;
      }
    }

    // 图片/表情气泡没有文字，OCR 出来是空白 —— 主模型会以为对方什么都没发。
    // 标成 [表情]，它才知道「刚才那个是个表情」，也才有可能用表情接表情。
    for (const bubble of findImageBubbles(chatBmp, chatArea)) {
      parsed.push({
        // 以前所有图片气泡都标成 [表情]，于是「有人发了张照片」和「发了个贴纸」
        // 在上下文里长得一模一样，模型永远不知道该去看图（2026-11-23 群里直接问
        // 「你识图呢」）。按形状分：近似正方形（≤8%）才是表情包，其余按图片算。
        text: imageBubbleLabel(bubble.rect),
        from: bubble.side === "left" ? "other" : "me",
        y: bubble.rect.y,
        h: bubble.rect.h,
      });
    }
    parsed.sort((a, b) => a.y - b.y);

    // 对方发的链接卡片：OCR 里就是「标题 + 来源」两行，正文把来源当小字滤掉了，
    // 主模型只会看到一句莫名的话。认出卡片后把那条消息标成链接，它才知道可以点进去读。
    const card = findCardTitle(chatOcr.lines);
    // 自己的绿色气泡里也常出现「大字 + 下面一行小字（对方昵称）」，会被误判成卡片。
    // 真卡片是白色底：绿气泡一律不算。
    const cardIsMine = card ? bubbleSide(chatBmp, { text: card.text, x: card.x, y: card.y, w: card.w, h: card.h }) === "me" : false;
    if (card && !cardIsMine) {
      const near = parsed.find((m) => m.from === "other" && Math.abs(m.y - card.y) < card.h * 2.5);
      const label = `[链接] ${card.text}${card.source ? ` · ${card.source}` : ""}`;
      if (near) near.text = label;
      d.eventLog?.append(
        "note",
        { stage: "link-card", chat: name, title: card.text, source: card.source, marked: Boolean(near), ...(cardIsMine ? { skipped: "green-bubble" } : {}) },
        { src: "monitor" },
      );
    }

    // 5.4) 缺归属：像真人一样往回滑一小段，把气泡上方那行昵称露出来再读一次。
    //      原则（2026-11-27 用户）：信息不够就去拿，别拿现有信息事后猜。
    //      以前读不到昵称会沿用上一个人的名字 —— 她自己的表情被安到「测试群友甲」头上，
    //      主模型就对着自己的表情回了句「行 我闭嘴」。
    {
      // 滑屏补读失败不能拖垮这一拍（截图/OCR/滑动都可能抛）——记账后照常往下走
      try {
      const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
      const settleRegions = inputBar ? [headerArea, inputBar] : [headerArea];
      const missing = () =>
        parsed.filter(
          (m) =>
            m.from === "other" &&
            !m.sender &&
            !m.text.startsWith("[链接]") &&
            !/^\[(表情|图片|视频|语音)\]$/.test(m.text),
        );
      let attempt = 0;
      while ((kind === "group" || distinctSenders.size >= 2) && missing().length > 0 && attempt < 2) {
        attempt++;
        const sx = Math.round(screen.w / 2);
        // 手指往下拉 → 内容往下走 → 露出更早的消息（昵称行就在气泡上方）
        await d.device.adb.shell(
          `input swipe ${sx} ${Math.round(screen.h * 0.33)} ${sx} ${Math.round(screen.h * 0.62)} 260`,
          15000,
        );
        await waitScrollSettle(d.device.adb, { regions: settleRegions, frames: 2, timeoutMs: 3000 });
        const backFrame = await d.device.adb.screencap();
        const backBmp = decode(backFrame.png);
        const backOcr = await d.ocr.recognize(backFrame.png, chatArea);
        const backParsed = mergeBubbles(
          messagesFromOcr(backOcr.lines, { width: screen.w, meRatio: 0.55, minHeight: 20, bmp: backBmp, group: true }),
        );
        let fixed = 0;
        for (const m of missing()) {
          const hit = backParsed.find((p) => p.from === "other" && p.sender && norm(p.text) === norm(m.text));
          if (hit?.sender) {
            m.sender = hit.sender;
            fixed++;
          }
        }
        d.eventLog?.append(
          "note",
          { stage: "sender-scrollback", chat: name, attempt, fixed, still: missing().length },
          { src: "monitor" },
        );
        if (fixed === 0) break;
      }
      if (attempt > 0) {
        // 回到底部：后面还要按最新一屏判断/截图
        await scrollToBottom(d.device.adb, 3, { screen });
        await waitScrollSettle(d.device.adb, { regions: settleRegions, frames: 2, timeoutMs: 3000 });
      }
      } catch (err) {
        d.eventLog?.append(
          "note",
          { stage: "sender-scrollback", chat: name, error: (err as Error).message },
          { src: "monitor" },
        );
      }
    }

    // 5.5) 认人：头像认身份，OCR 昵称只用来给这个身份起名。
    // 为什么（2026-11-23 用户：群聊读信息要记人）：昵称是小字，OCR 经常读空/读歪，
    // 同一个人一会儿有名字一会儿没有，世界模型就把他当成两个人，接话接不到人。
    // 头像稳定得多，所以以头像为准；昵称读错一次也只是少一票，盖不过多数票。
    if (d.people && (kind === "group" || distinctSenders.size >= 2)) {
      try {
        const blocks = findAvatarBlocks(chatBmp, { area: chatArea });
        let named = 0;
        let unresolved = 0;
        const seenIds = new Set<string>();
        for (const m of parsed) {
          if (m.from !== "other") continue;
          const rect = avatarForMessage(blocks, m);
          if (!rect) {
            unresolved++;
            continue;
          }
          const sig = avatarSignature(chatBmp, rect);
          const { person } = d.people.identify(sig, m.sender);
          m.sender = displayName(person, `群友${person.id.slice(0, 4)}`);
          seenIds.add(person.id);
          named++;
        }
        if (named > 0) d.people.save();
        d.eventLog?.append(
          "note",
          { stage: "people", chat: name, avatars: blocks.length, named, unresolved, people: seenIds.size, total: d.people.size },
          { src: "monitor" },
        );
      } catch (err) {
        // 认人失败不该拖垮整轮读消息
        d.eventLog?.append("note", { stage: "people", chat: name, error: (err as Error).message }, { src: "monitor" });
      }
    }

    const fresh = d.world.ingest(name, parsed.map((m) => ({
      text: m.text,
      from: m.from,
      y: m.y,
      source: "ocr" as const,
      ...(m.sender ? { sender: m.sender } : {}),
    })));
    for (const m of fresh) {
      d.eventLog?.append(
        "message.seen",
        { chat: name, text: m.text.slice(0, 200), from: m.from, source: m.source, y: m.y },
        { src: "monitor" },
      );
    }
    // v6 Phase 2：到点/换话题时整理群体记忆（fire-and-forget，不阻塞这一拍）
    this.#maybeGroupMemory(
      name,
      d.world.chat(name).seen.slice(-80).map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.lastSeenAt ?? m.firstSeenAt,
      })),
    );
    this.#updateTopics(
      name,
      d.world.chat(name).seen.slice(-80).map((m) => ({
        id: m.id,
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.lastSeenAt ?? m.firstSeenAt,
      })),
    );

    this.#maybeTopicLabels(
      name,
      d.world.chat(name).seen.slice(-80).map((m) => ({
        id: m.id,
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.lastSeenAt ?? m.firstSeenAt,
      })),
    );

    // 6) 决定
    const now = Date.now();
    // 之前因为冷却 / 静默 / 合并窗口被判「先等等」的消息攒在 world 里（旧插件的 pendingText）。
    // 不接这一段的话：合并窗口第一拍必然判「再等等」，第二拍 fresh 已经是空，这条消息就永远
    // 不会再触发了 —— 等于永久丢消息（旧插件当年就是这么丢的，后来专门加了 flushPending）。
    const unsent = d.world.peekUnsent(name);
    const directedGuess = [...unsent, ...fresh].some(
      (m) => m.from === "other" && mentionsMe(m.text, this.#cfg.policy.selfNames ?? []),
    );
    const conversationPre = this.#conversationState(name, d.world.chat(name).seen.slice(-120), directedGuess);
    const topicMode = this.#briefingSettings().mode === "topic";
    // 有活跃话题 + 这一拍有别人的新消息，就算话题在继续（即使 LLM 命名刚刷新、lastAt 还没更新）
    const topicEngaged =
      this.#topicEngaged(name, now) ||
      (topicMode &&
        this.#d.world.loadTopics(name, 1).length > 0 &&
        [...unsent, ...fresh].some((m) => m.from === "other"));
    const decideCfg = topicEngaged && topicMode ? { ...this.#cfg.policy, maxPerHour: 0 } : this.#cfg.policy;
    const decision = decide({
      now,
      chat: d.world.chat(name),
      fresh,
      unsent,
      conversationActive: conversationPre.active || topicEngaged,
      config: decideCfg,
    });
    const conversation =
      decision.directed && !conversationPre.active ? { active: true, why: "directed" as const } : conversationPre;
    this.#noteAttention(name, decision);
    d.eventLog?.append(
      "intent.decided",
      { chat: name, reply: decision.reply, reason: decision.reason, fresh: fresh.length, unsent: unsent.length, psource: "ocr" },
      { src: "policy" },
    );

    if (!decision.reply) {
      // 沉默留痕（v6）：只记「有消息在等、但这一拍决定不说」的那一类拒绝
      this.#silence(name, decision.reason, [...unsent, ...fresh], { now });
      // 只把「暂时不处理」的攒起来（合并窗口 / 冷却 / 静默）；永久不该回的别进队列，
      // 否则它们会被每一拍重新判一次，白白烧 OCR 和次数。
      if (/合并窗口|防抖|冷却|静默|补发/.test(decision.reason)) {
        // 自己的消息永远不能留在欠账里：否则下一拍永远判「最后一条是我自己发的」，
        // 整个会话被堵死（2026-12-01 测试群甲被 @ 也不回，根因之一）。
        d.world.dropUnsent(name, (m) => m.from === "me");
        const queued = d.world.queueUnsent(
          name,
          fresh.filter((m) => m.from === "other"),
        );
        if (queued > 0) {
          d.eventLog?.append("note", { stage: "unsent-queued", chat: name, added: queued, reason: decision.reason }, { src: "policy" });
        }
      }
      await this.#maybeCollect(name, fresh.length);
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reason: decision.reason, ms: Date.now() - t0 };
    }

    // 7) 想一句（交接模式下挂起，等主模型给文本）
    let replyText: string;
    // 给主模型看的必须是「这一拍要回的那一批」（unsent + fresh），不是「最后 12 条」。
    // 攒下的欠账可能比一时的新消息还老：只给最后 12 条，主模型判的那批和 unsent 里的
    // 对不上 —— 跳过时清理不掉，下个冷却又回来问同一批（真机：同一批乱码被叫醒三次）。
    const batchById = new Map<string, (typeof fresh)[number]>();
    for (const m of [...unsent, ...fresh]) batchById.set(m.id, m);
    let batchMsgs = [...batchById.values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt).slice(-12);
    {
      // 屏蔽词：这些消息不送模型（DeepSeek 会 400 INVALID_REQUEST）。全被滤掉就这一轮不接。
      const dropped = dropSensitive(batchMsgs);
      if (dropped.dropped > 0) {
        batchMsgs = dropped.kept;
        d.eventLog?.append("note", { chat: name, stage: "sensitive-drop", dropped: dropped.dropped }, { src: "policy" });
      }
      if (batchMsgs.length === 0) {
        return { acted: true, chat: name, replied: false, reason: "这轮都是屏蔽内容，不接", ms: Date.now() - t0 };
      }
    }
    const ocrSlang = extractSlang(
      (d.world.chat(name).seen ?? []).slice(-120).map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
      { minCount: 2, max: 8 },
    );
    const ocrMemory = this.#recallText(
      name,
      batchMsgs.map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.lastSeenAt ?? m.firstSeenAt,
      })),
    );
    const latestOtherText = [...batchMsgs].reverse().find((m) => m.from === "other")?.text ?? "";
    const needSearch = looksFactual(latestOtherText);
    const lastOwn = (d.world.chat(name).ownReplies ?? []).at(-1)?.text;
    const briefingCfg = this.#briefingSettings();
    const groupNote = this.#groupMemoryText(name);
    const topicNote = this.#topicNote(name);
    const brainCtx: BrainContext = {
      chat: name,
      kind: d.world.chat(name).kind,
      needsJudgment: decision.needsJudgment,
      conversation: conversation.active ? "active" : "idle",
      ...(needSearch ? { needSearch: true } : {}),
      ...(decision.directed ? { directed: true } : {}),
      ...(briefingCfg.enabled
        ? {
            briefing: true,
            briefingMode: briefingCfg.mode,
            ...(lastOwn ? { lastOwn } : {}),
            briefingGapMin: Math.max(1, Math.round(this.#briefingLimits(name, conversation.active).gapMs / 60_000)),
            newMessageCount: batchMsgs.length,
          }
        : {}),
      messages: batchMsgs.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
      ...(ocrMemory ? { memory: ocrMemory } : {}),
      ...(d.world.chat(name).topic && !looksSensitive(d.world.chat(name).topic ?? "") ? { topic: d.world.chat(name).topic } : {}),
      ...(d.world.chat(name).wantToSay && !looksSensitive(d.world.chat(name).wantToSay ?? "") ? { wantToSay: d.world.chat(name).wantToSay } : {}),
      ...(ocrSlang.length ? { slang: ocrSlang } : {}),
      ...(groupNote ? { groupMemory: groupNote } : {}),
      ...(topicNote ? { topics: topicNote } : {}),
    };

    if (this.#cfg.handoff) {
      if (this.#d.pendingOpen?.(name)) {
        // 已有待办时不丢新消息：排进欠账，等那条待办结束再补（2026-12-09 @ 被吞的根因）
        const queuedWhileOpen = d.world.queueUnsent(name, fresh.filter((m) => m.from === "other"));
        if (queuedWhileOpen > 0) {
          d.world.save();
          d.eventLog?.append("note", { stage: "unsent-queued-while-open", chat: name, added: queuedWhileOpen }, { src: "handoff" });
        }
        d.eventLog?.append("note", { chat: name, skip: "pending-already-open" }, { src: "handoff" });
        await this.#backToList();
        return { acted: true, chat: name, replied: false, reason: "同一会话已有待办，等主模型先处理", ms: Date.now() - t0 };
      }
      // v6 Phase 1：一次简报 = 一次唤醒。没到间隔就把这一波攒着，别再叫醒主模型。
      const brief = this.#briefingGate(name, fresh, unsent, decision.directed === true, conversation.active, now);
      if (!brief.ok) {
        await this.#maybeCollect(name, fresh.length);
        await this.#backToList();
        return {
          acted: true,
          chat: name,
          replied: false,
          reason: brief.reason,
          ms: Date.now() - t0,
        };
      }
      this.#extractMemory(
        name,
        d.world.chat(name).seen.slice(-40).map((m) => ({
          from: m.from,
          text: m.text,
          ...(m.sender ? { sender: m.sender } : {}),
          at: m.lastSeenAt ?? m.firstSeenAt,
        })),
      );
      await this.#maybeCollect(name, fresh.length);
      const id = await this.#cfg.handoff(brainCtx);
      if (!id) {
        // 交接方可以选择「这一轮不挂待办」（比如群聊判断已经太频繁）
        d.eventLog?.append("note", { chat: name, skip: "handoff-capped" }, { src: "handoff" });
        await this.#backToList();
        return { acted: true, chat: name, replied: false, reason: "群聊判断太频繁，这一轮不挂待办", ms: Date.now() - t0 };
      }
      d.eventLog?.append("intent.pending", { chat: name, id, reason: "交给主模型" }, { src: "handoff" });
      this.#markBriefing(name, now);
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reason: `已挂起等主模型（${id.slice(0, 8)}）`, ms: Date.now() - t0 };
    }

    try {
      replyText = await d.brain.reply(brainCtx);
    } catch (err) {
      d.eventLog?.append("note", { stage: "brain", chat: name, error: (err as Error).message }, { src: "brain" });
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reason: `脑子出错：${(err as Error).message}`, ms: Date.now() - t0 };
    }

    // 模型可以明确表示「这句不用接」（返回空串），那就真不接
    if (replyText.trim() === "") {
      d.eventLog?.append("note", { stage: "brain", chat: name, skip: "empty-reply" }, { src: "brain" });
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reason: "模型判断这句不用接", ms: Date.now() - t0 };
    }

    const text = replyText.slice(0, this.#cfg.policy.maxReplyChars ?? 200);

    // 8) 发（干跑/不发送模式只记账，不真发）
    if (d.actuator.dryRun || this.#cfg.noSend) {
      d.eventLog?.append("note", { stage: "send", dryRun: true, noSend: Boolean(this.#cfg.noSend), chat: name, text }, { src: "monitor" });
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reply: text, reason: `干跑/不发送：本想回「${text}」`, ms: Date.now() - t0 };
    }

    const result = await d.sendReply(text, name);

    if (!result.ok) {
      d.eventLog?.append("send.failed", { chat: name, text, reason: result.reason ?? null }, { src: "monitor" });
      await this.#backToList();
      return { acted: true, chat: name, replied: false, reason: `没发出去：${result.reason ?? "未知原因"}`, ms: Date.now() - t0 };
    }

    const lastOther = [...fresh, ...unsent].reverse().find((m) => m.from === "other");
    await this.#maybeCollect(name, fresh.length);
    // 第 4 个参数把自己发的文本也记下来：气泡分边在长引用/合并转发上会判错，
    // 记下"我说过什么"才能在下次读回来时不把自己当成对方。
    d.world.markReplied(name, lastOther?.id, Date.now(), text);
    d.world.takeUnsent(name);
    d.world.patch(name, { cooldownUntil: Date.now() + this.#cfg.perChatCooldownMs });
    d.world.save();
    d.eventLog?.append("send.succeeded", { chat: name, text }, { src: "monitor" });
    this.#extractMemory(
      name,
      d.world.chat(name).seen.slice(-40).map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.lastSeenAt ?? m.firstSeenAt,
      })),
    );

    await this.#backToList();
    return { acted: true, chat: name, replied: true, reply: text, reason: "已回复", ms: Date.now() - t0 };
  }

  /**
   * v4.0 主路径：从 PC 本地库读「谁说了什么」，发仍然走手机。
   *
   * 和 OCR 分支的区别只在「感知」：
   *  - 不截图、不进会话、不滚屏，所以这一拍不需要手机（发送那一步 sendReply 自己加锁）；
   *  - 消息的 y 用 localId（稳定且单调）：world.makeId 按 y/40 分桶，同一条消息跨轮 id 不变，
   *    不同轮读到同一屏不会被当成新消息；
   *  - 读完不用 backToList —— 手机界面根本没被动过。
   *
   * 抛错（health 已 ok 但 readChat/listChats 失败）交给 #routeTick 决定「退回 OCR」还是「报错」。
   */
  async #tickPc(health: PcHealth): Promise<TickResult> {
    const d = this.#d;
    const pc = d.pc;
    if (!pc) throw new Error("PC 数据源没配置");
    // 线程/设备边界：PC 读库全程不碰 adb，这一拍唯一的手机动作是最后 d.sendReply(...)，
    // 而 sendReply 在 daemon 里已经进了 exclusive("send") 锁。所以这里**不要**再加设备锁 ——
    // 加了会和 OCR 分支的 tick 互抢，把本来可以在后台读库的一拍拖成设备排队。
    const t0 = Date.now();
    const wl = (this.#cfg.policy.whitelist ?? []).slice();
    const unsentMaxAgeMs = (this.#cfg.unsentMaxAgeMin ?? 30) * 60_000;
    const chats = d.world.snapshot().chats ?? {};

    // 1) 会话列表。listChats 只读会话表，比读消息表便宜；失败会抛给路由层。
    const list = await pc.listChats(30);
    // 消息表都没有的会话（服务号/公众号）读不出东西、未读也清不掉；刚读空的会话也先让一让。
    // 两者都不选，否则它一直待在队首，真正的群消息永远轮不到（真机 2026-11-28 撞到）。
    const now0 = Date.now();
    const usable = list.filter(
      (c) => c.readable !== false && (this.#pcEmptyUntil.get(c.id) ?? 0) <= now0,
    );
    const findSummary = (name: string): PcChatSummary | undefined =>
      usable.find((c) => c.name === name) ?? usable.find((c) => sameChatName(c.name, name));

    // 2) 欠着没回的优先，和 OCR 分支同一套过期/冷却规则（红点被清掉后列表发现不了它们）
    const owedFirst = (): string | undefined => {
      for (const x of d.world.listUnsent()) {
        if (!(wl.length === 0 || wl.some((n) => sameChatName(n, x.name)))) continue;
        const items = d.world.peekUnsent(x.name);
        const freshItems = items.filter((m) => Date.now() - (m.firstSeenAt ?? 0) <= unsentMaxAgeMs);
        if (freshItems.length === 0) {
          d.world.clearUnsent(x.name);
          d.eventLog?.append(
            "note",
            { stage: "unsent-expired", chat: x.name, count: items.length, via: "pc" },
            { src: "policy" },
          );
          continue;
        }
        if (freshItems.length < items.length) {
          d.world.clearUnsent(x.name);
          d.world.queueUnsent(x.name, freshItems);
          d.eventLog?.append(
            "note",
            { stage: "unsent-partial-expire", chat: x.name, dropped: items.length - freshItems.length, via: "pc" },
            { src: "policy" },
          );
        }
        // 会话名归一：PC 显示名/历史欠账可能和手机里不一样，一切判断按白名单规范名走
        const canonical = wl.find((n) => sameChatName(n, x.name)) ?? x.name;
        if (canonical !== x.name) {
          const moved = d.world.peekUnsent(x.name);
          if (moved.length > 0) d.world.queueUnsent(canonical, moved);
          d.world.clearUnsent(x.name);
          d.eventLog?.append(
            "note",
            { stage: "unsent-rename", from: x.name, to: canonical, count: moved.length || freshItems.length, via: "pc" },
            { src: "policy" },
          );
        }
        if ((chats[canonical]?.cooldownUntil ?? 0) > Date.now()) continue;
        return canonical;
      }
      return undefined;
    };

    let summary: PcChatSummary | undefined;
    let name = "";
    let owed = false;

    const forced = this.#cfg.forceChat || this.forceChatOnce;
    if (this.forceChatOnce) this.forceChatOnce = undefined;

    if (forced) {
      // 定向模式：不要求未读（补发欠账/调试用）。列表里找不到就直接报错：
      // PC 不像手机会话页能靠搜索进去，拿一个没有 id 的名字去 readChat 只会撞空。
      const canonical = wl.find((n) => sameChatName(n, forced)) ?? forced;
      const hit = findSummary(canonical) ?? findSummary(forced);
      if (hit) {
        summary = hit;
        name = wl.find((n) => sameChatName(n, hit.name)) ?? hit.name;
        d.eventLog?.append("note", { stage: "force-chat", chat: name, pcName: hit.name, via: "pc" }, { src: "monitor" });
      } else {
        d.eventLog?.append("note", { stage: "force-chat-search", chat: canonical, via: "pc" }, { src: "monitor" });
        // PC 没进过搜索，列表里没有就读不了这个会话：如实说，别转头去处理别的未读
        return {
          acted: false,
          chat: canonical,
          reason: `PC 会话列表里找不到「${canonical}」`,
          ms: Date.now() - t0,
        };
      }
    }

    if (!summary) {
      const owedName = owedFirst();
      if (owedName) {
        const hit = findSummary(owedName);
        if (hit) {
          summary = hit;
          name = owedName;
          owed = true;
          d.eventLog?.append("note", { stage: "unsent-flush", chat: name, pcName: hit.name, via: "pc" }, { src: "policy" });
        } else {
          // listChats 只看最近 30 个会话，老欠账可能不在里面；读不了就退到未读，别每拍空转
          d.eventLog?.append("note", { stage: "pc-owed-missing", chat: owedName }, { src: "policy" });
        }
      }
    }

    if (!summary) {
      // 3) 挑一个未读（白名单优先）。PC 列表里有全部会话，不能像 OCR 那样把「无未读」当成有行
      const unreadRows = usable.filter((c) => c.unread > 0).map((c) => ({ name: c.name, unread: c.unread }));
      if (unreadRows.length === 0) {
        d.eventLog?.append(
          "pc.tick",
          {
            chat: null,
            chats: list.length,
            usable: usable.length,
            unread: 0,
            fresh: 0,
            ...(health.account !== undefined ? { account: health.account } : {}),
            ...(health.decryptMs !== undefined ? { decryptMs: health.decryptMs } : {}),
          },
          { src: "pc" },
        );
        const skipped = list.filter((c) => c.unread > 0 && (c.readable === false || (this.#pcEmptyUntil.get(c.id) ?? 0) > now0));
        return {
          acted: false,
          reason:
            list.length === 0
              ? "PC 会话列表是空的（可能还没解密好）"
              : skipped.length > 0
                ? `PC 未读里只有读不出消息的会话（${skipped.length} 个，如 ${skipped[0]!.name}），先跳过`
                : "PC 里没有未读",
          ms: Date.now() - t0,
        };
      }
      const picked = pickChat(unreadRows, wl);
      if (!picked) return { acted: false, reason: "PC 未读都不在白名单", ms: Date.now() - t0 };
      const hit = findSummary(picked);
      if (!hit) return { acted: false, reason: `PC 列表里找不到「${picked}」`, ms: Date.now() - t0 };
      summary = hit;
      // pickChat 返回白名单规范名；世界与 policy 都按规范名走，发送时再用 PC 显示名
      name = wl.find((n) => sameChatName(n, hit.name)) ?? hit.name;
    }

    // 4) 读这个会话的尾部。消息 y = localId：稳定、单调，world.makeId 的分桶不会跨轮漂移。
    const read = await pc.readChat(
      {
        id: summary.id,
        name: summary.name,
        ...(summary.table ? { table: summary.table } : {}),
        ...(summary.db ? { db: summary.db } : {}),
      },
      80,
    );
    let parsed = read.messages
      .filter((m) => typeof m.text === "string" && m.text.trim() !== "")
      .map((m) => ({
        text: m.text,
        from: m.from,
        ...(m.sender ? { sender: m.sender } : {}),
        source: "pc" as const,
        y: m.localId,
        ...(m.at ? { at: m.at } : {}),
      }));
    // kind 由库里的 username 后缀直接给出，比标题 OCR 可靠；world.patch 只升不降
    d.world.patch(name, { kind: summary.kind, unread: summary.unread });

    const pcHash = createHash("md5").update(String(summary.id)).digest("hex");

    // v5 风格模仿：从历史里检索几条「群友是这么接的」，学口气和长度
    const learn = await this.#styleLibrary(summary);
    const styleQuery = read.messages.slice(-10).map((m) => m.text).join("\n");
    const styleExamples = retrieveExamples(learn.pairs, styleQuery, this.#cfg.styleLearn?.examples ?? 4);
    const styleLearnText = renderStyleLearn({ examples: styleExamples, profile: learn.profile });

    // 4.2 表达取样：这个群最近反复出现的词/梗，注入几条，别每条都塞
    const slang = extractSlang(
      read.messages.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
      { minCount: 2, max: 8 },
    );

    // v4.1 情景包：把这一段整理成「局面」文本（时间轴/断点/引用/我上一句/谁在等）。
    // 只有 PC 路径有真实时间与引用；OCR 路径没有 at，不挂这个字段，插件侧照旧走 12 条渲染。
    let contextText: string | undefined;
    if (this.#cfg.context?.pack !== false) {
      const ctxCfg = this.#cfg.context ?? {};
      const pack = buildContextPack(read.messages.filter((m) => !looksSensitive(m.text)), {
        now: Date.now(),
        chat: name,
        kind: summary.kind,
        maxMessages: ctxCfg.maxMessages ?? 60,
        breakMs: ctxCfg.breakMs ?? 45 * 60 * 1000,
        ownRecent: (d.world.chat(name).ownReplies ?? []).map((r) => r.text),
      });
      if (pack.entries.length > 0) contextText = renderContextPack(pack);
    }

    // 水位线：PC 库里本来就带时间（read.messages[].at）。只把「比上次处理过的更新」的消息当新的，
    // 历史行被重读也不会再当新消息回（2026-12-05 用户：不该靠批次限时间，时间信息本来就有）。
    // v6：水位改由 `messages.at` 的最大值给（World.watermark 会取 JSON 与 DB 的较大值），
    // 重启后不会因为 JSON 丢了 watermarkAt 就把整屏历史再当新消息回一遍。
    const wm = d.world.watermark(name);
    if (wm === 0 && parsed.length > 0) {
      // 第一次见这个会话：把水位线定在「最新一条」，只把最近 5 分钟当新的，历史行不回。
      const initAt = Math.max(...parsed.map((m) => m.at ?? 0));
      if (initAt > 0) {
        d.world.patch(name, { watermarkAt: initAt });
        d.world.save();
        parsed = parsed.filter((m) => (m.at ?? 0) >= initAt - 5 * 60_000);
      }
    }
    const incoming = wm > 0 ? parsed.filter((m) => (m.at ?? 0) > wm) : parsed;
    const fresh = d.world.ingest(name, incoming);
    const maxAt = Math.max(wm, ...incoming.map((m) => m.at ?? 0));
    if (maxAt > wm) {
      d.world.patch(name, { watermarkAt: maxAt });
      d.world.save();
    }
    for (const m of fresh) {
      d.eventLog?.append(
        "message.seen",
        // PC 的 sender 是库里现成的，事件里带上（排错时不用再回查库）
        { chat: name, text: m.text.slice(0, 200), from: m.from, source: m.source, y: m.y, ...(m.sender ? { sender: m.sender } : {}) },
        { src: "monitor" },
      );
    }
    // v6 Phase 2：到点/换话题时整理群体记忆（PC 有真实时间戳，优先级更高）
    this.#maybeGroupMemory(
      name,
      read.messages.map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        ...(m.at ? { at: m.at } : {}),
      })),
    );
    this.#updateTopics(
      name,
      read.messages.map((m) => ({
        id: `pc:${m.localId}`,
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.at,
      })),
    );
    this.#maybeTopicLabels(
      name,
      read.messages.map((m) => ({
        id: `pc:${m.localId}`,
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.at,
      })),
    );
    d.eventLog?.append(
      "pc.tick",
      {
        chat: name,
        pcName: summary.name,
        unread: summary.unread,
        fresh: fresh.length,
        read: read.messages.length,
        owed,
        ...(health.account !== undefined ? { account: health.account } : {}),
        ...(health.decryptMs !== undefined ? { decryptMs: health.decryptMs } : {}),
      },
      { src: "pc" },
    );

    // 5) 决定（和 OCR 分支完全同一套策略）
    const now = Date.now();
    const unsent = d.world.peekUnsent(name);
    // PC 的未读和 OCR 不一样：我们不进会话（不进手机），所以手机侧没读掉的未读会一直挂着。
    // 这一轮既没有新消息、也没有欠账时直接收工，别每拍对着同一批旧消息重复 decide/挂待办。
    if (fresh.length === 0 && unsent.length === 0) {
      // 有未读但读不出新的（服务号、或手机侧已经处理过）：记个短期冷却，
      // 否则下一拍照样挑它，别的会话永远轮不到。
      this.#pcEmptyUntil.set(summary.id, Date.now() + PC_EMPTY_CHAT_COOLDOWN_MS);
      d.eventLog?.append(
        "note",
        { stage: "pc-empty-chat", chat: name, id: summary.id, unread: summary.unread, cooldownMs: PC_EMPTY_CHAT_COOLDOWN_MS },
        { src: "pc" },
      );
      return {
        acted: false,
        chat: name,
        reason: "PC 里没有新消息（未读可能已经在手机/别处处理过）",
        ms: Date.now() - t0,
      };
    }
    // 防抖兜底：内容没变、已经等了超过 capMs 还判「再等等」的，直接按不等处理。
    // 2026-12-03：PC 每拍把同一批重新算成 fresh，firstSeenAt 一直刷新，防抖永远等不到头，群里就不说话了。
    const sigText = [...unsent, ...fresh].slice(-3).map((m) => m.text).join("|");
    const seenBatch = this.#batchSig.get(name);
    const debounceMode = (this.#cfg.policy.debounce?.mode ?? "natural") as keyof typeof DEBOUNCE_PRESETS;
    const capMs = DEBOUNCE_PRESETS[debounceMode]?.capMs ?? 10_000;
    let policyCfg = this.#cfg.policy;
    if (seenBatch && seenBatch.sig === sigText && now - seenBatch.at > capMs) {
      policyCfg = { ...this.#cfg.policy, debounce: { ...(this.#cfg.policy.debounce ?? {}), mode: "off" as const } };
      d.eventLog?.append("note", { stage: "debounce-bypass", chat: name, waitedMs: now - seenBatch.at }, { src: "policy" });
    } else if (!seenBatch || seenBatch.sig !== sigText) {
      this.#batchSig.set(name, { sig: sigText, at: now });
    }
    const directedGuess = [...unsent, ...fresh].some(
      (m) => m.from === "other" && mentionsMe(m.text, this.#cfg.policy.selfNames ?? []),
    );
    const conversationPre = this.#conversationState(name, read.messages, directedGuess);
    const topicMode = this.#briefingSettings().mode === "topic";
    // 有活跃话题 + 这一拍有别人的新消息，就算话题在继续（即使 LLM 命名刚刷新、lastAt 还没更新）
    const topicEngaged =
      this.#topicEngaged(name, now) ||
      (topicMode &&
        this.#d.world.loadTopics(name, 1).length > 0 &&
        [...unsent, ...fresh].some((m) => m.from === "other"));
    const decideCfg = topicEngaged && topicMode ? { ...policyCfg, maxPerHour: 0 } : policyCfg;
    const decision = decide({
      now,
      chat: d.world.chat(name),
      fresh,
      unsent,
      conversationActive: conversationPre.active || topicEngaged,
      config: decideCfg,
    });
    const conversation =
      decision.directed && !conversationPre.active ? { active: true, why: "directed" as const } : conversationPre;
    if (decision.reply) this.#batchSig.delete(name);
    this.#noteAttention(name, decision);
    d.eventLog?.append(
      "intent.decided",
      { chat: name, reply: decision.reply, reason: decision.reason, fresh: fresh.length, unsent: unsent.length, psource: "pc" },
      { src: "policy" },
    );

    if (!decision.reply) {
      // 沉默留痕（v6）
      this.#silence(name, decision.reason, [...unsent, ...fresh], { now });
      if (/合并窗口|防抖|冷却|静默|补发/.test(decision.reason)) {
        // 自己的消息永远不能留在欠账里：否则下一拍永远判「最后一条是我自己发的」，
        // 整个会话被堵死（2026-12-01 测试群甲被 @ 也不回，根因之一）。
        d.world.dropUnsent(name, (m) => m.from === "me");
        const queued = d.world.queueUnsent(
          name,
          fresh.filter((m) => m.from === "other"),
        );
        if (queued > 0) {
          d.eventLog?.append(
            "note",
            { stage: "unsent-queued", chat: name, added: queued, reason: decision.reason, via: "pc" },
            { src: "policy" },
          );
        }
      }
      // 不调查集：收藏要先进会话长按那条气泡，PC 分支根本没进过会话。
      // PC 分支没有进过会话，不需要 backToList
      return { acted: true, chat: name, replied: false, reason: decision.reason, ms: Date.now() - t0 };
    }

    // 6) 上下文格式与 OCR 分支一致：这一拍要处理的批次（unsent + fresh）最后 12 条
    const batchById = new Map<string, (typeof fresh)[number]>();
    for (const m of [...unsent, ...fresh]) batchById.set(m.id, m);
    let batchMsgs = [...batchById.values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt).slice(-12);
    {
      // 屏蔽词：这些消息不送模型（DeepSeek 会 400 INVALID_REQUEST）。全被滤掉就这一轮不接。
      const dropped = dropSensitive(batchMsgs);
      if (dropped.dropped > 0) {
        batchMsgs = dropped.kept;
        d.eventLog?.append("note", { chat: name, stage: "sensitive-drop", dropped: dropped.dropped }, { src: "policy" });
      }
      if (batchMsgs.length === 0) {
        return { acted: true, chat: name, replied: false, reason: "这轮都是屏蔽内容，不接", ms: Date.now() - t0 };
      }
    }
    // PC 快路径：批次消息本身只有文本，把 PC 读到的 localId/时间按「谁+内容」对回去，
    // 桥接就能用 localId 直接找缓存缩略图，不必走手机。
    const pcMeta = new Map<string, { localId: number; at: number }>();
    for (const m of read.messages) {
      if (m.localId) pcMeta.set(`${m.from}\u0000${m.text}`, { localId: m.localId, at: m.at });
    }
    const pcMemory = this.#recallText(
      name,
      read.messages.filter((m) => !looksSensitive(m.text)).map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.at,
      })),
    );
    // 旧账门：这一批最新一条别人说的话已经过了 staleAfterMin 就不回（被 @ 除外）。
    // 2026-12-03 真机：她隔 24 分钟回了「测试群乙是什么鬼，还有活动？」，群友早聊别的了。
    // 引用回复要长按定位气泡，手机端不稳，先不翻旧账。
    const staleAfterMin = this.#cfg.staleAfterMin ?? 0;
    const staleAfterMs = staleAfterMin > 0 ? staleAfterMin * 60_000 : 0;
    const newestOtherAt = Math.max(
      0,
      ...batchMsgs
        .filter((m) => m.from === "other")
        .map((m) => pcMeta.get(`${m.from}\u0000${m.text}`)?.at ?? 0),
    );
    // v6.1：旧消息不再直接拒——发送层会在超过 quoteAfterMs 时自动长按「引用」再回。
    // （2026-12-14 用户：接话间隔长时必须引用，不能凭空接一句。）
    if (staleAfterMs > 0 && !decision.directed && !conversation.active && !topicEngaged && newestOtherAt > 0 && Date.now() - newestOtherAt > staleAfterMs) {
      d.eventLog?.append(
        "note",
        { stage: "stale-will-quote", chat: name, ageMin: Math.round((Date.now() - newestOtherAt) / 60000) },
        { src: "policy" },
      );
    }

    // 话题门（v5.1）：同一话题、自己刚说过，就别每句都接；换个话题才重新开口。
    const topicDigest = summarizeTopic(
      batchMsgs.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })),
    );
    const chatNow = d.world.chat(name);
    const lastOwnAt = (chatNow.ownReplies ?? []).at(-1)?.at ?? 0;
    const prevKeywords = chatNow.topicKeywords ?? [];
    const overlap = topicDigest.keywords.filter((k) => prevKeywords.includes(k)).length;
    const sameTopic = chatNow.topicHash === topicDigest.hash || overlap >= 2;
    if (
      chatNow.kind === "group" &&
      !decision.directed &&
      !conversation.active &&
      !topicEngaged &&
      sameTopic &&
      lastOwnAt > 0 &&
      Date.now() - lastOwnAt < 8 * 60_000
    ) {
      d.eventLog?.append(
        "intent.skipped",
        { chat: name, reason: `还是「${topicDigest.keywords.slice(0, 3).join("/")}」，先听他们说`, via: "pc" },
        { src: "policy" },
      );
      this.#silence(name, "同一话题，先听", batchMsgs);
      return { acted: true, chat: name, replied: false, reason: "同一话题，先听", ms: Date.now() - t0 };
    }
    // 冷场门（2026-12-07 用户）：大家没怎么聊的时候别硬接，不是只靠时间冷却。
    // 依据最近 20 条的时间戳：15 分钟内别人说的话 <=2 条 = 冷场；自己占最近发言 40% 以上 = 自说自话。
    {
      const nowMs = Date.now();
      const recent = read.messages.filter((m) => m.at).slice(-20);
      const others15 = recent.filter((m) => m.from === "other" && nowMs - (m.at ?? 0) <= 15 * 60_000).length;
      const windowed = recent.filter((m) => nowMs - (m.at ?? 0) <= 15 * 60_000);
      const ownShare = windowed.length > 0 ? windowed.filter((m) => m.from === "me").length / windowed.length : 0;
      const ownLastAt = (d.world.chat(name).ownReplies ?? []).at(-1)?.at ?? 0;
      const lastMsgAt = recent.length ? Math.max(...recent.map((m) => m.at ?? 0)) : 0;
      const activeNow = lastMsgAt > 0 && nowMs - lastMsgAt < 10 * 60_000;
      const cold = others15 <= 2;
      const selfTalk = ownShare >= 0.4;
      if (!decision.directed && !conversation.active && !topicEngaged && activeNow && ((cold && nowMs - ownLastAt < 30 * 60_000) || selfTalk)) {
        d.eventLog?.append(
          "intent.skipped",
          { chat: name, stage: "quiet-group", reason: selfTalk ? "我说得太多了，先听" : "群里冷清，别硬接", via: "pc" },
          { src: "policy" },
        );
        this.#silence(name, selfTalk ? "发言占比过高，先听" : "群里冷清，不硬接", batchMsgs);
        return { acted: true, chat: name, replied: false, reason: selfTalk ? "发言占比过高，先听" : "群里冷清，不硬接", ms: Date.now() - t0 };
      }
    }
    const ownTexts = new Set(
      (d.world.chat(name).ownReplies ?? []).slice(-80).map((r) => String(r.text ?? "").trim()),
    );
    const lastOwn = (d.world.chat(name).ownReplies ?? []).at(-1)?.text;
    const briefingCfg = this.#briefingSettings();
    const groupNote = this.#groupMemoryText(name);
    const topicNote = this.#topicNote(name);
    const brainCtx: BrainContext = {
      chat: name,
      kind: d.world.chat(name).kind,
      needsJudgment: decision.needsJudgment,
      conversation: conversation.active ? "active" : "idle",
      ...(decision.directed ? { directed: true } : {}),
      ...(briefingCfg.enabled
        ? {
            briefing: true,
            briefingMode: briefingCfg.mode,
            ...(lastOwn ? { lastOwn } : {}),
            briefingGapMin: Math.max(1, Math.round(this.#briefingLimits(name, conversation.active).gapMs / 60_000)),
            newMessageCount: batchMsgs.length,
          }
        : {}),
      messages: batchMsgs.map((m) => {
        const meta = pcMeta.get(`${m.from}\u0000${m.text}`);
        return {
          from: m.from,
          text: m.text,
          ...(m.sender ? { sender: m.sender } : {}),
          ...(meta ? { localId: meta.localId, at: meta.at } : {}),
        };
      }),
      ...(pcHash ? { pcHash } : {}),
      ...(contextText ? { context: contextText } : {}),
      ...(pcMemory ? { memory: pcMemory } : {}),
      ...(d.world.chat(name).topic && !looksSensitive(d.world.chat(name).topic ?? "") ? { topic: d.world.chat(name).topic } : {}),
      ...(d.world.chat(name).wantToSay && !looksSensitive(d.world.chat(name).wantToSay ?? "") ? { wantToSay: d.world.chat(name).wantToSay } : {}),
      ...(slang.length ? { slang } : {}),
      ...(styleLearnText ? { styleLearn: styleLearnText } : {}),
      ...(topicDigest.keywords.length ? { topicKeywords: topicDigest.keywords } : {}),
      ...(groupNote ? { groupMemory: groupNote } : {}),
      ...(topicNote ? { topics: topicNote } : {}),
    };

    if (this.#cfg.handoff) {
      if (this.#d.pendingOpen?.(name)) {
        const queuedWhileOpen = d.world.queueUnsent(name, fresh.filter((m) => m.from === "other"));
        if (queuedWhileOpen > 0) {
          d.world.save();
          d.eventLog?.append("note", { stage: "unsent-queued-while-open", chat: name, added: queuedWhileOpen, via: "pc" }, { src: "handoff" });
        }
        d.eventLog?.append("note", { chat: name, skip: "pending-already-open", via: "pc" }, { src: "handoff" });
        return { acted: true, chat: name, replied: false, reason: "同一会话已有待办，等主模型先处理", ms: Date.now() - t0 };
      }
      // v6 Phase 1：一次简报 = 一次唤醒；没到间隔先攒着（PC 4 秒一拍，这里最容易叫太勤）
      const brief = this.#briefingGate(name, fresh, unsent, decision.directed === true, conversation.active, now);
      if (!brief.ok) {
        return {
          acted: true,
          chat: name,
          replied: false,
          reason: brief.reason,
          ms: Date.now() - t0,
        };
      }
      // 交接模式下引擎不发消息，所以"发送后抽记忆"不会走到；在挂待办前先抽一遍
      // （这一遍只能抽到别人的事实，我自己答应的事等 /pending/reply 成功后再补）。
      this.#extractMemory(
        name,
        read.messages.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}), at: m.at })),
      );
      // 不在 PC 分支收藏表情：收藏要先进会话长按那条气泡，而 PC 分支从没进过会话。
      const id = await this.#cfg.handoff(brainCtx);
      if (!id) {
        d.eventLog?.append("note", { chat: name, skip: "handoff-capped", via: "pc" }, { src: "handoff" });
        return { acted: true, chat: name, replied: false, reason: "群聊判断太频繁，这一轮不挂待办", ms: Date.now() - t0 };
      }
      d.world.patch(name, { topicHash: topicDigest.hash, topicKeywords: topicDigest.keywords });
      this.#markBriefing(name, now);
      d.world.save();
      d.eventLog?.append("intent.pending", { chat: name, id, reason: "交给主模型", via: "pc" }, { src: "handoff" });
      return { acted: true, chat: name, replied: false, reason: `已挂起等主模型（${id.slice(0, 8)}）`, ms: Date.now() - t0 };
    }

    let replyText: string;
    try {
      replyText = await d.brain.reply(brainCtx);
    } catch (err) {
      d.eventLog?.append("note", { stage: "brain", chat: name, error: (err as Error).message, via: "pc" }, { src: "brain" });
      return { acted: true, chat: name, replied: false, reason: `脑子出错：${(err as Error).message}`, ms: Date.now() - t0 };
    }

    if (replyText.trim() === "") {
      d.eventLog?.append("note", { stage: "brain", chat: name, skip: "empty-reply", via: "pc" }, { src: "brain" });
      return { acted: true, chat: name, replied: false, reason: "模型判断这句不用接", ms: Date.now() - t0 };
    }

    const text = replyText.slice(0, this.#cfg.policy.maxReplyChars ?? 200);

    // 7) 发：干跑/不发送模式只记账
    if (d.actuator.dryRun || this.#cfg.noSend) {
      d.eventLog?.append(
        "note",
        { stage: "send", dryRun: true, noSend: Boolean(this.#cfg.noSend), chat: name, text, via: "pc" },
        { src: "monitor" },
      );
      return { acted: true, chat: name, replied: false, reply: text, reason: `干跑/不发送：本想回「${text}」`, ms: Date.now() - t0 };
    }

    // 发还是走手机。用白名单里的规范名（name）而不是 PC 备注名：
    // 这个叫法是用户按手机上会话名配的，PC 备注偶尔和手机不同步；
    // 万一手机侧名字还有偏差，enterChat 自己会走搜索兜底。PC 名只留在事件里排错用。
    const result = await d.sendReply(text, name);
    if (!result.ok) {
      d.eventLog?.append("send.failed", { chat: name, pcName: summary.name, text, reason: result.reason ?? null, via: "pc" }, { src: "monitor" });
      return { acted: true, chat: name, replied: false, reason: `没发出去：${result.reason ?? "未知原因"}`, ms: Date.now() - t0 };
    }

    const lastOther = [...fresh, ...unsent].reverse().find((m) => m.from === "other");
    // 不调 #maybeCollect：收藏表情要进会话长按气泡，PC 分支没进过会话；
    // 真机 2026-11-28 记一笔，别让后来人「顺手补上」又把设备锁抢了。
    d.world.markReplied(name, lastOther?.id, Date.now(), text);
    d.world.takeUnsent(name);
    d.world.patch(name, { cooldownUntil: Date.now() + this.#cfg.perChatCooldownMs });
    d.world.save();
    d.eventLog?.append("send.succeeded", { chat: name, pcName: summary.name, text, via: "pc" }, { src: "monitor" });
    this.#extractMemory(
      name,
      read.messages.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}), at: m.at })),
    );

    return { acted: true, chat: name, replied: true, reply: text, reason: "已回复", ms: Date.now() - t0 };
  }

  /**
   * 主动搭话的「机会」：记忆里那些还开着、又有点旧的话题（答应过的事 / 没答的问题）。
   * 只读、不触发发送；由主模型决定要不要用 wechat_say 接上。
   */
  opportunities(minAgeMs = 2 * 60 * 60 * 1000, limit = 5, now = Date.now()): Array<{
    chat: string;
    topic: string;
    kind: "promise" | "question";
    text: string;
    lastAt: number;
    ageHours: number;
  }> {
    if (!this.#memory) return [];
    const chats = Object.keys(this.#d.world.snapshot().chats ?? {});
    const out: Array<{ chat: string; topic: string; kind: "promise" | "question"; text: string; lastAt: number; ageHours: number }> = [];
    for (const chat of chats) {
      const mem = this.#memory.load(chat);
      for (const t of mem.threads) {
        if (t.status !== "open") continue;
        if (now - t.lastAt < minAgeMs) continue;
        if (t.promise) {
          out.push({ chat, topic: t.topic, kind: "promise", text: t.promise, lastAt: t.lastAt, ageHours: Math.round((now - t.lastAt) / 3_600_000) });
        } else if (t.pendingQuestion) {
          out.push({ chat, topic: t.topic, kind: "question", text: t.pendingQuestion.text, lastAt: t.lastAt, ageHours: Math.round((now - t.lastAt) / 3_600_000) });
        }
      }
    }
    return out.sort((a, b) => b.lastAt - a.lastAt).slice(0, limit);
  }

  /**
   * 主模型主动记一条记忆（wechat_note）。
   * **事实必须带原话**：quote 必须能在最近的消息里找到，否则丢弃 —— 这是防"把比喻当事实"。
   * 话题/摘要不校验原文（它本来就是对这一段的概括），但只写一句，不存推理链。
   */
  noteMemory(
    chat: string,
    payload: {
      topic?: string;
      summary?: string;
      participants?: string[];
      facts?: Array<{ subject?: string; key?: string; value?: string; quote?: string; confidence?: number; kind?: string }>;
    },
  ): { ok: boolean; facts: number; dropped: number } {
    const name = String(chat ?? "").trim();
    if (!this.#memory || !name) return { ok: false, facts: 0, dropped: 0 };
    const recent = (this.#d.world.chat(name)?.seen ?? []).slice(-80).map((m) => m.text);
    const now = Date.now();
    let dropped = 0;
    const facts: import("../memory/store.ts").Fact[] = [];
    for (const f of payload?.facts ?? []) {
      const subject = String(f?.subject ?? "").trim();
      const key = String(f?.key ?? "").trim();
      const value = String(f?.value ?? "").trim();
      const quote = String(f?.quote ?? "").trim();
      if (!subject || !key || !value) {
        dropped++;
        continue;
      }
      if (!quote || !recent.some((t) => t.includes(quote))) {
        dropped++;
        continue;
      }
      facts.push({
        subject,
        key,
        value,
        kind: f?.kind === "state" || f?.kind === "event" || f?.kind === "relation" ? f.kind : "trait",
        validFrom: now,
        confidence: Math.max(0.7, Math.min(1, Number(f?.confidence) || 0.8)),
        evidence: { chat: name, at: now, quote: quote.slice(0, 160) },
      });
    }
    const added = facts.length > 0 ? this.#memory.addFacts(name, facts) : 0;
    const topic = String(payload?.topic ?? "").trim();
    const summary = String(payload?.summary ?? "").trim();
    if (topic) {
      this.#memory.upsertThread(name, {
        topic: topic.slice(0, 30),
        ...(summary ? { summary: summary.slice(0, 160) } : {}),
        ...(payload.participants?.length ? { participants: payload.participants.slice(0, 8) } : {}),
        startedAt: now,
        lastAt: now,
        status: "open",
      });
    }
    this.#mirrorMemories(
      name,
      facts,
      topic ? [{ topic: topic.slice(0, 30), ...(summary ? { summary } : {}), status: "open" }] : [],
    );
    if (added > 0 || topic) {
      this.#memory.save(name);
      this.#d.eventLog?.append("note", { stage: "memory-note", chat: name, facts: added, dropped, topic: topic || null }, { src: "memory" });
    }
    return { ok: true, facts: added, dropped };
  }

  /** 交接回复真正发出去之后调用：把我这次说的话也过一遍（承诺、自我状态）。 */
  noteSent(chat: string, text: string): void {
    const t = String(text ?? "").trim();
    if (!t) return;
    this.#extractMemory(String(chat ?? ""), [{ from: "me", text: t, at: Date.now() }]);
  }

  /** 记忆面板/工具用：看这个会话里存了什么。只读。 */
  memoryOf(chat: string): {
    ok: boolean;
    facts: Array<{ subject: string; key: string; value: string; kind: string; validFrom: number; invalidAt?: number }>;
    threads: Array<{
      topic: string;
      status: string;
      promise?: string;
      question?: string;
      summary?: string;
      participants?: string[];
      lastAt: number;
    }>;
    diary: Array<{ date: string; text: string }>;
  } {
    if (!this.#memory) return { ok: false, facts: [], threads: [], diary: [] };
    const mem = this.#memory.load(String(chat ?? ""));
    return {
      ok: true,
      facts: mem.facts.map((f) => ({
        subject: f.subject,
        key: f.key,
        value: f.value,
        kind: f.kind,
        validFrom: f.validFrom,
        ...(f.invalidAt ? { invalidAt: f.invalidAt } : {}),
      })),
      threads: mem.threads.map((t) => ({
        topic: t.topic,
        status: t.status,
        lastAt: t.lastAt,
        ...(t.summary ? { summary: t.summary } : {}),
        ...(t.participants?.length ? { participants: t.participants } : {}),
        ...(t.promise ? { promise: t.promise } : {}),
        ...(t.pendingQuestion ? { question: t.pendingQuestion.text } : {}),
      })),
      diary: mem.diary.map((d) => ({ date: d.date, text: d.text })),
    };
  }

  /** 每天第一次 tick 后做一次巩固（默认凌晨 4 点之后）。 */
  #maybeDream(now: number): void {
    if (!this.#memory) return;
    const day = new Date(now).toISOString().slice(0, 10);
    const hour = new Date(now).getHours();
    if (hour < (this.#cfg.memory?.dreamHour ?? 4)) return;
    if (this.#lastDreamDay === day) return;
    this.#lastDreamDay = day;
    try {
      const chats = Object.keys(this.#d.world.snapshot().chats ?? {});
      const res = dreamAll(this.#memory, chats, now);
      this.#d.eventLog?.append("note", { stage: "memory-dream", ...res }, { src: "memory" });
    } catch {
      // 巩固失败不影响聊天
    }
  }

  /** 每 10 分钟从 PC 历史里重建一次这个群的「接话实录 + 画像」。 */
  async #styleLibrary(summary: PcChatSummary): Promise<{ pairs: StylePair[]; profile: StyleProfile | null }> {
    const cfg = this.#cfg.styleLearn;
    const empty = { pairs: [], profile: null };
    if (!cfg?.enabled || !this.#d.pc) return empty;
    const key = summary.id || summary.name;
    const hit = this.#styleCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < (cfg.refreshMs ?? 10 * 60_000)) return hit;
    try {
      const read = await this.#d.pc.readChat(
        { id: summary.id, name: summary.name, ...(summary.table ? { table: summary.table } : {}), ...(summary.db ? { db: summary.db } : {}) },
        300,
      );
      const msgs = read.messages.map((m) => ({
        from: m.from,
        text: m.text,
        ...(m.sender ? { sender: m.sender } : {}),
        at: m.at,
      }));
      const pairs = buildPairs(msgs, { max: 300 });
      const profile = buildProfile(msgs, pairs);
      const value = { at: now, pairs, profile };
      this.#styleCache.set(key, value);
      return value;
    } catch {
      return hit ?? empty;
    }
  }

  /**
   * 主动搭话：把「旧话题 + 群里静了一阵」变成一个机会，交给主模型决定说不说。
   * 只挂待办、不直接发；模型用 wechat_say 发，引擎侧还有限额。
   */
  async #maybeProactive(now: number): Promise<TickResult | null> {
    const cfg = this.#cfg.proactive;
    if (!cfg?.enabled || !this.#cfg.handoff || !this.#memory) return null;
    const hour = new Date(now).getHours();
    const [from, to] = cfg.hours ?? [9, 23];
    if (from <= to ? hour < from || hour >= to : hour < from && hour >= to) return null;

    const minIdle = cfg.minIdleMs ?? 30 * 60_000;
    const minGap = cfg.minGapMs ?? 90 * 60_000;
    const maxPerDay = cfg.maxPerDay ?? 4;
    const today = new Date(now).toISOString().slice(0, 10);
    const wl = this.#cfg.policy.whitelist ?? [];
    const chats = this.#d.world.snapshot().chats ?? {};

    for (const opp of this.opportunities(minIdle, 5, now)) {
      const state = chats[opp.chat];
      if (!state) continue;
      if (cfg.chats?.length && !cfg.chats.includes(opp.chat)) continue;
      if (wl.length > 0 && !wl.some((n) => n === opp.chat || n.includes(opp.chat))) continue;
      if (now - (state.lastSeenAt ?? 0) < minIdle) continue;
      if (now - (state.proactiveAt ?? 0) < minGap) continue;
      const count = state.proactiveDay === today ? state.proactiveCount ?? 0 : 0;
      if (count >= maxPerDay) continue;
      if (this.#d.pendingOpen?.(opp.chat)) continue;

      const id = await this.#cfg.handoff({
        chat: opp.chat,
        kind: state.kind,
        needsJudgment: false,
        messages: [],
        proactive: true,
        memory: opp.kind === "promise" ? `你答应过「${opp.text}」（${opp.ageHours} 小时前）` : `${opp.topic}：你还欠一句回答「${opp.text}」`,
      });
      if (!id) continue;
      this.#d.world.patch(opp.chat, {
        proactiveAt: now,
        proactiveDay: today,
        proactiveCount: count + 1,
        // 主动搭话也算一次简报：别刚主动说完，回复简报又立刻叫醒一次
        ...(this.#briefingSettings().enabled ? { lastBriefingAt: now } : {}),
      });
      this.#d.eventLog?.append(
        "proactive.pending",
        { chat: opp.chat, kind: opp.kind, topic: opp.topic, ageHours: opp.ageHours, id },
        { src: "proactive" },
      );
      return { acted: true, chat: opp.chat, replied: false, reason: `主动搭话已挂起（${opp.topic}）`, ms: 0 };
    }
    return null;
  }

  /** 取一撮记忆（事实 + 活着的话题线），渲染成短文本。 */
  #recallText(
    name: string,
    messages: Array<{ from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): string {
    if (!this.#memory) return "";
    const store = this.#memory;
    const mem = store.load(name);
    store.closeStaleThreads(name, Date.now());
    const speakers = [...new Set(messages.filter((m) => m.from === "other" && m.sender).map((m) => String(m.sender)))];
    const view = recallMemory(
      mem,
      { text: messages.slice(-15).map((m) => m.text).join("\n"), speakers, now: Date.now() },
      {
        ...(this.#cfg.memory?.maxFacts !== undefined ? { maxFacts: this.#cfg.memory.maxFacts } : {}),
        ...(this.#cfg.memory?.maxChars !== undefined ? { maxChars: this.#cfg.memory.maxChars } : {}),
      },
    );
    return view.text;
  }

  /** 发送成功后按规则抽一次（纯 CPU，不阻塞；同一会话单飞）。 */
  /** v6 Phase 0.2：把自动抽取/手动写入的记忆镜像进 DB（JSON 仍是行为真源）。 */
  #mirrorMemories(
    name: string,
    facts: Array<{
      subject: string;
      key: string;
      value: string;
      kind?: string;
      confidence?: number;
      evidence?: { quote?: string };
    }>,
    threads: Array<{
      topic: string;
      summary?: string;
      promise?: string;
      pendingQuestion?: { by: string; text: string };
      status?: string;
    }> = [],
  ): void {
    if (!this.#d.world.dbEnabled) return;
    const at = Date.now();
    for (const f of facts) {
      this.#d.world.recordMemory({
        chatId: name,
        kind: String(f.kind ?? "fact"),
        subject: f.subject,
        key: f.key,
        value: f.value,
        ...(f.evidence?.quote ? { quote: String(f.evidence.quote) } : {}),
        ...(typeof f.confidence === "number" ? { confidence: f.confidence } : {}),
        updatedAt: at,
      });
    }
    for (const t of threads) {
      const value = [
        t.summary ?? "",
        t.promise ? `答应：${t.promise}` : "",
        t.pendingQuestion ? `没答：${t.pendingQuestion.by}「${t.pendingQuestion.text}」` : "",
      ]
        .filter(Boolean)
        .join("；");
      this.#d.world.recordMemory({
        chatId: name,
        kind: "thread",
        subject: t.topic,
        key: t.status ?? "open",
        value,
        confidence: 1,
        updatedAt: at,
      });
    }
  }

  #extractMemory(
    name: string,
    messages: Array<{ from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): void {
    if (!this.#memory || this.#extracting.has(name)) return;
    this.#extracting.add(name);
    try {
      const res = this.#extractor.extract(messages.slice(-40), {
        chat: name,
        now: Date.now(),
        selfNames: this.#cfg.policy.selfNames ?? [],
      });
      if (res.facts.length > 0) this.#memory.addFacts(name, res.facts);
      for (const t of res.threads) this.#memory.upsertThread(name, t);
      this.#mirrorMemories(name, res.facts, res.threads);
      if (res.facts.length > 0 || res.threads.length > 0) {
        this.#memory.save(name);
        this.#d.eventLog?.append(
          "note",
          { stage: "memory-extract", chat: name, facts: res.facts.length, threads: res.threads.length },
          { src: "memory" },
        );
      }
    } finally {
      this.#extracting.delete(name);
    }
    void this.#extractSemantics(name, messages);
  }

  /**
   * 语义抽取（异步、fire-and-forget）：让模型写「这一段在聊什么」，事实仍要过原话校验。
   * 失败静默 —— 记忆不能拖垮聊天。
   */
  async #extractSemantics(
    name: string,
    messages: Array<{ from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): Promise<void> {
    const llm = this.#cfg.memory?.llm;
    if (!this.#memory || !llm?.enabled || this.#semantic.has(name)) return;
    this.#semantic.add(name);
    try {
      const apiKey = llm.apiKey || process.env.DASHSCOPE_API_KEY || process.env.BAILIAN_API_KEY || readKeyFile(llm.apiKeyFile);
      const res = await extractSemantic(messages, name, {
        baseUrl: llm.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: llm.model ?? "qwen-plus",
        ...(apiKey ? { apiKey } : {}),
        ...(llm.timeoutMs ? { timeoutMs: llm.timeoutMs } : {}),
      });
      if (res.facts.length > 0) this.#memory.addFacts(name, res.facts);
      for (const t of res.topics) this.#memory.upsertThread(name, t);
      this.#mirrorMemories(name, res.facts, res.topics);
      if (res.facts.length || res.topics.length) {
        this.#memory.save(name);
        this.#d.eventLog?.append(
          "note",
          { stage: "memory-semantic", chat: name, facts: res.facts.length, topics: res.topics.length, dropped: res.dropped, model: llm.model ?? "" },
          { src: "memory" },
        );
      }
    } catch {
      // 静默：模型/网络问题不影响聊天
    } finally {
      this.#semantic.delete(name);
    }
  }

  /**
   * 「翻旧账」：给主模型一个工具，按关键词回忆这个会话里的事实/话题/旧消息。
   * 只读，不发消息；结果条数有硬顶。
   */
  recall(chat: string, query = ""): {
    ok: boolean;
    facts: Array<{ subject: string; key: string; value: string }>;
    threads: Array<{ topic: string; promise?: string; question?: string }>;
    history: Array<{ at: number; who: string; text: string }>;
  } {
    const name = String(chat ?? "");
    const q = String(query ?? "");
    const facts: Array<{ subject: string; key: string; value: string }> = [];
    const threads: Array<{ topic: string; promise?: string; question?: string }> = [];
    if (this.#memory) {
      const mem = this.#memory.load(name);
      const view = recallMemory(mem, { text: q || name, now: Date.now() }, { maxFacts: 8, maxThreads: 5 });
      for (const f of view.facts) facts.push({ subject: f.subject, key: f.key, value: f.value });
      for (const t of view.threads) {
        threads.push({
          topic: t.topic,
          ...(t.promise ? { promise: t.promise } : {}),
          ...(t.pendingQuestion ? { question: t.pendingQuestion.text } : {}),
        });
      }
    }
    const seen = this.#d.world.chat(name)?.seen ?? [];
    const qt = q.trim();
    const history = seen
      .filter((m) => (qt ? m.text.includes(qt) : true))
      .slice(-8)
      .map((m) => ({
        at: m.lastSeenAt ?? m.firstSeenAt,
        who: m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方",
        text: m.text,
      }));
    return { ok: true, facts, threads, history };
  }

  /**
   * 注意力预算的加减（v4.1）：看了就扣，预算用完、这一轮不看就慢慢回。
   * 开关关着时**一行都不写**，世界模型保持原样。
   */
  #noteAttention(name: string, decision: { reply: boolean; attentionSkip?: boolean }): void {
    if (!this.#cfg.policy.attention?.enabled) return;
    const decay = this.#cfg.policy.attention.decay ?? 1 / 16;
    const talkValue = this.#cfg.policy.attention?.talkValue ?? 1;
    if (decision.reply) this.#d.world.spendBudget(name, decay);
    else if (decision.attentionSkip) this.#d.world.restBudget(name, this.#cfg.policy.attention?.restRounds ?? 16, talkValue);
  }

  /**
   * v6 Phase 0.4：沉默也要留痕。引擎层拒绝（同一话题/冷场/发言占比/冷却…）写
   * `silences(stage=engine_gate)`；触发消息的 id 与时间窗一起存，后面补 outcome 用。
   *
   * 幂等由 World.addSilence 的 5 分钟桶负责：4 秒一拍时同一批消息、同一个原因只落一条。
   * 没开 DB 时这是空操作（返回 null），v5 行为不变。
   */
  #silence(
    name: string,
    reason: string,
    trigger: Array<{ id?: string; at?: number; firstSeenAt?: number }> = [],
    opts: { stage?: "engine_gate" | "model_skip"; thought?: string; now?: number } = {},
  ): void {
    const now = opts.now ?? Date.now();
    const stage = opts.stage ?? "engine_gate";
    const ids = trigger
      .map((m) => (typeof m.id === "string" ? m.id : ""))
      .filter(Boolean)
      .slice(-20);
    // 没有任何消息在等的拒绝（「没有新消息」「上一轮还没跑完」）不是「沉默」，不记
    if (stage === "engine_gate" && ids.length === 0) return;
    const times = trigger
      .map((m) => Number(m.at ?? m.firstSeenAt ?? 0))
      .filter((n) => Number.isFinite(n) && n > 0);
    const id = this.#d.world.addSilence({
      chat: name,
      stage,
      ruleReason: stage === "engine_gate" ? reason : undefined,
      thought: stage === "model_skip" ? String(opts.thought ?? reason) : undefined,
      triggerMsgIds: ids,
      windowStart: times.length > 0 ? Math.min(...times) : now,
      windowEnd: now,
      createdAt: now,
    });
    if (id) {
      this.#d.eventLog?.append(
        "note",
        { stage: "silence", chat: name, kind: stage, reason: reason.slice(0, 80), triggers: ids.length },
        { src: "policy" },
      );
    }
  }

  // ---------------------------------------------------------------------------
  // v6 Phase 1：低频简报
  // ---------------------------------------------------------------------------

  /** 简报设置（默认开；关掉 = v5 的「每批一个待办」）。 */
  #briefingSettings(): {
    enabled: boolean;
    mode: "topic" | "interval";
    settleMs: number;
    followUpMs: number;
    minGapMs: number;
    dmMinGapMs: number;
    minNewMessages: number;
    dmMinNewMessages: number;
    maxPerHour: number;
    dmMaxPerHour: number;
    directedBypass: boolean;
    activeWindowMs: number;
    activeGapMs: number;
    activeMinNewMessages: number;
    activeMaxPerHour: number;
  } {
    const b = this.#cfg.briefing;
    return {
      enabled: b?.enabled !== false,
      mode: b?.mode === "interval" ? "interval" : "topic",
      settleMs: Math.max(0, Number(b?.settleMs ?? 20_000)),
      followUpMs: Math.max(60_000, Number(b?.followUpMs ?? 10 * 60_000)),
      minGapMs: Math.max(0, Number(b?.minGapMs ?? 10 * 60_000)),
      dmMinGapMs: Math.max(0, Number(b?.dmMinGapMs ?? 3 * 60_000)),
      minNewMessages: Math.max(1, Math.floor(Number(b?.minNewMessages ?? 3))),
      dmMinNewMessages: Math.max(1, Math.floor(Number(b?.dmMinNewMessages ?? 1))),
      maxPerHour: Math.max(1, Math.floor(Number(b?.maxPerHour ?? 4))),
      dmMaxPerHour: Math.max(1, Math.floor(Number(b?.dmMaxPerHour ?? 8))),
      directedBypass: b?.directedBypass !== false,
      activeWindowMs: Math.max(0, Number(b?.activeWindowMs ?? 10 * 60_000)),
      activeGapMs: Math.max(0, Number(b?.activeGapMs ?? 45_000)),
      activeMinNewMessages: Math.max(1, Math.floor(Number(b?.activeMinNewMessages ?? 1))),
      activeMaxPerHour: Math.max(1, Math.floor(Number(b?.activeMaxPerHour ?? 10))),
    };
  }

  /** 这个会话该用哪档简报限制：对话态 / 围观态、群聊 / 私聊分开。 */
  #briefingLimits(name: string, active: boolean): { gapMs: number; minNew: number; maxPerHour: number } {
    const b = this.#briefingSettings();
    if (active) {
      return { gapMs: b.activeGapMs, minNew: b.activeMinNewMessages, maxPerHour: b.activeMaxPerHour };
    }
    return this.#d.world.chat(name).kind === "group"
      ? { gapMs: b.minGapMs, minNew: b.minNewMessages, maxPerHour: b.maxPerHour }
      : { gapMs: b.dmMinGapMs, minNew: b.dmMinNewMessages, maxPerHour: b.dmMaxPerHour };
  }

  /**
   * v6.1 对话态判断：这一拍是「接着她的话聊」还是「围观群聊」。
   *
   * active 的条件（保守，避免把群里的热闹当成在跟她聊）：
   *  - 私聊：对方在等回答；
   *  - 群聊：这一批里有 @/叫名字/引用她的话；或者她 5 分钟内说过话，之后有人
   *    引用她/@她/回了她的问题。
   * 其余都算 idle：群里闲聊，默认不说。
   */
  #conversationState(
    name: string,
    recent: Array<{ from: string; text: string; sender?: string; at?: number; firstSeenAt?: number }>,
    directed: boolean,
  ): { active: boolean; why: "dm" | "directed" | "reply-to-me" | "same-partner" | "topic-continuation" | "answer-my-question" | "idle" } {
    const chat = this.#d.world.chat(name);
    if (chat.kind !== "group") return { active: true, why: "dm" };
    if (directed) return { active: true, why: "directed" };

    const cfg = this.#briefingSettings();
    const lastOwn = (chat.ownReplies ?? []).at(-1);
    if (!lastOwn || Date.now() - lastOwn.at > cfg.activeWindowMs) return { active: false, why: "idle" };

    const after = (recent ?? [])
      .filter((m) => {
        const t = Number(m.at ?? m.firstSeenAt ?? 0);
        return t > lastOwn.at && m.from === "other";
      })
      .sort((a, b) => Number(a.at ?? a.firstSeenAt ?? 0) - Number(b.at ?? b.firstSeenAt ?? 0));
    if (after.length === 0) return { active: false, why: "idle" };

    // 同一群友在她说完后 2 分钟内接着说（没引用/@ 也算）——这是最常见的一来一回。
    // 只认「她说话前最后一个跟她说话的人」，避免把群里的热闹都算成在跟她聊。
    const lastBefore = [...(recent ?? [])]
      .filter((m) => {
        const t = Number(m.at ?? m.firstSeenAt ?? 0);
        return t <= lastOwn.at && m.from === "other" && m.sender;
      })
      .sort((a, b) => Number(a.at ?? a.firstSeenAt ?? 0) - Number(b.at ?? b.firstSeenAt ?? 0))
      .at(-1);
    const firstAfter = after[0];
    if (lastBefore?.sender && firstAfter && String(firstAfter.sender ?? "") === String(lastBefore.sender)) {
      const gap = Number(firstAfter.at ?? firstAfter.firstSeenAt ?? 0) - lastOwn.at;
      if (gap >= 0 && gap <= cfg.activeWindowMs) return { active: true, why: "same-partner" };
    }

    // 换人但还在同一个话题上（关键词重合 >=2）也算对话在继续，避免「换个人接话就听不懂了」
    const before = [...(recent ?? [])]
      .filter((m) => Number(m.at ?? m.firstSeenAt ?? 0) <= lastOwn.at)
      .slice(-6);
    const beforeDigest = summarizeTopic(before.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })));
    const afterDigest = summarizeTopic(after.slice(0, 6).map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })));
    const overlap = afterDigest.keywords.filter((k) => beforeDigest.keywords.includes(k)).length;
    if (overlap >= 2) return { active: true, why: "topic-continuation" };

    const selfNames = (this.#cfg.policy.selfNames ?? []).filter(Boolean);
    const names = [...selfNames, "我"];
    const replyToMe = after.some((m) => {
      if (mentionsMe(m.text, selfNames)) return true;
      const q = /\[引用\s*([^：:\]]*)[：:]/.exec(String(m.text ?? ""));
      return Boolean(q && names.some((n) => String(q[1] ?? "").includes(n)));
    });
    if (replyToMe) return { active: true, why: "reply-to-me" };

    const own = String(lastOwn.text ?? "").trim();
    if (/[?？]\s*$/.test(own) || /^(在吗|在不在|怎么样|咋样|如何|为什么|为啥|谁|什么|多少|行不行|好不好)/.test(own)) {
      return { active: true, why: "answer-my-question" };
    }
    return { active: false, why: "idle" };
  }

  /** 这一波先攒着：消息一条都不丢，只在真的新增时落盘/记事件。 */
  #holdBriefing(
    name: string,
    fresh: SeenMessage[],
    unsent: SeenMessage[],
    now: number,
    reason: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.#d.world.dropUnsent(name, (m) => m.from === "me");
    const before = this.#d.world.peekUnsent(name).length;
    const after = this.#d.world.queueUnsent(name, fresh.filter((m) => m.from === "other"));
    const added = Math.max(0, after - before);
    if (added > 0) {
      this.#d.world.save();
      this.#d.eventLog?.append(
        "note",
        { stage: "briefing-wait", chat: name, added, reason, ...extra },
        { src: "policy" },
      );
    }
    this.#silence(name, reason, [...unsent, ...fresh], { now });
  }

  /**
   * 简报闸：一次简报 = 一次唤醒，但「有新消息」不等于「该说话」。
   *
   * 四道闸（群聊/私聊分别取值）：
   *  1. 每小时上限（maxPerHour）：被点名也算在内，防热群刷屏；
   *  2. 两次简报最小间隔（minGapMs）；
   *  3. 至少攒够 N 条别人的新消息（minNewMessages）—— 一句话不值得叫醒一次；
   *  4. 被点名可跳过 2/3（directedBypass），但仍受 1 约束。
   *
   * 不放行时把消息攒进欠账，记一条 engine_gate 沉默，下一拍继续攒。
   */
  #briefingGate(
    name: string,
    fresh: SeenMessage[],
    unsent: SeenMessage[],
    directed: boolean,
    active: boolean,
    now: number,
  ): { ok: true } | { ok: false; reason: string } {
    const b = this.#briefingSettings();
    if (!b.enabled) return { ok: true };
    const limits = this.#briefingLimits(name, active);
    const chat = this.#d.world.chat(name);

    // v6.1 话题模式：不再按「10 分钟 / 每小时 4 次」卡；看话题有没有新进展。
    if (b.mode === "topic" && this.#cfg.topics?.enabled !== false && this.#d.world.dbEnabled) {
      const topics = this.#d.world.loadTopics(name, 8) as unknown as TopicCard[];
      if (topics.length > 0) {
        const lastBrief = chat.lastBriefingAt ?? 0;
        const cooldown = this.#cfg.topics?.topicCooldownMs ?? 3 * 60_000;
        const pendingOthers = [...unsent, ...fresh].filter((m) => m && m.from === "other");
        const followUpDue = topics.some(
          (t) =>
            t.status === "active" &&
            Number(t.followUpAt ?? 0) > 0 &&
            Number(t.followUpAt ?? 0) <= now &&
            Number(t.lastSelfAt ?? 0) >= Number(t.lastAt ?? 0) &&
            Number(t.lastBriefedAt ?? 0) < Number(t.followUpAt ?? 0) &&
            // 有人已经回了，就不算「没人接」
            !pendingOthers.some((m) => Number(m.firstSeenAt ?? 0) > Number(t.lastSelfAt ?? 0)),
        );
        // v6.1：同一个话题刚叫过就隔一会儿；不能每来一条消息都接。
        // 新话题/被点名/她开的话题到点补话不受这个冷却限制。
        const freshTopic = topics.some(
          (t) =>
            t.status === "active" &&
            Number(t.lastAt ?? 0) > lastBrief &&
            (!t.lastBriefedAt || now - Number(t.lastBriefedAt) >= cooldown),
        );
        if (!directed && !followUpDue && !freshTopic) {
          return { ok: false, reason: "同一话题刚叫过，先听（没新话题/没被点名）" };
        }
        if (!directed && lastBrief > 0 && now - lastBrief < b.settleMs) {
          return { ok: false, reason: `消息刚进来，等 ${Math.ceil((b.settleMs - (now - lastBrief)) / 1000)}s 再落定` };
        }
        return { ok: true };
      }
    }

    // 1) 每小时上限：包括被点名。热群里连回 8 句就是这么来的。
    const times = (chat.briefingTimes ?? []).filter((t) => now - t < 60 * 60_000);
    if (times.length >= limits.maxPerHour) {
      const reason = `这一小时简报次数到上限（${limits.maxPerHour} 次），先听`;
      this.#holdBriefing(name, fresh, unsent, now, reason, { kind: "budget", maxPerHour: limits.maxPerHour });
      return { ok: false, reason };
    }

    // 2/3) 被点名：跳过间隔与条数（但上限已经过）
    if (directed && b.directedBypass) return { ok: true };

    // 3) unsent + fresh 里别人的消息（按 id 去重）
    const byId = new Map<string, SeenMessage>();
    for (const m of [...unsent, ...fresh]) if (m && m.from === "other" && m.id) byId.set(m.id, m);
    const have = byId.size;
    if (have === 0) {
      this.#holdBriefing(name, fresh, unsent, now, "没有新消息", { kind: "empty" });
      return { ok: false, reason: "没有新消息" };
    }

    // 4) 间隔：到了间隔，**哪怕只有 1 条**也放行（否则零散消息永远凑不满 minNew，
    //    会一直卡到「别人都不说了」也不叫醒主模型）。minNew 只在间隔没到时做「要不要攒着」的判断。
    const last = chat.lastBriefingAt ?? 0;
    const since = now - last;
    const gapOk = last === 0 || since >= limits.gapMs;
    if (gapOk) return { ok: true };

    const remainingMs = limits.gapMs - since;
    const gapMin = Math.max(1, Math.round(limits.gapMs / 60_000));
    const reason =
      have >= limits.minNew
        ? `距上次简报不足 ${gapMin} 分钟（还差 ${Math.ceil(remainingMs / 1000)}s），先攒着`
        : `新消息还没攒够（${have}/${limits.minNew} 条），且距上次简报不足 ${gapMin} 分钟，先攒着`;
    this.#holdBriefing(name, fresh, unsent, now, reason, {
      kind: have >= limits.minNew ? "gap" : "messages",
      remainingMs,
      gapMs: limits.gapMs,
      have,
      need: limits.minNew,
      directed,
    });
    return { ok: false, reason };
  }

  /** 一次简报发出去了（挂上待办）：记下时间与这一小时的简报次数。 */
  #markBriefing(name: string, now = Date.now()): void {
    if (!this.#briefingSettings().enabled) return;
    const chat = this.#d.world.chat(name);
    const times = [...(chat.briefingTimes ?? []), now].filter((t) => now - t < 60 * 60_000).slice(-56);
    this.#d.world.patch(name, { lastBriefingAt: now, briefingTimes: times });
    this.#d.world.save();
    if (this.#briefingSettings().mode === "topic") this.#d.world.markTopicsBriefed(name, now);
  }

  // ---------------------------------------------------------------------------
  // v6 Phase 2：群体记忆
  // ---------------------------------------------------------------------------

  /** 取这个群的近况文本（给简报当背景）；没有 / 太旧 / 没启用时返回 undefined。 */
  #groupMemoryText(name: string): string | undefined {
    if (!this.#groupMem) return undefined;
    const cfg = this.#cfg.groupMemory ?? {};
    if (cfg.chats?.length && !cfg.chats.some((n) => sameChatName(n, name))) return undefined;
    const gm = this.#groupMem.load(name);
    if (!gm.updatedAt) return undefined;
    // 一份记忆最多当 1 小时背景（或 4 个刷新周期，取大者）；太旧的不如不给
    const freshMs = Math.max((cfg.refreshMs ?? 15 * 60_000) * 4, 60 * 60_000);
    if (Date.now() - gm.updatedAt > freshMs) return undefined;
    return renderGroupMemory(gm) || undefined;
  }

  /**
   * 到点（15 分钟）或话题切换时，用模型整理一份群体记忆。
   * fire-and-forget：不阻塞 tick；失败静默；同一会话单飞。
   */
  #maybeGroupMemory(
    name: string,
    messages: Array<{ from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): void {
    const cfg = this.#cfg.groupMemory;
    if (!cfg?.enabled || !this.#groupMem || this.#groupBusy.has(name)) return;
    if (cfg.chats?.length && !cfg.chats.some((n) => sameChatName(n, name))) return;
    const recent = (messages ?? [])
      .filter((m) => m && String(m.text ?? "").trim())
      .slice(-(cfg.maxMessages ?? 80))
      .map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}), ...(m.at ? { at: m.at } : {}) }));
    // 太少不值得打一次模型
    if (recent.length < 6) return;

    const digest = summarizeTopic(recent.map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}) })));
    const refreshMs = cfg.refreshMs ?? 15 * 60_000;
    const current = this.#groupMem.load(name);
    if (!shouldRefreshGroupMemory(current, digest.hash, Date.now(), refreshMs, cfg.onTopicSwitch !== false)) return;

    const store = this.#groupMem;
    const llm = this.#cfg.memory?.llm;
    const apiKey =
      cfg.apiKey || process.env.DASHSCOPE_API_KEY || process.env.BAILIAN_API_KEY || readKeyFile(cfg.apiKeyFile ?? llm?.apiKeyFile);
    const timeoutMs = cfg.timeoutMs ?? llm?.timeoutMs;
    this.#groupBusy.add(name);
    void summarizeGroup(
      { chat: name, messages: recent },
      {
        baseUrl: cfg.baseUrl ?? llm?.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: cfg.model ?? llm?.model ?? "qwen-plus",
        ...(apiKey ? { apiKey } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      },
    )
      .then((next) => {
        if (!next) return;
        next.lastTopicHash = digest.hash;
        store.put(name, next);
        this.#d.eventLog?.append(
          "note",
          {
            stage: "group-memory",
            chat: name,
            topic: next.topic ?? null,
            participants: (next.participants ?? []).length,
            promises: next.promises.length,
            questions: next.questions.length,
            memes: next.memes.length,
            cards: next.cards.length,
          },
          { src: "memory" },
        );
      })
      .catch(() => {
        /* 记忆整理失败不影响聊天 */
      })
      .finally(() => {
        this.#groupBusy.delete(name);
      });
  }

  // ---------------------------------------------------------------------------
  // v6.1 多话题跟踪
  // ---------------------------------------------------------------------------

  /**
   * 把这一拍的新消息并进话题线（DB 里的 topics 表）。
   * 只在启用了 DB 时工作；第一次运行会把最近 60 条补成初始话题。
   */
  #updateTopics(
    name: string,
    messages: Array<{ id?: string; from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): void {
    if (!this.#cfg.topics?.enabled || !this.#d.world.dbEnabled) return;
    if ((messages ?? []).length === 0) return;
    const chat = this.#d.world.chat(name);
    const labelRefresh = this.#cfg.topics?.labelRefreshMs ?? 5 * 60_000;
    if (chat.topicsSource === "llm" && Date.now() - (chat.topicsLabeledAt ?? 0) < labelRefresh) return;
    const lastAt = chat.topicsProcessedAt ?? 0;
    const pending = messages
      .filter((m) => Number(m.at ?? 0) > lastAt || lastAt === 0)
      .filter((m) => String(m.text ?? "").trim())
      .slice(lastAt === 0 ? -60 : -40);
    if (pending.length === 0) return;

    const existing = this.#d.world.loadTopicsAll(name, 30) as unknown as TopicCard[];
    const now = Date.now();
    const next = updateTopics(existing, pending, {
      now,
      idleCloseMs: this.#cfg.topics?.idleCloseMs ?? 45 * 60_000,
      maxActive: this.#cfg.topics?.maxActive ?? 5,
      followUpMs: this.#cfg.briefing?.followUpMs ?? 10 * 60_000,
      maxAgeMs: 3 * 60 * 60_000,
    });
    this.#d.world.saveTopics(name, next as unknown as DbTopic[]);
    const maxAt = Math.max(0, ...pending.map((m) => Number(m.at ?? 0)));
    if (maxAt > lastAt) {
      this.#d.world.patch(name, { topicsProcessedAt: maxAt });
      this.#d.world.save();
    }
  }

  /**
   * 用模型把最近一段归纳成 2–4 个并行话题（标题/摘要/关键词/参与人），写进 topics 表。
   * 跑在群记忆同一个 LLM 配置上；15 分钟一次，fire-and-forget，失败不影响聊天。
   */
  #maybeTopicLabels(
    name: string,
    messages: Array<{ id?: string; from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
  ): void {
    const cfg = this.#cfg.topics;
    if (!cfg?.enabled || cfg.labelEnabled === false || !this.#d.world.dbEnabled) return;
    if (this.#topicBusy.has(name)) return;
    const chat = this.#d.world.chat(name);
    if ((chat.topicsLabeledAt ?? 0) > 0 && Date.now() - (chat.topicsLabeledAt ?? 0) < (cfg.labelRefreshMs ?? 5 * 60_000)) return;
    const recent = (messages ?? [])
      .filter((m) => String(m.text ?? "").trim())
      .slice(-60)
      .map((m) => ({ from: m.from, text: m.text, ...(m.sender ? { sender: m.sender } : {}), ...(m.at ? { at: m.at } : {}) }));
    if (recent.length < 6) return;

    const gm = this.#cfg.groupMemory ?? {};
    const llm = this.#cfg.memory?.llm;
    // 话题命名优先用百炼 qwen4-max：比本机 4B 稳得多，且 JSON 更可靠（key 和识图共用 data/bailian-key.txt）
    const bailianKey = process.env.BAILIAN_API_KEY || readKeyFile();
    const baseUrl = bailianKey
      ? "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1"
      : gm.baseUrl ?? llm?.baseUrl ?? "https://dashscope.aliyuncs.com/compatible-mode/v1";
    const model = bailianKey ? "qwen4-max" : gm.model ?? llm?.model ?? "qwen-plus";
    const apiKey = bailianKey || gm.apiKey || process.env.DASHSCOPE_API_KEY || readKeyFile(gm.apiKeyFile ?? llm?.apiKeyFile);
    const timeoutMs = gm.timeoutMs ?? llm?.timeoutMs;
    this.#topicBusy.add(name);
    void summarizeGroup(
      { chat: name, messages: recent },
      { baseUrl, model, ...(apiKey ? { apiKey } : {}), ...(timeoutMs ? { timeoutMs } : {}) },
    )
      .then((res) => {
        if (!res?.topics || res.topics.length === 0) {
          this.#d.eventLog?.append("note", { stage: "topics-label-empty", chat: name }, { src: "context" });
          // 空结果别每 4 秒重试，但也不能等满 5 分钟：提前到 retry 时间点重试
          const refresh = this.#cfg.topics?.labelRefreshMs ?? 5 * 60_000;
          const retry = Math.max(30_000, this.#cfg.topics?.labelRetryMs ?? 2 * 60_000);
          this.#d.world.patch(name, { topicsLabeledAt: Date.now() - Math.max(0, refresh - retry) });
          this.#d.world.save();
          return;
        }
        const now = Date.now();
        const oldTopics = this.#d.world.loadTopicsAll(name, 40);
        const cards = res.topics.map((t, i) => this.#topicFromLabel(name, t, i, recent, now));
        // 模型重新命名话题时，别把她「自己开的头 / 还没补」丢了
        for (const c of cards) {
          const old = oldTopics.find(
            (o) =>
              o.title === c.title ||
              (o.keywords ?? []).some((k) => (c.keywords ?? []).includes(k)) ||
              (c.keywords ?? []).some((k) => (o.keywords ?? []).includes(k)),
          );
          if (!old) continue;
          if (old.selfStarted) c.selfStarted = true;
          if (old.lastSelfAt) c.lastSelfAt = old.lastSelfAt;
          if (old.followUpAt) c.followUpAt = old.followUpAt;
          if (old.lastBriefedAt) c.lastBriefedAt = old.lastBriefedAt;
          if (old.selfInvolved) c.selfInvolved = true;
          if (old.status === "active") c.status = "active";
        }
        // 已结束的旧话题保留在库里，重新被提起时才能回查
        const namedTitles = new Set(cards.map((x) => x.title));
        const closedKeep = oldTopics
          .filter((x) => x.status === "closed" && !namedTitles.has(x.title))
          .slice(0, 12);
        this.#d.world.saveTopics(name, [...cards, ...closedKeep]);
        this.#d.world.patch(name, { topicsLabeledAt: now, topicsSource: "llm" });
        this.#d.world.save();
        this.#d.eventLog?.append(
          "note",
          { stage: "topics-label", chat: name, topics: cards.length, titles: cards.map((x) => x.title).slice(0, 4) },
          { src: "context" },
        );
      })
      .catch((err) => {
        this.#d.eventLog?.append("note", { stage: "topics-label-error", chat: name, error: (err as Error)?.message ?? String(err) }, { src: "context" });
        const refresh = this.#cfg.topics?.labelRefreshMs ?? 5 * 60_000;
        const retry = Math.max(30_000, this.#cfg.topics?.labelRetryMs ?? 2 * 60_000);
        this.#d.world.patch(name, { topicsLabeledAt: Date.now() - Math.max(0, refresh - retry) });
        this.#d.world.save();
      })
      .finally(() => {
        this.#topicBusy.delete(name);
      });
  }

  #topicFromLabel(
    name: string,
    t: { title: string; summary?: string; participants?: string[]; keywords?: string[] },
    idx: number,
    recent: Array<{ id?: string; from: "me" | "other" | "unknown"; text: string; sender?: string; at?: number }>,
    now: number,
  ): DbTopic {
    const kw = (t.keywords ?? []).filter(Boolean);
    let hits = kw.length > 0 ? recent.filter((m) => kw.some((k) => String(m.text).includes(k))) : [];
    if (hits.length === 0) hits = recent.slice(-2);
    const times = hits.map((m) => Number(m.at ?? 0)).filter((n) => n > 0);
    const participants =
      (t.participants ?? []).filter(Boolean).length > 0
        ? t.participants!.filter(Boolean).slice(0, 6)
        : [...new Set(hits.map((m) => (m.from === "me" ? "我" : m.sender)).filter(Boolean) as string[])].slice(0, 6);
    return {
      id: createHash("sha1").update(`${name}|${t.title}|${idx}`).digest("hex").slice(0, 16),
      title: t.title.slice(0, 20),
      ...(t.summary ? { summary: t.summary.slice(0, 100) } : {}),
      keywords: kw.slice(0, 6),
      participants,
      msgIds: hits.map((m) => m.id).filter(Boolean) as string[],
      recent: hits.slice(-2).map((m) => ({
        who: m.from === "me" ? "我" : m.sender ? String(m.sender) : "对方",
        text: String(m.text).slice(0, 80),
      })),
      startAt: times.length > 0 ? Math.min(...times) : now,
      endAt: times.length > 0 ? Math.max(...times) : now,
      lastAt: times.length > 0 ? Math.max(...times) : now,
      heat: Math.max(1, hits.length),
      selfInvolved: hits.some((m) => m.from === "me"),
      status: "active",
      updatedAt: now,
    };
  }

  /**
   * v6.1：这一拍是不是「话题在继续」——话题有新消息，或她开的话题到点没人接。
   * 用来让 policy 跳过闭麦/最小间隔/注意力：话题有进展时不该被「刚说完 8 分钟」挡住。
   */
  #topicEngaged(name: string, now = Date.now()): boolean {
    if (!this.#cfg.topics?.enabled || !this.#d.world.dbEnabled) return false;
    const topics = this.#d.world.loadTopics(name, 8) as unknown as TopicCard[];
    if (topics.length === 0) return false;
    const lastBrief = this.#d.world.chat(name).lastBriefingAt ?? 0;
    return topics.some((t) => {
      if (t.status !== "active") return false;
      if (Number(t.lastAt ?? 0) > lastBrief) return true;
      return (
        Number(t.followUpAt ?? 0) > 0 &&
        Number(t.followUpAt ?? 0) <= now &&
        Number(t.lastSelfAt ?? 0) >= Number(t.lastAt ?? 0) &&
        Number(t.lastBriefedAt ?? 0) < Number(t.followUpAt ?? 0)
      );
    });
  }

  /** 给提示词的话题卡；没有活跃话题返回 undefined。 */
  #topicNote(name: string): string | undefined {
    if (!this.#cfg.topics?.enabled || !this.#d.world.dbEnabled) return undefined;
    const topics = this.#d.world.loadTopics(name, 8) as unknown as TopicCard[];
    for (const t of topics) {
      if (!t.reopenedAt) continue;
      const old = this.#d.world.searchMessages(name, t.keywords ?? [], 3, t.reopenedAt);
      if (old.length === 0) continue;
      t.history = old
        .slice()
        .reverse()
        .map((m) => ({ who: m.fromMe ? "我" : m.senderName ? String(m.senderName) : "对方", text: String(m.text ?? "").slice(0, 80) }));
    }
    const text = renderTopicCards(topics, Date.now(), 4);
    return text || undefined;
  }

  /**
   * v6 Phase 0.4：给 10 分钟前的沉默补 outcome。
   * 有人 @/叫名字 → wrong_missed；群里继续聊但没人找 → right；什么都没有 → unknown。
   */
  #maybeScoreSilences(now: number): void {
    const cfg = this.#cfg.scoring;
    if (cfg?.enabled === false || !this.#d.world.dbEnabled) return;
    const wait = Math.max(60_000, cfg?.waitMs ?? 10 * 60_000);
    const windowMs = Math.max(wait, cfg?.windowMs ?? 10 * 60_000);
    // 沉默记录很多，且旧记录也要能回填；限 30 天，每拍多处理一些
    const since = now - 30 * 24 * 60 * 60_000;
    const rows = this.#d.world.unscoredSilences(since, Math.max(10, (cfg?.maxPerTick ?? 10) * 5));
    if (rows.length === 0) return;
    let scored = 0;
    for (const r of rows) {
      if (now - r.createdAt < wait) continue;
      // engine_gate 是「闸门没放行」，不是模型主动选择沉默；大量 4 秒一拍的记录会互相重叠，
      // 拿后面的 @ 去判会虚高成 wrong_missed。先统一标 unknown，只对 model_skip 做真判断。
      if (r.stage === "engine_gate") {
        this.#d.world.recordSilenceOutcome(r.id, "unknown", now);
        scored++;
        continue;
      }
      const msgs = this.#d.world.messagesAfter(r.chatId, r.createdAt, r.createdAt + windowMs, 30);
      const out = scoreSilenceOutcome({
        messages: msgs.map((m) => ({ text: m.text, fromMe: m.fromMe, ...(m.at ? { at: m.at } : {}) })),
        selfNames: this.#cfg.policy.selfNames ?? [],
        windowMs,
      });
      this.#d.world.recordSilenceOutcome(r.id, out.outcome, now);
      scored++;
    }
    if (scored > 0) this.#d.eventLog?.append("note", { stage: "silence-outcome", chat: "*", scored }, { src: "context" });
  }

  /**
   * v6 Phase 0.5：给 10 分钟前发出的回复打分。
   * 只写 outcomes / feedback，不改发言行为；失败不影响聊天。
   */
  #maybeScoreReplies(now: number): void {
    const cfg = this.#cfg.scoring;
    if (cfg?.enabled === false || !this.#d.world.dbEnabled) return;
    const wait = Math.max(60_000, cfg?.waitMs ?? 10 * 60_000);
    const windowMs = Math.max(wait, cfg?.windowMs ?? 10 * 60_000);
    const since = now - 24 * 60 * 60_000;
    const rows = this.#d.world.unscoredReplies(since, cfg?.maxPerTick ?? 10);
    if (rows.length === 0) return;
    let scored = 0;
    for (const r of rows) {
      if (now - r.sentAt < wait) continue;
      const msgs = this.#d.world.messagesAfter(r.chatId, r.sentAt, r.sentAt + windowMs, 50);
      const out = scoreReplyOutcome({
        replyText: r.text ?? "",
        replyAt: r.sentAt,
        messages: msgs.map((m) => ({
          text: m.text,
          fromMe: m.fromMe,
          ...(m.at ? { at: m.at } : {}),
          ...(m.senderName ? { sender: m.senderName } : {}),
        })),
        windowMs,
        selfNames: this.#cfg.policy.selfNames ?? [],
      });
      this.#d.world.recordOutcome({
        replyId: r.id,
        features: { replies: out.replies, mentions: out.mentions, quotes: out.quotes, firstReplyMs: out.firstReplyMs ?? null },
        score: out.score,
        computedAt: now,
        detail: out.detail,
      });
      this.#d.world.recordFeedback({
        replyId: r.id,
        signal: out.score >= 1 ? 1 : 0,
        label: out.label,
        note: out.detail,
        source: "auto",
        weight: out.score / 2,
        createdAt: now,
      });
      scored++;
    }
    if (scored > 0) {
      this.#d.eventLog?.append("note", { stage: "outcome-score", chat: "*", scored }, { src: "context" });
    }
  }

  /** 自动收藏：每轮最多一次，每小时有额度；失败只记事件，不打断主流程。 */
  async #maybeCollect(chat: string, freshCount: number): Promise<void> {
    if (!this.#cfg.collectStickers || !this.#d.collectSticker) return;
    if (freshCount === 0) return;
    const now = Date.now();
    const perHour = this.#cfg.collectPerHour ?? 2;
    this.#collectTimes = this.#collectTimes.filter((t) => now - t < 60 * 60 * 1000);
    if (this.#collectTimes.length >= perHour) return;
    try {
      const result = await this.#d.collectSticker(chat);
      if (result.ok) {
        this.#collectTimes.push(now);
        this.#d.eventLog?.append("note", { stage: "collect-sticker", chat, ok: true }, { src: "stickers" });
      } else if (result.reason) {
        this.#d.eventLog?.append("note", { stage: "collect-sticker", chat, skipped: result.reason }, { src: "stickers" });
      }
    } catch (err) {
      this.#d.eventLog?.append("note", { stage: "collect-sticker", chat, error: (err as Error).message }, { src: "stickers" });
    }
  }

  /** 确保停在会话列表：不是列表就 back，最多 maxBackSteps 次。 */
  /** 连续几次回不到列表：用来判「微信僵死」 */
  #ensureListFails = 0;

  async #ensureList(): Promise<boolean> {
    for (let i = 0; i <= this.#cfg.maxBackSteps; i++) {
      const frame = await this.#d.device.adb.screencap();
      const focus = await this.#d.device.adb.focus();
      const guess = detectPage(decodeFrame(frame), focus);
      if (guess.page === "list") {
        this.#ensureListFails = 0;
        return true;
      }
      if (guess.page === "other") {
        // 系统更新/安装器这类「盖在最上面且按返回关不掉」的浮窗：先按返回，没用就 force-stop。
        // 2026-11-23 实测：华为「软件更新」(com.huawei.android.hwouc) 弹了一个
        // ty=SYSTEM_ALERT 的窗口抢焦点，微信明明在后台活着，但 focus 不是微信、页面判成
        // unknown —— 引擎整整一小时当「掉线」处理，按返回也关不掉，只能 force-stop 那个包。
        const blocking = systemDialogPackage(focus.component);
        if (blocking) {
          this.#d.eventLog?.append(
            "note",
            { stage: "ensure-list", page: "other", focus: focus.component, dismiss: `force-stop ${blocking}` },
            { src: "monitor" },
          );
          await this.#d.device.adb.shell(`am force-stop ${blocking}`, 15000);
          await new Promise((r) => setTimeout(r, 700));
          continue;
        }
        // 前台是别的 App：默认不抢焦点，直接放弃这一轮（人手正在用别的东西）
        if (!this.#cfg.allowLaunch) return false;
        await this.#d.device.adb.shell("am start -n com.tencent.mm/.ui.LauncherUI", 15000);
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      // unknown 多数是「浮层盖在微信上」：长按气泡的菜单、权限弹窗、表情面板。
      // 真机上撞到过一次 —— 收藏表情中途引擎重启，菜单留在屏幕上，之后每一轮 tick
      // 都因为「前台不是微信」原地空转，几个小时不干正事。按一次返回把它收掉。
      if (guess.page === "unknown") {
        this.#d.eventLog?.append("note", { stage: "ensure-list", page: "unknown", focus: focus.component, dismiss: "back" }, { src: "monitor" });
      }
      await this.#d.device.adb.shell("input keyevent KEYCODE_BACK", 15000);
      await new Promise((r) => setTimeout(r, 400));
    }

    // 连按几次返回都回不到列表：多半是微信僵死了（华为上实测过 dumpsys 说微信在前台、
    // 截图却是桌面，这种只能重启 App）。旧插件是连 3 次才动手，这里一样 —— 别每拍都重启。
    this.#ensureListFails++;
    if (this.#ensureListFails >= 3) {
      this.#ensureListFails = 0;
      const adb = this.#d.device.adb;
      if (adb.restartWeChat) {
        const r = await adb
          .restartWeChat({ forceStopWaitMs: 1500, launchWaitMs: 6000 })
          .catch((err) => ({ ok: false, log: (err as Error).message, pkg: "com.tencent.mm" }));
        this.#d.eventLog?.append("note", { stage: "restart-wechat", ok: r.ok, log: r.log }, { src: "monitor" });
      }
    }
    return false;
  }

  /** 给 navigate.enterChat 的依赖：actuator 包成 injector.tap，导航日志落事件流 */
  #navDeps() {
    const d = this.#d;
    return {
      adb: d.device.adb,
      injector: {
        tap: async (x: number, y: number, downMs: number) => {
          await d.actuator.tapPoint(x, y, downMs);
        },
      },
      ocr: d.ocr,
      graph: d.graph,
      ime: this.#d.ime,
      withIme: this.#d.withIme,
      log: (m: string) => d.eventLog?.append("note", { stage: "nav", msg: m }, { src: "nav" }),
    };
  }

  async #backToList(): Promise<void> {
    const frame = await this.#d.device.adb.screencap();
    const guess = detectPage(decode(frame.png), await this.#d.device.adb.focus());
    if (guess.page === "chat") {
      await this.#d.device.adb.shell("input keyevent KEYCODE_BACK", 15000);
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /** 轮询直到页面变成目标页（点击后界面切换需要时间，不能只等画面静止）。 */
  async #waitPage(target: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const frame = await this.#d.device.adb.screencap();
      const guess = detectPage(decode(frame.png), await this.#d.device.adb.focus());
      if (guess.page === target) return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }
}
/** 读 API key 文件（默认 data/bailian-key.txt）；读不到就当没有。 */
function readKeyFile(file?: string): string {
  const path = file ?? fileURLToPath(new URL("../../data/bailian-key.txt", import.meta.url));
  try {
    const text = readFileSync(path, "utf8").trim();
    return text.startsWith("sk-") || text.length > 20 ? text : "";
  } catch {
    return "";
  }
}
