/**
 * v4.0 的 PC 数据源契约：从微信桌面版本的本地库直接读「谁说了什么」。
 *
 * 为什么要有这层（2026-11-28）：
 * 手机那边微信把 a11y 全封了，v3 只能截图 + Windows OCR，昵称小字读丢、长气泡串行、
 * 一条链接要 30–55 秒。桌面版微信把同一份聊天记录落在自己的 SQLCipher 库里 ——
 * 一条消息就是一个字段，时间、发送者、类型全都是结构化的。
 *
 * 所以 v4.0 的分工改成：
 *   主感知 = PC 本地库（本文件这套接口，快、准、还能读历史）
 *   兜底   = 手机截图 + OCR（v3 原路径，PC 不可用时整轮退回去）
 *
 * 约束：
 *  - 这里只负责「读」。发还是走手机那条已经验证过的链（进会话 / 打字 / 校验）。
 *  - 任何一步失败都要带 reason，autochat 靠它决定「切回 OCR」而不是静默空转。
 *  - 时间一律毫秒；会话 id 用微信的 username（wxid / xxx@chatroom），显示名只用来
 *    给人看和白名单匹配。
 */

/** 一条消息是谁说的。PC 侧没有「unknown」：IsSender 字段是确定的。 */
export type PcSide = "me" | "other";

/** 会话类型。群聊有 @chatroom 后缀，私聊是 wxid。 */
export type PcChatKind = "group" | "dm";

/**
 * 会话列表里的一行（对应 SessionTable 一条）。
 * 这几项刚好够 policy.pickChat / decide 用，不用先读消息表。
 */
export interface PcChatSummary {
  /** 微信 username，例如 wxid_xxx / 123456@chatroom；白名单按它对齐最稳 */
  id: string;
  /** 展示名：私聊优先备注名，群聊是群名（读不到时退回 username） */
  name: string;
  kind: PcChatKind;
  /** 未读数（SessionTable.unread_count） */
  unread: number;
  /** 最后一条的预览文本（图片/表情这类会是占位符） */
  lastText: string;
  lastFrom: PcSide | "unknown";
  /** 最后一条消息的时间（毫秒） */
  lastAt: number;
  /** 消息所在分片，例如 "message_0.db"；readChat 用它省一次查找 */
  db?: string;
  /** 消息表名，例如 "Msg_<md5(username)>"；同样只是加速 */
  table?: string;
  /**
   * 这个会话有没有可读的消息表。公众号/服务号聚合会话在 SessionTable 里有未读，
   * 但 message 库里没有它的 Msg_ 表 —— 选它只会每轮空转、把真正的群聊挤掉。
   * 缺省视为「未知/可读」，只有明确 false 才跳过。
   */
  readable?: boolean;
}

/** 一条从本地库读出来的消息。 */
export interface PcMessage {
  /** 会话内的自增主键 local_id —— 稳定、单调，既当游标也当排序键 */
  localId: number;
  text: string;
  from: PcSide;
  /** 群聊里这条是谁发的（昵称/备注）；私聊和自己的消息没有 */
  sender?: string;
  /** 服务端时间戳（毫秒） */
  at: number;
  /** 类型中文名：文本 / 图片 / 表情 / 链接 / 引用回复 …（给主模型看的那层标签） */
  type?: string;
  /** 应用消息里解析出的外链 URL（例如公众号文章）；没有就不带。 */
  linkUrl?: string;
}

export interface PcReadResult {
  chat: PcChatSummary;
  /** 按时间升序（老的在前）；读不到返回空数组而不是抛 */
  messages: PcMessage[];
  /** 这批里最大的 localId（没有消息时为 0），下一轮增量读从这里往后 */
  cursor: number;
}

/** 数据源健康状态：autochat 每轮先看它，ok=false 就整轮退回 OCR。 */
export interface PcHealth {
  ok: boolean;
  reason?: string;
  /** 当前登录的账号（wxid） */
  account?: string;
  /** 实际使用的 db_storage 目录 */
  dataDir?: string;
  /** 上次成功读到数据的时间（毫秒） */
  lastOkAt?: number;
  /** 最近一次解密耗时（毫秒），用来发现「库变大了」 */
  decryptMs?: number;
}

/**
 * PC 数据源端口。daemon 里只依赖这个接口，实现（SQLCipher 解密 / 外部服务）
 * 可以换 —— 测试用假实现就够。
 */
export interface PcSource {
  /** 轻量探活：不读消息表，只确认「库在、密钥在、能查会话表」 */
  health(): Promise<PcHealth>;
  /** 最近活跃的会话（按 sort_timestamp 倒序），默认 30 条 */
  listChats(limit?: number): Promise<PcChatSummary[]>;
  /** 读一个会话尾部若干条；chat 可以只带 id，实现自己去查表名/分片 */
  readChat(chat: Pick<PcChatSummary, "id" | "name" | "table" | "db">, limit?: number): Promise<PcReadResult>;
}

/** v4.0 配置里 pc 那一段（写进 data/config.json）。 */
export interface PcConfig {
  /**
   * 数据源开关：auto = 能读 PC 就用 PC、失败退回 OCR；pc = 只走 PC（失败就报错，
   * 不偷偷回退，调试用）；ocr = 只走 v3 老路径。
   */
  mode: "auto" | "pc" | "ocr";
  /** 手动指定 db_storage（不给就按 %APPDATA%\Tencent\xwechat\config\*.ini 自动发现） */
  dataDir?: string;
  /**
   * 期望登录的微信账号（wxid，就是手机那边那个号）。PC 微信可能登着另一个号，
   * 那样读到的就是别人的聊天记录 —— 必须判为不可用、整轮退回 OCR，绝不拿去回话。
   * 不填 = 不校验（多账号/调试用），生产环境建议填上。
   */
  expectAccount?: string;
  /** 解出来的密钥缓存（默认 data/pc-keys.json） */
  keysFile?: string;
  /** 解密镜像目录（默认 data/pc-cache） */
  cacheDir?: string;
  /**
   * PC 分支的 tick 节奏（毫秒）：读库是毫秒级，没必要跟着 OCR 的 20s 走。
   * 只在「这一拍用的是 pc」时生效；退回 OCR 后仍是 --interval。
   */
  pollMs?: number;
  /** 解密后的库最多允许落后多久就重解（毫秒）；0 = 每次读到变化都重解 */
  staleMs?: number;
  /** PC 连续失败几次就切回 OCR（默认 3） */
  fallbackAfter?: number;
}
