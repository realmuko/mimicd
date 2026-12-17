/**
 * 启动 daemon：监视微信 → 决定 → 回复，并对外提供 HTTP。
 *
 *   node tools/daemon.ts --adb "<adb>" [--interval 20] [--port 65480] [--dry-run] [--once]
 *
 * 配置优先级：命令行 > data/config.json > 默认值。
 * 脑子默认 scripted（确定、不用 API key）；要真聊天就配 brain.http。
 */

import { readFileSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";

import { Adb, AdbError, classifyDeviceError } from "../src/device/adb.ts";
import { InjectorClient } from "../src/device/injector.ts";
import { ImeClient } from "../src/device/ime.ts";
import { createRng } from "../src/core/rng.ts";
import { Actuator } from "../src/act/actuator.ts";
import { EventLog } from "../src/eventlog.ts";
import { dayStamp, makeRunId } from "../src/events.ts";
import { SkillRegistry } from "../src/skills/registry.ts";
import { SkillRunner } from "../src/skills/runner.ts";
import { Ocr } from "../src/perception/ocr.ts";
import { PeopleBook } from "../src/perception/people.ts";
import { StickerLibrary } from "../src/stickers/library.ts";
import { StickerLabeler } from "../src/stickers/labeler.ts";
import { inferMood } from "../src/stickers/mood.ts";
import { describeSegments, splitReplySegments } from "../src/text/split.ts";
import { detectPage, decodeFrame, rectOf, type PageGraph } from "../src/perception/page.ts";
import { findImageBubbles } from "../src/perception/bubbles.ts";
import { contentBounds, crop, resizeBitmap, decode as decodeBitmap, encode as encodeBitmap } from "../src/image/image.ts";
import { findLocalImage } from "../src/pc/image.ts";
import { fetchArticleText } from "../src/pc/article-fetch.ts";
import { VisionDescriber } from "../src/brain/vision.ts";
import { cleanName, isNameLine } from "../src/monitor/scan.ts";
import { enterChat as navigateEnterChat, scrollToBottom } from "../src/daemon/navigate.ts";
import { detectChatKind } from "../src/monitor/chat.ts";
import { World } from "../src/world/state.ts";
import { AutoChat, DEFAULT_AUTOCHAT, type AutoChatConfig } from "../src/daemon/autochat.ts";
import { startDaemonServer, type DaemonState } from "../src/daemon/server.ts";
import { PendingQueue, type PendingItem } from "../src/daemon/pending.ts";
import { openDb, type MimicdDb } from "../src/db/index.ts";
import { HttpBrain, ScriptedBrain, type Brain } from "../src/brain/brain.ts";
import { inQuietHours, sameChatName, type PolicyConfig } from "../src/policy/policy.ts";
import type { PcConfig, PcSource } from "../src/pc/types.ts";
import { createPcSource } from "../src/pc/source.ts";
import { WindowsWechatUi } from "../src/pc/windows-ui.ts";
import { PcDbSentVerifier, type PcSendBaseline } from "../src/pc/sent-verify.ts";
import { PcWechatTextSender, readChatTitle, normalizeChatTitle } from "../src/act/pc-ui.ts";
import { PcStickerSender } from "../src/act/pc-sticker.ts";
import { PcStickerCollector } from "../src/act/pc-collect.ts";
import { sendTextWithFallback, type PcSendAttempt, type PcTextSender } from "../src/act/pc-send.ts";
import { createOcrChatSwitcher } from "../src/act/pc-switcher.ts";

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith("--") ? process.argv[i + 1]! : fallback;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const adbPath = arg("adb", process.env["ADB_PATH"] ?? "adb");
const serial = arg("serial");
const intervalSec = Number(arg("interval", "20"));
const port = Number(arg("port", "65480"));
/** 注入器的 TCP 端口（adb forward 过来），重置 adb server 后要重建 */
const INJECTOR_PORT = 7801;
const dryRun = flag("dry-run");
const forceChat = arg("chat", "");
const noSend = flag("no-send");
if (forceChat && !dryRun && !noSend && !flag("targeted-send-ok")) {
  console.error("定向会话（--chat）默认不允许真发。要真发请显式加 --targeted-send-ok。");
  process.exit(5);
}
const once = flag("once");
const dataDir = resolve(arg("data", "data"));
const graphPath = resolve(arg("graph", "profiles/wechat/pages.json"));
const skillsDir = resolve(arg("skills", "skills/wechat"));

interface FileConfig {
  policy?: Partial<PolicyConfig>;
  /** v4.0 主感知：PC 本地库（mode auto = 能读就 PC、失败退 OCR；pc = 只用 PC；ocr = v3 老路径） */
  pc?: Partial<PcConfig>;
  /** 主动搭话（dsh-speak-up 掷骰子决定，引擎这边只负责限额与发送） */
  proactive?: { maxPerHour?: number; maxPerDay?: number; minGapMs?: number; allowGroups?: boolean };
  /** 回复里「带表情」的节制：概率 + 同会话冷却 */
  reply?: {
    stickerChance?: number;
    stickerCooldownMin?: number;
    stickerFallback?: boolean;
    skipCooldownMin?: number;
    /** 一条回复最多拆成几条短句发（默认 3；1 = 不拆） */
    segmentsMax?: number;
    /** 最后一条消息超过这么久（毫秒）就用引用回复；0=关（默认 3 分钟） */
    quoteAfterMs?: number;
  };
  autochat?: Partial<AutoChatConfig> & { collectEveryMin?: number };
  brain?:
    | { kind: "scripted"; template?: string }
    | { kind: "http"; url: string; model: string; apiKey?: string; system?: string }
    | { kind: "handoff" };
  ocrScript?: string;
  ocrScale?: number;
  /** 本地视觉模型（看图片用）：Ollama 地址 / 模型名 / 送进去前缩到多宽 */
  ocr?: { vlUrl?: string; vlModel?: string; vlMaxWidth?: number };
  /**
   * v6 Phase 0：SQLite 镜像（`data/mimicd.db`，WAL）。
   * 默认关 —— 灰度时按机器/会话打开，打开失败自动退回纯 JSON 行为。
   * 单一写者：只有引擎进程写；工具/脚本用 openDbReadOnly。
   */
  db?: {
    enabled?: boolean;
    file?: string;
    /** messages 原文保留天数（默认 90；0 = 不清理；事实/摘要/人物卡不清理） */
    retentionDays?: number;
    /** 备份目录；不填 = `<库目录>/backup` */
    backupDir?: string;
  };
  /**
   * v7.0：PC 优先发送。默认 phone（完全保留旧行为）。
   * auto = 当前打开的会话正好是目标时走 PC，否则/失败安全回退手机；
   * pc = 只走 PC（调试）；phone = 只走手机。第一版只接管「单段纯文本、无引用、无表情」。
   */
  pcSend?: {
    mode?: "phone" | "auto" | "pc";
    /** 截图存哪；默认 data/pc-ui */
    shotsDir?: string;
    verifyAttempts?: number;
    verifyPollMs?: number;
  };
  token?: string;
}

let fileConfig: FileConfig = {};
try {
  fileConfig = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as FileConfig;
} catch {
  // 没有配置文件就用默认值
}

/**
 * 静默时段也能用命令行临时盖掉（优先于 data/config.json 的 policy.quietHours）：
 *   --quiet-hours 2-7    2 点到 7 点不说话（跨零点也行，比如 23-8）
 *   --quiet-hours off    关掉静默时段
 */
const quietArg = arg("quiet-hours", "");
if (quietArg) {
  const parsed = parseQuietHours(quietArg);
  if (parsed === undefined) {
    console.error(`--quiet-hours 参数看不懂："${quietArg}"。用法：2-7（或 23-8、1-6），关掉用 off。`);
    process.exit(6);
  }
  fileConfig.policy = { ...(fileConfig.policy ?? {}), quietHours: parsed };
  console.log(
    parsed ? `[policy] 静默时段（命令行覆盖）：${parsed[0]}–${parsed[1]} 点` : "[policy] 静默时段：关闭",
  );
}

function parseQuietHours(raw: string): [number, number] | null | undefined {
  const s = raw.trim().toLowerCase();
  if (s === "off" || s === "none" || s === "no" || s === "0") return null;
  const m = /^(\d{1,2})\s*(?:-|–|~|～|到)\s*(\d{1,2})$/.exec(s);
  if (!m) return undefined;
  const from = Number(m[1]);
  const to = Number(m[2]) % 24;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || from > 23) return undefined;
  if (from === to) return undefined; // 起止相同没有意义
  return [from, to];
}

// 安全闸：真发模式下白名单为空 = 什么会话都可能回。先于连设备检查。
const earlyWhitelist = (fileConfig.policy?.whitelist ?? []) as string[];
if (!dryRun && !noSend && earlyWhitelist.length === 0 && !flag("allow-all")) {
  console.error("白名单为空。真发模式下这会回复任何会话（包括群）。");
  console.error("二选一：配置 data/config.json 的 policy.whitelist，或加 --allow-all 明确同意。");
  console.error("先试跑：node tools/daemon.ts --adb \"<adb>\" --once --dry-run");
  process.exit(4);
}

const graph = JSON.parse(readFileSync(graphPath, "utf8")) as PageGraph;
const registry = SkillRegistry.loadDir(skillsDir);
if (registry.issues.length > 0) console.error("技能问题：\n" + registry.issues.join("\n"));

const adb = new Adb({ adbPath, serial });
const injector = new InjectorClient({ port: INJECTOR_PORT });
const ime = new ImeClient(adb);

// 启动先重置一次 adb server：上一轮如果被强杀 / 超时打断，server 那边可能还挂着楔子，
// 换一个新的最省事 —— 也就是人手排查时做的那一下。要跳过加 --no-adb-reset。
if (!flag("no-adb-reset")) {
  const reset = await adb.recover({ timeoutMs: 20000 });
  console.log(`[adb] 启动前重置 server：${reset.log}`);
}

try {
  await adb.forward(INJECTOR_PORT, INJECTOR_PORT);
} catch (err) {
  console.error(`\n连不上手机：${(err as Error).message}`);
  console.error('先确认 adb devices 能看到设备，再跑 node tools/inject/deploy.ts --adb "<adb>"');
  process.exit(3);
}

await injector.ping().catch(() => {
  console.error('注入器没响应：先跑 node tools/inject/deploy.ts --adb "<adb>"');
  process.exit(3);
});

// 事件日志：一次启动一个 run
const runId = makeRunId();
const day = dayStamp();
const eventFile = join(dataDir, "events", day, `run-${runId}.jsonl`);
mkdirSync(join(dataDir, "events", day), { recursive: true });
const eventLog = new EventLog({ file: eventFile, run: runId });

// v6 Phase 0：SQLite 镜像。默认关（config.db.enabled 或 --db 打开）；任何打开/迁移错误
// 都只降级回纯 JSON，不拦引擎启动 —— Phase 0 不许成为起不来的理由。
const dbFlag = flag("db") ? true : flag("no-db") ? false : undefined;
const dbEnabled = dbFlag ?? fileConfig.db?.enabled ?? false;
const dbFile = resolve(arg("db-file", fileConfig.db?.file ?? join(dataDir, "mimicd.db")));
// 0 / 负数 = 不清理（purgeOldMessages 会原样返回 0），不是「按 1 天清」
const dbRetentionRaw = Number(arg("db-retention-days", String(fileConfig.db?.retentionDays ?? 90)));
const dbRetentionDays = Number.isFinite(dbRetentionRaw) ? dbRetentionRaw : 90;
let db: MimicdDb | undefined;
let dbError: string | undefined;
if (dbEnabled) {
  try {
    db = openDb({ file: dbFile });
    console.log(`[db] ${db.file} 已打开（user_version=${db.version}，journal=${db.journalMode}）`);
    eventLog.append("note", { stage: "db-open", file: db.file, version: db.version, journal: db.journalMode }, { src: "db" });
  } catch (err) {
    dbError = (err as Error).message;
    console.error(`[db] 打开失败，退回纯 JSON 行为：${dbError}`);
    eventLog.append("note", { stage: "db-open", error: dbError, fallback: "json" }, { src: "db" });
  }
}
const dbHandle = db;

const world = new World({ file: join(dataDir, "world.json"), ...(dbHandle ? { db: dbHandle } : {}) });
world.load();

const actuator = new Actuator({ adb, injector, ime }, { rng: createRng(Date.now() % 100000), eventLog, dryRun });
const ocr = new Ocr({
  script: resolve(fileConfig.ocrScript ?? "tools/ocr/ocr.ps1"),
  workDir: join(dataDir, "tmp"),
  scale: fileConfig.ocrScale ?? 4,
});

const stickers = new StickerLibrary(join(dataDir, "stickers", "index.json"));
stickers.load();
const labeler = new StickerLabeler();
const skillsRunner = new SkillRunner({ device: { adb, injector, ime }, actuator, graph, eventLog, ocr, stickers, labeler });

const handoffMode = fileConfig.brain?.kind === "handoff";
let onPendingExpired: ((item: PendingItem) => void) | undefined;
const pending = handoffMode ? new PendingQueue({ onExpire: (item) => onPendingExpired?.(item) }) : undefined;
/** 群聊「交给主模型判断」的次数上限：群里一直有人在聊时，不该每轮都叫醒一次模型 */
const judgmentTimes = new Map<string, number[]>();
// 用户 2026-11-18：上限放多一点 —— 反正主模型已经开始思考了，发不发只是执行；
// 真正的闸是 policy.maxPerHour（每条消息都要过），这里只防「同一个群把人叫太多次」。
const MAX_JUDGMENTS_PER_HOUR = 60;

const brain: Brain =
  handoffMode
    ? new ScriptedBrain({ template: "" })
    : fileConfig.brain?.kind === "http"
    ? new HttpBrain({
        url: fileConfig.brain.url,
        model: fileConfig.brain.model,
        apiKey: fileConfig.brain.apiKey,
        system: fileConfig.brain.system,
      })
    : new ScriptedBrain(
        fileConfig.brain?.kind === "scripted" && fileConfig.brain.template
          ? { template: fileConfig.brain.template }
          : undefined,
      );

// v4.0 主感知：PC 本地库。createPcSource 初始化失败（配置坏/实现抛错）就 pc=undefined，
// 整轮退回 v3 的 OCR 路径，并落一条事件说明原因（别让人以为「配了 auto 却一直没走 PC」是玄学）。
const pcConfig: PcConfig = { mode: "auto", ...(fileConfig.pc ?? {}) };
let pc: PcSource | undefined;
try {
  pc = createPcSource(pcConfig);
  eventLog.append("note", { stage: "pc-init", ok: true, mode: pcConfig.mode }, { src: "pc" });
  // 没填 expectAccount 时不拦，但要吼一声：PC 微信登的是哪个号，读到的就是哪个号的聊天。
  // 万一 PC 登着别的号，白名单里同名的群会把话回到手机上 —— 这种错很难事后发现。
  if (pcConfig.mode !== "ocr" && !pcConfig.expectAccount) {
    eventLog.append(
      "note",
      { stage: "pc-account-unset", warn: "pc.expectAccount 没填：不校验 PC 登录账号，可能读到别的号的聊天" },
      { src: "pc" },
    );
  }
} catch (err) {
  pc = undefined;
  eventLog.append("note", { stage: "pc-init", error: (err as Error).message, mode: pcConfig.mode }, { src: "pc" });
}

// v7.0 PC 优先发送的装配。默认 phone = 完全不碰；只有配置显式打开才创建。
// 需要 PC 本地库做发送后回查（否则 Enter 之后只能是 unknown，不能算成功）。
const pcSendCfg = fileConfig.pcSend ?? {};
const pcSendMode = pcSendCfg.mode ?? "phone";
const pcShotsDir = resolve(pcSendCfg.shotsDir ?? join(dataDir, "pc-ui"));
interface PcSendRig {
  winUi: WindowsWechatUi;
  titleOcr: Ocr;
  dbVerifier: PcDbSentVerifier;
  switchChat: (chat: string) => Promise<{ ok: boolean; reason?: string }>;
}
let pcSendRig: PcSendRig | null = null;
if (pcSendMode !== "phone") {
  if (!pc) {
    eventLog.append("note", { stage: "pc-send-init", ok: false, reason: "PC 本地库不可用，PC 发送不启用" }, { src: "pc-send" });
  } else {
    try {
      mkdirSync(pcShotsDir, { recursive: true });
      const winUi = new WindowsWechatUi();
      const titleOcr = new Ocr({ script: resolve(fileConfig.ocrScript ?? "tools/ocr/ocr.ps1"), workDir: join(dataDir, "tmp"), scale: 2 });
      pcSendRig = {
        winUi,
        titleOcr,
        dbVerifier: new PcDbSentVerifier(pc, {
          attempts: pcSendCfg.verifyAttempts ?? 5,
          pollMs: pcSendCfg.verifyPollMs ?? 700,
          log: (stage, detail) => eventLog.append("note", { stage, ...detail }, { src: "pc-send" }),
        }),
        switchChat: createOcrChatSwitcher({
          ui: winUi,
          ocr: titleOcr,
          workDir: pcShotsDir,
          log: (stage, detail) => eventLog.append("note", { stage, ...detail }, { src: "pc-send" }),
        }),
      };
      eventLog.append("note", { stage: "pc-send-init", ok: true, mode: pcSendMode, shotsDir: pcShotsDir }, { src: "pc-send" });
    } catch (err) {
      pcSendRig = null;
      eventLog.append("note", { stage: "pc-send-init", ok: false, error: String((err as Error)?.message ?? err) }, { src: "pc-send" });
    }
  }
}

const autoCfg: AutoChatConfig = {
  ...DEFAULT_AUTOCHAT,
  ...fileConfig.autochat,
  policy: { ...(fileConfig.autochat?.policy ?? {}), ...(fileConfig.policy ?? {}) },
  pc: pcConfig,
  rowTapX: fileConfig.autochat?.rowTapX ?? Math.round(graph.device.screen.w * 0.3),
  forceChat: arg("chat", "") || undefined,
  noSend,
  allowLaunch: flag("launch-wechat"),
  handoff: handoffMode && pending
    ? async (ctx) => {
        if (ctx.needsJudgment) {
          const now = Date.now();
          const recent = (judgmentTimes.get(ctx.chat) ?? []).filter((t) => now - t < 60 * 60 * 1000);
          if (recent.length >= MAX_JUDGMENTS_PER_HOUR) {
            judgmentTimes.set(ctx.chat, recent);
            return "";
          }
          recent.push(now);
          judgmentTimes.set(ctx.chat, recent);
        }
        // 同一个会话已经有待办在等主模型时别再挂一条。
        // v4 的 PC 分支 4s 一拍：消息攒在合并窗口里、每拍到点都会再判一次「要回」，
        // 不判重的话同一批消息能在一分钟里挂出四五条待办，主模型被反复叫醒问同一件事。
        const open = pending.list().find((i) => i.chat === ctx.chat);
        if (open) return open.id;
        const item = pending.add(ctx);
        return item.id;
      }
    : undefined,
};

// 安全闸：真发模式下白名单为空 = 什么会话都可能回。默认拒绝启动。
const whitelist = autoCfg.policy.whitelist ?? [];
if (!dryRun && !noSend && whitelist.length === 0 && !flag("allow-all")) {
  console.error("白名单为空。真发模式下这会回复任何会话（包括群）。");
  console.error("二选一：配置 data/config.json 的 policy.whitelist，或加 --allow-all 明确同意。");
  console.error("先试跑：node tools/daemon.ts --adb \"<adb>\" --once --dry-run");
  process.exit(4);
}

const IME_AUTO = "mimic.probe/.ProbeIme";
const IME_USER = arg("ime-restore", "com.android.adbkeyboard/.AdbIME");

async function withAutomationIme<T>(fn: () => Promise<T>): Promise<T> {
  const before = (await adb.shell("settings get secure default_input_method", 8000)).trim();
  if (before !== IME_AUTO) {
    await adb.shell(`ime enable ${IME_AUTO}`, 8000).catch(() => "");
    await adb.shell(`ime set ${IME_AUTO}`, 8000);
  }
  try {
    return await fn();
  } finally {
    const restore = before && before !== IME_AUTO ? before : IME_USER;
    await adb.shell(`ime set ${restore}`, 8000).catch(() => "");
  }
}

let labelerUp: boolean | null = null;
let visionWarned = false;
async function visionAvailable(): Promise<boolean> {
  if (labelerUp !== null) return labelerUp;
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(2000) });
    labelerUp = res.ok;
  } catch {
    labelerUp = false;
  }
  return labelerUp;
}

/** PC 优先的「添加到表情」：失败时调用方继续原手机收藏链路。 */
async function tryCollectPcSticker(chat: string, funnyThreshold = 0.7): Promise<{ collected: boolean; reason?: string }> {
  if (!pcSendRig || pcSendMode === "phone") return { collected: false, reason: "PC 发送 UI 未启用" };
  if (stickers.size === 0) return { collected: false, reason: "表情库为空" };
  if (!(await visionAvailable())) return { collected: false, reason: "本机视觉模型没起" };
  try {
    const collector = new PcStickerCollector({
      ui: pcSendRig.winUi,
      ocr: pcSendRig.titleOcr,
      library: stickers,
      labeler,
      workDir: pcShotsDir,
      switchChat: pcSendRig.switchChat,
      log: (stage, detail) => eventLog.append("note", { stage, ...detail }, { src: "stickers" }),
    });
    const r = await collector.collect(chat, funnyThreshold);
    eventLog.append("note", { stage: "collect-sticker-pc", chat, ok: r.collected, reason: r.reason ?? null, mood: r.mood ?? null, funny: r.funny ?? null }, { src: "stickers" });
    return r;
  } catch (err) {
    const reason = String((err as Error)?.message ?? err).slice(0, 160);
    eventLog.append("note", { stage: "collect-sticker-pc", chat, ok: false, reason }, { src: "stickers" });
    return { collected: false, reason };
  }
}

/** 空闲时的「收藏巡检」：没有白名单未读时，定时进最近聊过的白名单会话收一遍表情。 */
let lastCollectPass = 0;
const COLLECT_EVERY_MS = (fileConfig.autochat?.collectEveryMin ?? 10) * 60_000;

async function collectPass(): Promise<void> {
  // PC 先试；找不到/失败会继续下面原来的手机巡检。
  if (pcSendRig && pcSendMode !== "phone") {
    const wlPc = autoCfg.policy.whitelist ?? [];
    const poolPc = (Object.values(world.snapshot().chats ?? {}) as Array<{ name: string; lastSeenAt: number }>)
      .filter((c) => wlPc.length === 0 || wlPc.includes(c.name));
    const chatPc = poolPc.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0]?.name ?? wlPc[0];
    if (chatPc) {
      const pcRes = await tryCollectPcSticker(chatPc, 0.7);
      eventLog.append("note", { stage: "collect-pass-pc", chat: chatPc, collected: pcRes.collected, reason: pcRes.reason ?? null }, { src: "proactive" });
      if (pcRes.collected) return;
    }
  }
  // 手机锁屏/在别的 App 上时不巡检：既收不到，也可能在锁屏上乱点
  const frame = await adb.screencap();
  const focus = await adb.focus();
  const page = detectPage(decodeFrame(frame), focus);
  if (page.page !== "list") return;
  const wl = autoCfg.policy.whitelist ?? [];
  const chats = Object.values(world.snapshot().chats ?? {}) as Array<{ name: string; lastSeenAt: number }>;
  const pool = chats.filter((c) => wl.length === 0 || wl.includes(c.name));
  // 世界还没热起来（刚重启）就退到白名单里的第一个会话，别什么都不做
  const chat = pool.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))[0]?.name ?? wl[0];
  if (!chat) return;
  if (!(await enterChat(chat))) return;
  const skill = registry.get("wechat.collect_sticker");
  if (!skill) return;
  const result = await skillsRunner.run(skill, { funnyThreshold: "0.7" });
  const collected = Boolean((result.outputs["step1"] as { collected?: boolean } | undefined)?.collected);
  eventLog.append("note", { stage: "collect-pass", chat, collected, reason: result.reason ?? null }, { src: "proactive" });

  // 收完离开这个会话，别把界面留在群里：留在群里（尤其是表情面板还开着）时，
  // 下一轮得先退回列表，浮层一旦认错就会一直空转（2026-11-18 真机撞到过）。
  // 注意 unknown 也算"没收干净"：表情面板就是被认成 unknown 的那种。
  for (let i = 0; i < 3; i++) {
    const g = detectPage(decodeFrame(await adb.screencap()), await adb.focus());
    if (g.page === "list" || g.page === "other") break;
    await adb.shell("input keyevent KEYCODE_BACK", 15000).catch(() => Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 400));
  }
}

let offlineStrikes = 0;
/** 这一轮掉线是从什么时候开始的（告警里报「已经多久不可用」） */
let offlineSinceAt = 0;
/** 上次自动重置 adb server / 上次明确告警的时间 */
let lastRecoverAt = 0;
let lastAlertAt = 0;

// 认人名册：头像认身份、OCR 昵称投票起名（见 src/perception/people.ts）
const people = new PeopleBook(join(dataDir, "people.json"));
people.load();

const auto = new AutoChat({
  device: { adb, injector, ime },
  actuator,
  ocr,
  graph,
  world,
  brain,
  pc,
  collectSticker: async (chat?: string) => {
    // 收藏要先过视觉打标（判断好不好玩）。本机没起 Ollama 时直接说清楚，
    // 不要真去长按气泡、更不要卡 60s 等模型超时 —— 那会把整轮 tick 拖死。
    if (!(await visionAvailable())) {
      const reason = visionWarned ? "" : "本机视觉模型没起（127.0.0.1:11434），表情先不自动收藏";
      visionWarned = true;
      return { ok: false, reason };
    }
    if (chat && pcSendRig && pcSendMode !== "phone") {
      const pcRes = await tryCollectPcSticker(chat, 0.7);
      if (pcRes.collected) return { ok: true };
    }
    const skill = registry.get("wechat.collect_sticker");
    if (!skill) return { ok: false, reason: "没有 collect_sticker 技能" };
    const result = await skillsRunner.run(skill, { funnyThreshold: "0.7" });
    const collected = Boolean((result.outputs["step1"] as { collected?: boolean } | undefined)?.collected);
    return { ok: collected, reason: result.reason };
  },
  sendReply: async (text: string, chat: string) => sendReply(chat, { text }),
  eventLog,
  // 搜索兜底要打字：把输入法和切换器交给 autochat，navigate.enterChat 点行失败时会走搜索
  ime,
  withIme: withAutomationIme,
  people,
  pendingOpen: (chat: string) =>
    Boolean(pending?.list().some((i) => i.chat === chat) || pending?.busy(chat)),
  config: autoCfg,
});
onPendingExpired = (item) => auto.notePendingExpired(item);


const state: DaemonState = { paused: false, dryRun, startedAt: Date.now() };

const control = async (action: string, opts: { chat?: string } = {}): Promise<{ ok: boolean; message: string }> => {
  switch (action) {
    case "pause":
      state.paused = true;
      return { ok: true, message: "已暂停" };
    case "resume":
      state.paused = false;
      return { ok: true, message: "已继续" };
    case "restart":
      // 改完引擎代码要重启才能生效；而 supervisor 是以管理员权限跑的，
      // 普通权限的 shell 杀不掉它拉起来的 daemon（2026-11-19 实测 Stop-Process 静默失败）。
      // 所以给个自尽的开关：退出后 supervisor 2 分钟内会把它拉起来，代码就是新的。
      eventLog.append("note", { stage: "restart-requested", runId }, { src: "control" });
      setTimeout(() => process.exit(0), 1200);
      return { ok: true, message: "收到，1 秒后退出，等 supervisor 拉起新进程" };
    case "dry_run":
      actuator.setDryRun(true);
      state.dryRun = true;
      return { ok: true, message: "干跑模式" };
    case "wet":
      actuator.setDryRun(false);
      state.dryRun = false;
      return { ok: true, message: "恢复真发" };
    case "tick": {
      if (opts.chat) auto.forceChatOnce = opts.chat;
      const r = await exclusive("tick", () => auto.tick());
      state.lastTick = { at: Date.now(), acted: r.acted, reason: r.reason, replied: r.replied, chat: r.chat, source: r.source };
      return { ok: true, message: JSON.stringify(r) };
    }
    default:
      return { ok: false, message: `未知动作 ${action}` };
  }
};

const probe = async () => {
  const frame = await adb.screencap();
  const focus = await adb.focus();
  const guess = detectPage(decodeFrame(frame), focus);
  return { focus: focus.component, page: guess.page, online: true };
};

/** 进会话：点完必须核对标题，进错/认不出标题一律不发（见 src/daemon/navigate.ts）。 */
async function enterChat(name: string): Promise<boolean> {
  const result = await navigateEnterChat(
    { adb, injector, ocr, graph, ime, withIme: withAutomationIme, log: (m) => console.log(m) },
    name,
  );
  if (!result.ok) {
    console.log(`[enterChat] ${result.reason}`);
    eventLog.append("note", { stage: "enter-chat", chat: name, reason: result.reason ?? null }, { src: "handoff" });
  }
  return result.ok;
}

// 设备互斥：同一时刻只允许一个「长动作」（tick / 发送 / 读链接）碰手机
let deviceBusy = false;
let deviceBusySince = 0;
let deviceBusyLabel = "";
const BUSY_STALE_MS = 120000;

/**
 * 设备互斥。waitMs > 0 时排队等锁（send / read-link 这类「主模型等着」的动作必须等，
 * 不能像 tick 一样一撞到忙就放弃 —— 一放弃，模型那边就是一次静默的「没回成」）。
 */
async function exclusive<T>(label: string, fn: () => Promise<T>, waitMs = 0): Promise<T> {
  const deadline = Date.now() + waitMs;
  let waited = 0;
  for (;;) {
    const now = Date.now();
    if (deviceBusy && now - deviceBusySince > BUSY_STALE_MS) {
      console.log(`[lock] 强制释放疑似卡死的锁（${deviceBusyLabel}，${Math.round((now - deviceBusySince) / 1000)}s）`);
      deviceBusy = false;
    }
    if (!deviceBusy) break;
    if (Date.now() >= deadline) {
      throw new Error(`设备忙（${deviceBusyLabel} 正在跑，已等 ${Math.round(waited / 1000)}s）`);
    }
    await new Promise((r) => setTimeout(r, 400));
    waited = Date.now() - (deadline - waitMs);
  }
  deviceBusy = true;
  deviceBusySince = Date.now();
  deviceBusyLabel = label;
  try {
    return await fn();
  } finally {
    deviceBusy = false;
    deviceBusyLabel = "";
  }
}

// 掉线时的节奏：每 60s 试一次；自动重置 adb server 至少隔 30s；每 5 分钟明确告警一次
const OFFLINE_RETRY_MS = 60000;
const RECOVER_MIN_GAP_MS = 30000;
const ALERT_EVERY_MS = 5 * 60 * 1000;

/** adb server 重置后，注入器的端口转发也跟着没了，得重建（否则触摸链路是哑的） */
async function restoreForward(): Promise<void> {
  await adb.forward(INJECTOR_PORT, INJECTOR_PORT);
}

/**
 * 掉线时自动重启 adb server（kill-server → start-server → forward）。
 *
 * 这一步是「人手排查时唯一有用的一下」：能救 server 卡死、孤儿客户端占设备、
 * transport 被截断之后残留的 offline —— 也就是这几天反复出现的那些情况。
 * 设备接口整个不在（手机把 ADB 收走了）时它救不回来，那种只能等人重插线，所以照常告警。
 */
async function maybeRecoverDevice(reason: string): Promise<boolean> {
  const now = Date.now();
  if (now - lastRecoverAt < RECOVER_MIN_GAP_MS) return false;
  lastRecoverAt = now;
  try {
    // 重置和重建转发放在同一把锁里：中间不能被 tick / 发送插进来（那会抢设备）
    const r = await exclusive(
      "adb-recover",
      async () => {
        const res = await adb.recover();
        if (res.ok) {
          await restoreForward().catch((err: Error) => console.log(`[adb] 端口转发没重建起来：${err.message.slice(0, 120)}`));
        }
        return res;
      },
      30000,
    );
    console.log(`[adb] 自动恢复${r.ok ? "成功" : "失败"}（${reason}）：${r.log}`);
    return r.ok;
  } catch (err) {
    console.log(`[adb] 自动恢复没跑成：${(err as Error).message.slice(0, 160)}`);
    return false;
  }
}

type ReplyKind = { text?: string; stickerMood?: string; quoteText?: string };

// 回复带表情的节制：模型想带，也要过这两道（用户 2026-11-17：别每条都带）
const replyCfg = {
  stickerChance: fileConfig.reply?.stickerChance ?? 0.5,
  stickerCooldownMin: fileConfig.reply?.stickerCooldownMin ?? 10,
  /** 模型没给情绪时，引擎按文字猜一个补上（2026-11-19：爬山群 21 条全军覆没，全是裸文字） */
  stickerFallback: fileConfig.reply?.stickerFallback ?? true,
  /** 一条回复最多拆成几条短句发（0/1 = 不拆） */
  segmentsMax: Math.max(0, Math.min(12, Number(fileConfig.reply?.segmentsMax ?? 8))),
  /** 回复超过这么久以前的最后一条时，自动用「引用」再发（默认 3 分钟） */
  quoteAfterMs: Math.max(0, Number(fileConfig.reply?.quoteAfterMs ?? 5 * 60_000)),
};
const lastStickerAt = new Map<string, number>();

// 看图：只在主模型明确要看图时调一次（见 readImage）。用本地 qwen3-vl，图不进主模型上下文。
/**
 * DeepSeek 官方 API key：环境变量优先，其次 data/deepseek-key.txt。
 *
 * 为什么要单独一把（2026-11-23 用户提的）：主模型走的是百炼 token-plan 的
 * Anthropic 兼容口子，那边不吃图；DSH 里存的 `sk-sp-...` 也只能走它自己的网关
 * （我拿它直连 api.deepseek.com 试过，401）。所以识图/搜索要单独配一把
 * platform.deepseek.com 上创建的 key。
 */
function readDeepseekKey(): string {
  const env = String(process.env.DEEPSEEK_API_KEY ?? "").trim();
  if (env.startsWith("sk-") && !env.startsWith("sk-sp-")) return env;
  try {
    const fromFile = readFileSync(join(dataDir, "deepseek-key.txt"), "utf8").trim();
    if (fromFile.startsWith("sk-")) return fromFile;
  } catch {
    /* 没配就是没配 */
  }
  return "";
}

const deepseekKey = readDeepseekKey();

/**
 * 百炼（token-plan）的 key：DSH 已经在用它跑对话，这里直接复用。
 *
 * 为什么（2026-11-23 实测）：这个 OpenAI 兼容口子**支持图片输入** ——
 * qwen4-max 3.6 秒、qwen3.7-plus 4.9 秒，都能正确说出图里是什么；
 * 而 glm-5.2 会明确报「只支持文本」。所以识图不用另买 key，也不用本机 4B 小模型。
 */
function readBailianKey(): string {
  const env = String(process.env.BAILIAN_API_KEY ?? "").trim();
  if (env) return env;
  for (const name of ["bailian-key.txt", "dashscope-key.txt"]) {
    try {
      const k = readFileSync(join(dataDir, name), "utf8").trim();
      if (k) return k;
    } catch {
      /* 没配就继续 */
    }
  }
  return "";
}

const bailianKey = readBailianKey();

const vision = new VisionDescriber({
  // 优先级：百炼 qwen4-max（便宜快、已验证支持图片）> DeepSeek 官方 > 本机 ollama
  ...(bailianKey
    ? { provider: "bailian" as const, apiKey: bailianKey, baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", model: "qwen4-max" }
    : deepseekKey
      ? { provider: "deepseek" as const, apiKey: deepseekKey, baseUrl: "https://api.deepseek.com", model: "deepseek-flash" }
      : { provider: "ollama" as const, apiKey: "", url: fileConfig.ocr?.vlUrl, model: fileConfig.ocr?.vlModel }),
});



async function sendReply(
  chat: string,
  kind: ReplyKind,
): Promise<{ ok: boolean; reason?: string; textSent?: boolean; stickerSent?: boolean; mood?: string }> {
  return exclusive("send", () => sendReplyInner(chat, kind), 90000);
}

/**
 * v7.0：PC 优先的文本发送入口。
 *
 * 接管「无引用的纯文本」（单段/多段；模型显式给表情或兜底表情都行——文字走 PC，
 * 表情仍按原手机表情通道补发）。引用和「只发表情」仍走原来的手机路径。调用方已经持有 send 互斥锁，
 * 这里的手机兜底直接调 sendReplyInnerPhone，不再重复拿锁。
 *
 * 注意 inferMood 永远会返回一个兜底值（无语），所以不能用「推断出的 mood 为空」
 * 来判断能不能走 PC。PC 把文字发成功之后，仍按手机原路径的概率/冷却闸，决定要不要
 * 让手机**只补发一个表情**（text 为空，不会再发一遍文字）。
 */
interface PcStickerAttemptLite {
  status: "sent" | "not_sent" | "unknown";
  reason?: string;
  entryId?: string;
  slot?: number;
}

/** PC 表情发送（收藏面板 → 按情绪匹配库里那张 → 点格子 → 本地库确认）。 */
async function trySendPcSticker(chat: string, mood: string): Promise<PcStickerAttemptLite> {
  if (!pcSendRig || pcSendMode === "phone") return { status: "not_sent", reason: "PC 发送未启用" };
  if (stickers.size === 0) return { status: "not_sent", reason: "表情库为空" };
  const rig = pcSendRig;
  const baseline = await rig.dbVerifier.snapshot(chat);
  if (!baseline) return { status: "not_sent", reason: "PC 本地库取不到发送前水位" };
  const sender = new PcStickerSender({
    ui: rig.winUi,
    ocr: rig.titleOcr,
    library: stickers,
    workDir: pcShotsDir,
    switchChat: rig.switchChat,
    log: (stage, detail) => eventLog.append("note", { stage, ...detail }, { src: "pc-send" }),
  });
  try {
    return await sender.sendSticker(chat, mood, async () => await rig.dbVerifier.verifySticker(baseline));
  } catch (err) {
    return { status: "unknown", reason: `PC 表情发送异常：${String((err as Error)?.message ?? err).slice(0, 160)}` };
  }
}

async function sendReplyInner(
  chat: string,
  kind: ReplyKind,
): Promise<{ ok: boolean; reason?: string; textSent?: boolean; stickerSent?: boolean; mood?: string }> {
  const text = (kind.text ?? "").trim();
  const quoteText = String(kind.quoteText ?? "").trim();
  const isQuote = quoteText.length > 0;
  // 只发表情（没有文字）：也先走 PC 收藏面板；点格子之前明确失败才回退原来的手机技能。
  const pureMood = kind.stickerMood?.trim();
  if (pcSendRig && pcSendMode !== "phone" && text.length === 0 && pureMood) {
    const pcSticker = await trySendPcSticker(chat, pureMood);
    if (pcSticker.status === "sent") {
      lastStickerAt.set(chat, Date.now());
      eventLog.append(
        "note",
        { stage: "sticker-only-pc-sent", chat, mood: pureMood, id: pcSticker.entryId ?? null, slot: pcSticker.slot ?? null },
        { src: "handoff" },
      );
      return { ok: true, textSent: false, stickerSent: true, mood: pureMood };
    }
    if (pcSticker.status === "unknown") {
      const reason = `PC 表情发送后未确认：${pcSticker.reason ?? "未知原因"}`;
      eventLog.append("note", { stage: "sticker-only-pc-unknown", chat, mood: pureMood, reason }, { src: "handoff" });
      return { ok: false, reason, textSent: false, stickerSent: false, mood: pureMood };
    }
    eventLog.append(
      "note",
      { stage: "sticker-pc-fallback-phone", chat, mood: pureMood, reason: pcSticker.reason ?? null },
      { src: "handoff" },
    );
    return sendReplyInnerPhone(chat, { stickerMood: pureMood });
  }
  if (pcSendRig && pcSendMode !== "phone" && text.length > 0) {
    // 引用回复仍按原手机路径的语义：引用 + 整段正文一条消息，不再拆段。
    const segments = isQuote
      ? [text]
      : splitReplySegments(text, {
          ...(replyCfg.segmentsMax > 0 ? { maxSegments: replyCfg.segmentsMax } : { maxSegments: 0 }),
        });
    if (!isQuote && segments.length > 1) {
      eventLog.append(
        "note",
        { stage: "reply-segments", chat, n: segments.length, lens: describeSegments(segments), via: "pc" },
        { src: "handoff" },
      );
    }
    const rig = pcSendRig;
    const remaining = segments.slice();
    const total = segments.length;
    let sent = 0;
    // 一段一段走 PC；某一段在按 Enter 前明确失败 → 手机只补「还没发的那几段」。
    while (remaining.length > 0) {
      const segment = remaining[0]!;
      const label = total > 1 ? `${sent + 1}/${total}` : undefined;
      const logPc = (stage: string, detail: Record<string, unknown>) =>
        eventLog.append("note", { stage, ...detail, ...(label ? { segment: label } : {}) }, { src: "pc-send" });
      let baseline: PcSendBaseline | null = null;
      const pcTextSender: PcTextSender = {
        sendText: async (c, t) => {
          baseline = await rig.dbVerifier.snapshot(c);
          const uiSender = new PcWechatTextSender({
            ui: rig.winUi,
            ocr: rig.titleOcr,
            workDir: pcShotsDir,
            switchChat: rig.switchChat,
            ...(isQuote ? { quoteText } : {}),
            verifySent: async () => (baseline ? await rig.dbVerifier.verify(baseline, t, { quote: isQuote }) : "unknown"),
            log: logPc,
          });
          return uiSender.sendText(c, t);
        },
      };
      let phoneResult: { ok: boolean; reason?: string; textSent?: boolean; stickerSent?: boolean; mood?: string } | null = null;
      const routed = await sendTextWithFallback({
        chat,
        text: segment,
        mode: pcSendMode,
        pc: pcTextSender,
        phone: async () => {
          phoneResult = await sendReplyInnerPhone(chat, { ...kind, text: remaining.join("\n") });
          return phoneResult;
        },
        verifyByPcDb: async () => (baseline ? await rig.dbVerifier.verify(baseline, segment, { quote: isQuote }) : "unknown"),
        log: logPc,
      });
      if (routed.via === "phone") {
        return (
          phoneResult ?? {
            ok: routed.ok,
            ...(routed.reason ? { reason: routed.reason } : {}),
            textSent: Boolean(routed.textSent),
          }
        );
      }
      if (!routed.ok || !routed.textSent) {
        return { ok: false, ...(routed.reason ? { reason: routed.reason } : {}), textSent: sent > 0 };
      }
      sent++;
      remaining.shift();
    }
    if (isQuote) {
      eventLog.append("note", { stage: "reply-quote", chat, quote: quoteText.slice(0, 40), ok: true, via: "pc" }, { src: "handoff" });
    }
    // 全部段都由 PC 发出。后续只可能补一个表情（走原来的手机表情通道）。
    const mood = kind.stickerMood ?? (replyCfg.stickerFallback ? inferMood(text) : undefined);
    if (mood === undefined) return { ok: true, textSent: true, stickerSent: false };
    if (kind.stickerMood === undefined) eventLog.append("note", { stage: "sticker-mood-fallback", chat, mood }, { src: "handoff" });
    const last = lastStickerAt.get(chat) ?? 0;
    const cooldownMs = replyCfg.stickerCooldownMin * 60 * 1000;
    const cooling = cooldownMs > 0 && Date.now() - last < cooldownMs;
    const missChance = replyCfg.stickerChance < 1 && Math.random() >= replyCfg.stickerChance;
    if (cooling || missChance) {
      eventLog.append(
        "note",
        {
          stage: "sticker-gate",
          chat,
          skipped: cooling ? "cooldown" : "chance",
          cooldownMin: replyCfg.stickerCooldownMin,
          chance: replyCfg.stickerChance,
        },
        { src: "handoff" },
      );
      return { ok: true, textSent: true, stickerSent: false, mood };
    }
    const pcSticker = await trySendPcSticker(chat, mood);
    if (pcSticker.status === "sent") {
      lastStickerAt.set(chat, Date.now());
      eventLog.append(
        "note",
        { stage: "sticker-after-pc-sent", chat, mood, id: pcSticker.entryId ?? null, slot: pcSticker.slot ?? null },
        { src: "handoff" },
      );
      return { ok: true, textSent: true, stickerSent: true, mood };
    }
    if (pcSticker.status === "unknown") {
      const reason = `文字已发，PC 表情发送后未确认：${pcSticker.reason ?? "未知原因"}`;
      eventLog.append(
        "note",
        { stage: "sticker-after-pc-unknown", chat, textSent: true, stickerSent: false, mood, reason },
        { src: "handoff" },
      );
      // 可能已经发出去了；绝不能走手机重发（会双发表情）。文字本身已成功。
      return { ok: true, textSent: true, stickerSent: false, mood, reason };
    }
    eventLog.append(
      "note",
      { stage: "sticker-pc-fallback-phone", chat, mood, reason: pcSticker.reason ?? null },
      { src: "handoff" },
    );
    const stickerOnly = await sendReplyInnerPhone(chat, { stickerMood: mood });
    if (!stickerOnly.ok) {
      const reason = `文字已发，表情没发出去：${stickerOnly.reason ?? "未知原因"}`;
      eventLog.append("note", { stage: "sticker-after-pc-failed", chat, textSent: true, stickerSent: false, mood, reason }, { src: "handoff" });
      // PC 文字已经真发出去了：不能让上层把它当整条失败（否则 /say 返回 422、自动聊天的 send.failed
      // 都可能让人误以为文字没发而重试）。文字成功以 ok:true 记，表情失败只留在 reason/事件里。
      return { ok: true, textSent: true, stickerSent: false, mood, reason };
    }
    return { ok: true, textSent: true, stickerSent: Boolean(stickerOnly.stickerSent), mood };
  }
  return sendReplyInnerPhone(chat, kind);
}

async function sendReplyInnerPhone(
  chat: string,
  kind: ReplyKind,
): Promise<{ ok: boolean; reason?: string; textSent?: boolean; stickerSent?: boolean; mood?: string }> {
  // 发之前先唤醒屏幕：手机息屏时 enterChat 会一直失败，待办就卡在「已认领」上，
  // 表现就是「突然不说话了」（2026-12-04 真机：14:28 模型回了，发送卡在 sticker-page=list）。
  try {
    await adb.shell("input keyevent KEYCODE_WAKEUP", 15000);
    await new Promise((r) => setTimeout(r, 300));
  } catch {}

  if (!(await enterChat(chat))) return { ok: false, reason: `进不到会话「${chat}」` };

  let textSent = false;
  let stickerSent = false;
  let reason: string | undefined;

  // 先说话，再补一个表情（用户 2026-11-17：回复后可以带个对应情绪的表情）
  const text = (kind.text ?? "").trim();

  // 情绪：模型给了用模型的；没给就按文字兜底猜一个。
  // 2026-11-19 实测：当天 10 条回复里 7 条 mood=null（爬山群 10:40 之后全是裸文字），
  // 概率 0.8 / 冷却 5min 这两道闸一次都没触发 —— 根本没走到那一步。
  // 光在提示词里喊「默认带表情」不够：模型漏给就等于永远没有，兜底得落在引擎这边。
  const mood = kind.stickerMood ?? (replyCfg.stickerFallback && text ? inferMood(text) : undefined);
  if (kind.stickerMood === undefined && mood !== undefined) {
    eventLog.append("note", { stage: "sticker-mood-fallback", chat, mood }, { src: "handoff" });
  }

  if (text) {
    // 一句太长就拆成几条短句发（用户 2026-11-23：不是"连发两条"这种玩法，
    // 而是真人打字本来就这样）。拆的规矩见 src/text/split.ts。
    const segments = splitReplySegments(text, {
      // 0 = 不限：真人想说的多就拆成四五条，别拿一个数字卡死
      ...(replyCfg.segmentsMax > 0 ? { maxSegments: replyCfg.segmentsMax } : { maxSegments: 0 }),
    });
    const multi = segments.length > 1;
    if (multi) {
      eventLog.append(
        "note",
        { stage: "reply-segments", chat, n: segments.length, lens: describeSegments(segments) },
        { src: "handoff" },
      );
    }
    const quoteText = String(kind.quoteText ?? "").trim();
    if (quoteText) {
      const qskill = registry.get("wechat.send_quote");
      if (!qskill) return { ok: false, reason: "没有 wechat.send_quote 技能" };
      const qr = await withAutomationIme(async () => {
        const r = await skillsRunner.run(qskill, { quote: quoteText, text });
        return { ok: r.ok, reason: r.reason };
      });
      eventLog.append("note", { stage: "reply-quote", chat, quote: quoteText.slice(0, 40), ok: qr.ok, reason: qr.reason ?? null }, { src: "handoff" });
      if (!qr.ok) return { ok: false, reason: `引用回复失败：${qr.reason ?? "未知原因"}` };
      textSent = true;
    }
    const skill = registry.get(multi ? "wechat.send_texts" : "wechat.send_text");
    if (!quoteText) {
    if (!skill) return { ok: false, reason: `没有 ${multi ? "wechat.send_texts" : "wechat.send_text"} 技能` };
    const result = await withAutomationIme(async () => {
      const r = await skillsRunner.run(skill, multi ? { texts: segments.join("\n") } : { text });
      return { ok: r.ok, reason: r.reason };
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    textSent = true;
    }
  }

  // 回复里「顺带一个表情」要过概率 + 冷却；只发一个表情（不写字）不过闸，那是模型明确选择
  if (mood !== undefined && text) {
    const last = lastStickerAt.get(chat) ?? 0;
    const cooldownMs = replyCfg.stickerCooldownMin * 60 * 1000;
    const cooling = cooldownMs > 0 && Date.now() - last < cooldownMs;
    const missChance = replyCfg.stickerChance < 1 && Math.random() >= replyCfg.stickerChance;
    if (cooling || missChance) {
      eventLog.append(
        "note",
        {
          stage: "sticker-gate",
          chat,
          skipped: cooling ? "cooldown" : "chance",
          cooldownMin: replyCfg.stickerCooldownMin,
          chance: replyCfg.stickerChance,
        },
        { src: "handoff" },
      );
      if (textSent) return { ok: true, textSent, stickerSent: false, mood };
    }
  }

  // 发表情不走输入法，也不需要切 IME；但发完文字键盘还开着，
  // 表情按钮/面板的位置会被顶上去 —— 先收键盘（真机踩过：面板没打开，扫的是聊天区）
  if (mood !== undefined) {
    try {
      const imeDump = await adb.shell("dumpsys input_method", 20000);
      const shown = /mInputShown=true/.test(imeDump);
      eventLog.append("note", { stage: "ime-guard", shown, back: shown }, { src: "handoff" });
      if (shown) {
        await adb.shell("input keyevent KEYCODE_BACK", 15000);
        await new Promise((r) => setTimeout(r, 400));
      }
    } catch {
      // 收不掉就算了，下面的页面检查会兜底
    }
    // 发表情前必须确认还在会话页：BACK 不一定只收键盘 —— 很多时候发完文字键盘已经被
    // send_text 收掉，这一下 BACK 会把会话页一起退到列表，表情技能的前置条件「期望 chat」
    // 直接失败，于是「文字发出去了、表情永远发不出去」（2026-11-18 真机 18:48/18:49 两次）。
    const beforeSticker = detectPage(decodeFrame(await adb.screencap()), await adb.focus());
    eventLog.append("note", { stage: "sticker-page", page: beforeSticker.page }, { src: "handoff" });
    if (beforeSticker.page !== "chat" && !(await enterChat(chat))) {
      return {
        ok: textSent,
        reason: textSent ? `文字已发；退到 ${beforeSticker.page} 后进不回「${chat}」，表情没发` : `进不到会话「${chat}」`,
        textSent,
        mood,
      };
    }
    const skill = registry.get("wechat.send_sticker_mood");
    if (!skill) return { ok: textSent, reason: textSent ? "文字已发，但没有 send_sticker_mood 技能" : "没有 send_sticker_mood 技能", textSent, mood };
    const result = await skillsRunner.run(skill, { mood });
    if (!result.ok) {
      reason = textSent ? `文字已发，表情没发出去：${result.reason ?? "未知原因"}` : result.reason;
      return { ok: false, reason, textSent, stickerSent, mood };
    }
    stickerSent = true;
    lastStickerAt.set(chat, Date.now());
  }

  if (!textSent && !stickerSent) return { ok: false, reason: "text 和 stickerMood 都是空的" };
  return { ok: true, textSent, stickerSent, ...(mood !== undefined ? { mood } : {}) };
}

// ---- 主动搭话：谁决定开口是 dsh-speak-up 的事，这里只管「限额 + 真的发出去」 ----
const proactiveCfg = {
  maxPerHour: fileConfig.proactive?.maxPerHour ?? 2,
  maxPerDay: fileConfig.proactive?.maxPerDay ?? 6,
  minGapMs: fileConfig.proactive?.minGapMs ?? 20 * 60 * 1000,
  allowGroups: fileConfig.proactive?.allowGroups ?? false,
};
const proactiveTimes: number[] = [];

async function say(
  chat: string,
  kind: ReplyKind,
): Promise<{ ok: boolean; reason?: string; refused?: string }> {
  const now = Date.now();
  const qh = autoCfg.policy.quietHours ?? null;
  if (qh && inQuietHours(new Date(now).getHours(), qh)) {
    return { ok: false, refused: "quiet-hours", reason: `安静时段（${qh[0]}–${qh[1]} 点）不主动开口` };
  }
  const recentHour = proactiveTimes.filter((t) => now - t < 3600_000).length;
  const recentDay = proactiveTimes.filter((t) => now - t < 86400_000).length;
  const last = proactiveTimes[proactiveTimes.length - 1] ?? 0;
  if (recentHour >= proactiveCfg.maxPerHour) {
    return { ok: false, refused: "hour-cap", reason: `这一小时已经主动说过 ${recentHour} 次` };
  }
  if (recentDay >= proactiveCfg.maxPerDay) {
    return { ok: false, refused: "day-cap", reason: `今天已经主动说过 ${recentDay} 次` };
  }
  if (last && now - last < proactiveCfg.minGapMs) {
    return {
      ok: false,
      refused: "gap",
      reason: `距上次主动开口还不到 ${Math.round(proactiveCfg.minGapMs / 60000)} 分钟`,
    };
  }
  const kindOf = world.chat(chat).kind === "unknown" ? detectChatKind(chat) : world.chat(chat).kind;
  if (kindOf === "group" && !proactiveCfg.allowGroups) {
    return { ok: false, refused: "group", reason: "主动搭话默认不进群（proactive.allowGroups=false）" };
  }

  try {
    const result = await exclusive("say", () => sendReplyInner(chat, kind), 45000);
    if (result.ok) {
      proactiveTimes.push(Date.now());
      if (proactiveTimes.length > 200) proactiveTimes.splice(0, proactiveTimes.length - 200);
      eventLog.append(
        "send.succeeded",
        { chat, via: "proactive", ...(kind.text ? { text: kind.text } : { stickerMood: kind.stickerMood }) },
        { src: "proactive" },
      );
    } else {
      eventLog.append("note", { stage: "proactive", chat, error: result.reason ?? "发送失败" }, { src: "proactive" });
    }
    return result;
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** 读链接：进会话 → 先试微信自带 AI 摘要 → 不行再读正文 → 回到会话 */
async function readLink(chat: string, which?: number): Promise<{ ok: boolean; text?: string; reason?: string; via?: string }> {
  return exclusive("read-link", () => readLinkInner(chat, which), 30000);
}

function collectText(outputs: Record<string, unknown>): string {
  const chunks: string[] = [];
  for (const value of Object.values(outputs)) {
    const text = (value as { text?: unknown } | null)?.text;
    if (typeof text === "string" && text.trim()) chunks.push(text.trim());
  }
  return chunks.join("\n---\n");
}

/** 摘要这条路走不通时，先退回会话页，正文技能的前置条件要求停在 chat。 */
async function backToChat(maxSteps = 3): Promise<boolean> {
  for (let i = 0; i < maxSteps; i++) {
    const frame = await adb.screencap();
    const guess = detectPage(decodeFrame(frame), await adb.focus());
    if (guess.page === "chat") return true;
    await adb.shell("input keyevent KEYCODE_BACK", 15000);
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function readLinkInner(chat: string, which?: number): Promise<{ ok: boolean; text?: string; reason?: string; via?: string }> {
  // PC 快路径：消息库的链接应用消息里带 URL，直接抓文章正文，不用切手机界面。
  if (pc) {
    try {
      const chats = await pc.listChats(80);
      const summary = chats.find((c) => sameChatName(c.name, chat) || c.id === chat);
      if (summary) {
        const read = await pc.readChat(summary, 120);
        const links = read.messages.filter((m) => /^https?:\/\//i.test(m.linkUrl ?? ""));
        const want = Math.max(1, Math.round(Number(which) || 1));
        const m = links[links.length - want];
        if (m?.linkUrl) {
          const got = await fetchArticleText(m.linkUrl);
          if (got.ok && got.text) {
            eventLog.append("note", { stage: "read-link-pc", chat, localId: m.localId, ok: true, chars: got.text.length }, { src: "handoff" });
            return { ok: true, text: got.text.slice(0, 6000), via: "pc-article" };
          }
          eventLog.append("note", { stage: "read-link-pc", chat, localId: m.localId, ok: false, reason: got.reason ?? "正文为空" }, { src: "handoff" });
        }
      }
    } catch (err) {
      eventLog.append("note", { stage: "read-link-pc", chat, error: String((err as Error)?.message ?? err).slice(0, 160) }, { src: "handoff" });
    }
  }
  if (!(await enterChat(chat))) return { ok: false, reason: `进不到会话「${chat}」` };
  const params = which ? { which } : {};

  // AI 摘要是捷径：快一倍、文字也更干净；但有的文章没有这个按钮（视频/非公众号），要能退
  const summary = registry.get("wechat.read_summary");
  if (summary) {
    const result = await skillsRunner.run(summary, params);
    const text = collectText(result.outputs);
    if (result.ok && text) return { ok: true, text: text.slice(0, 6000), via: "summary" };
    eventLog.append("note", { stage: "read-link", chat, fallback: "article", reason: result.reason ?? "摘要为空" }, { src: "handoff" });
    if (!(await backToChat())) return { ok: false, reason: `摘要读不到，也退不回会话：${result.reason ?? "未知"}` };
  }

  const skill = registry.get("wechat.read_article");
  if (!skill) return { ok: false, reason: "没有 read_article 技能" };
  const result = await skillsRunner.run(skill, params);
  const text = collectText(result.outputs);
  if (!result.ok && !text) return { ok: false, reason: result.reason };
  return { ok: true, text: text.slice(0, 6000), via: "article" };
}

/**
 * 看一眼会话里的图片（对方发的），让本地视觉模型描述出来。
 *
 * 为什么要按需（2026-11-23 用户提的）：OCR 把聊天里的图片统一标成「[图片]」是为了不混乱，
 * 但主模型就只知道「他发了张图」，接话只能瞎猜。每张都描述又太贵 —— 所以做成工具：
 * 只在主模型觉得「得看看这张图」的时候调一次。
 */
/**
 * PC 缓存里没有缩略图时的兜底：看 PC 微信当前窗口里对方发的图片气泡截图，交给视觉模型。
 * 只在 PC 发送 UI 可用时启用；任何失败都返回 ok:false，让上层继续原手机读图路径。
 */
async function readImageFromPcScreen(
  chat: string,
  which?: number,
): Promise<{ ok: boolean; text?: string; kind?: string; reason?: string }> {
  const rig = pcSendRig;
  if (!rig) return { ok: false, reason: "PC 发送 UI 未启用" };
  const shotPath = join(dataDir, "tmp", `pc-image-screen-${Date.now()}.png`);
  try {
    const f = await rig.winUi.focus();
    if (!f.ok) return { ok: false, reason: `PC 聚焦失败：${f.error ?? "unknown"}` };
    let shot = await rig.winUi.screenshot(shotPath);
    if (!shot.ok || !shot.path || !shot.w || !shot.h) return { ok: false, reason: `PC 截图失败：${shot.error ?? "unknown"}` };
    let png = readFileSync(shot.path);
    let title = await readChatTitle(rig.titleOcr, png, shot.w, shot.h);
    if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) {
      const sw = await rig.switchChat(chat);
      if (!sw.ok) return { ok: false, reason: `PC 切会话失败：${sw.reason ?? "unknown"}` };
      await new Promise((r) => setTimeout(r, 500));
      shot = await rig.winUi.screenshot(shotPath);
      if (!shot.ok || !shot.path || !shot.w || !shot.h) return { ok: false, reason: `PC 切会话后截图失败：${shot.error ?? "unknown"}` };
      png = readFileSync(shot.path);
      title = await readChatTitle(rig.titleOcr, png, shot.w, shot.h);
      if (!title.ok || normalizeChatTitle(title.title) !== normalizeChatTitle(chat)) return { ok: false, reason: "PC 会话标题核对失败" };
    }
    const w = shot.w, h = shot.h;
    // 先把聊天区滚回底部（最新那张图一般在下边）。
    try { await rig.winUi.scroll(Math.round(w * 0.55), Math.round(h * 0.4), -15); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    const area = { x: Math.round(w * 0.33), y: Math.round(h * 0.09), w: Math.round(w * 0.67), h: Math.round(h * 0.69) };
    const want = Math.max(1, Math.round(Number(which) || 1));
    let chosen: { rect: { x: number; y: number; w: number; h: number } } | null = null;
    let bmp: ReturnType<typeof decodeBitmap> | null = null;
    for (let tries = 0; tries < 3 && !chosen; tries++) {
      const again = await rig.winUi.screenshot(shotPath);
      if (!again.ok || !again.path) return { ok: false, reason: `PC 页面截图失败：${again.error ?? "unknown"}` };
      bmp = decodeBitmap(readFileSync(again.path));
      const bubbles = findImageBubbles(bmp, area, { minSize: 60 }).filter((b) => b.side === "left");
      if (bubbles.length >= want) { chosen = bubbles[bubbles.length - want]!; break; }
      if (tries < 2) {
        const sc = await rig.winUi.scroll(Math.round(w * 0.55), Math.round(h * 0.4), 12);
        if (!sc.ok) break;
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    if (!chosen || !bmp) return { ok: false, reason: "PC 屏幕当前视区没有找到对方的图片气泡" };
    const piece = crop(bmp, chosen.rect);
    const pieceFile = join(dataDir, "tmp", `pc-image-screen-piece-${Date.now()}.png`);
    writeFileSync(pieceFile, encodeBitmap(piece));
    const r = await vision.describeFile(pieceFile);
    eventLog.append("note", { stage: "read-image-pc-screen", chat, ok: r.ok, chars: r.text?.length ?? 0, rect: chosen.rect }, { src: "handoff" });
    if (r.ok) return { ok: true, text: r.text, kind: "pc-screen-image" };
    return { ok: false, reason: r.text || "视觉模型没有返回描述" };
  } catch (err) {
    const reason = String((err as Error)?.message ?? err).slice(0, 160);
    eventLog.append("note", { stage: "read-image-pc-screen", chat, ok: false, reason }, { src: "handoff" });
    return { ok: false, reason };
  }
}

async function readImage(
  chat: string,
  which?: number,
  opts: { localId?: number; hash?: string; at?: number } = {},
): Promise<{ ok: boolean; text?: string; reason?: string; kind?: string; rect?: { x: number; y: number; w: number; h: number } }> {
  let hash = opts.hash;
  let localId = opts.localId;
  let at = opts.at;
  // 手动调 wechat_read_image 时插件只传 chat/which，没有 localId/hash：
  // 从 PC 本地库最近的图片消息里补全，让「按需看图」也优先走 PC 缓存快路径。
  if ((!hash || !localId) && pc) {
    try {
      const chats = await pc.listChats(80);
      const summary = chats.find((c) => sameChatName(c.name, chat) || c.id === chat);
      if (summary) {
        const read = await pc.readChat(summary, 160);
        const imgs = read.messages.filter((m) => m.from === "other" && (m.text.startsWith("[图片") || m.type === "图片"));
        const want = Math.max(1, Math.round(Number(which) || 1));
        const m = imgs[imgs.length - want];
        if (m) {
          hash = createHash("md5").update(String(summary.id)).digest("hex");
          localId = m.localId;
          at = m.at || at;
          eventLog.append("note", { stage: "read-image-pc-lookup", chat, which: want, localId: m.localId, ok: true }, { src: "handoff" });
        }
      }
    } catch (err) {
      eventLog.append("note", { stage: "read-image-pc-lookup", chat, error: String((err as Error)?.message ?? err) }, { src: "handoff" });
    }
  }
  // PC 快路径：缓存里的缩略图是明文 jpg，文件名带 local_id，直接看，2 秒内出结果。
  if (hash && localId) {
    const hit = findLocalImage(hash, localId, { ...(at ? { at } : {}) });
    if (hit) {
      try {
        const r = await vision.describeFile(hit.path);
        eventLog.append(
          "note",
          { stage: "read-image-pc", chat, localId, ok: r.ok, chars: r.text.length, file: hit.path },
          { src: "handoff" },
        );
        if (r.ok) return { ok: true, text: r.text, kind: "pc-image" };
      } catch (err) {
        eventLog.append("note", { stage: "read-image-pc", chat, error: (err as Error).message }, { src: "handoff" });
      }
    }
  }
  // 第二步 PC 快路径：缓存里没缩略图，就直接看 PC 窗口里对方发的图片气泡（截图裁块 → 本地视觉）。
  if (pcSendRig) {
    const viaScreen = await readImageFromPcScreen(chat, which);
    if (viaScreen.ok) return viaScreen;
    eventLog.append("note", { stage: "read-image-pc-screen-miss", chat, reason: viaScreen.reason ?? "unknown" }, { src: "handoff" });
  }
  if (!(await enterChat(chat))) return { ok: false, reason: `进不到会话「${chat}」` };
  // 先滚到最底：最新那张图通常在最下面。不滚的话，进会话看到的是上次停留的位置，
  // 新图直接在第一屏之外 —— 真机 2026-12-02 就是这么判「这一屏没看到图片」的。
  await scrollToBottom(adb, 2).catch(() => {});
  let frame = await adb.screencap();
  const bmp = decodeFrame(frame);
  const area = rectOf(graph, "chat", "message_area", bmp.width, bmp.height);
  // 只看对方发的：自己的图没有信息量，而且常常是引用别人的
  let bubbles = findImageBubbles(bmp, area).filter((b) => b.side === "left");
  if (bubbles.length === 0) {
    // 还是没看到：往上翻两屏找更早的图（对方可能连发了几张，最新一张在屏幕上方）
    for (let i = 0; i < 2; i++) {
      const x = Math.round(bmp.width / 2);
      await adb.shell(`input swipe ${x} ${Math.round(bmp.height * 0.33)} ${x} ${Math.round(bmp.height * 0.75)} 220`, 15000);
      await new Promise((r) => setTimeout(r, 350));
    }
    frame = await adb.screencap();
    const bmp2 = decodeFrame(frame);
    bubbles = findImageBubbles(bmp2, area).filter((b) => b.side === "left");
    if (bubbles.length === 0) return { ok: false, reason: "这一屏没看到对方发的图片（要往上翻）" };
  }
  const n = which === undefined ? 1 : Math.max(1, Math.min(bubbles.length, Math.round(Number(which) || 1)));
  const bubble = bubbles[bubbles.length - n]!;

  // 先按「人看图的顺序」来：点开气泡 → 全屏预览 → 截原图 → 退回会话。
  // 聊天里那个只是缩略图（真机 354×264），直接识别细节全丢（2026-11-23 用户指出）。
  let piece = crop(bmp, bubble.rect);
  let opened = false;
  // 只有「大图」才点开：聊天里的照片/截图是大气泡（真机 600+ 宽），
  // 表情和小程序卡片是小气泡 —— 点它们会弹表情商店/小程序，白跑一趟
  // （2026-11-23 实测点了一个 204×158 的，开的是 WxaLiteAppLiteUI 小游戏容器）。
  // 两个条件一起看，才敢点：
  //   ① 够宽（≥42% 屏宽）：聊天里的照片/截图一般是 600~800 宽，表情 200~400
  //   ② 不像正方形：表情包几乎都是 1:1（真机 356×356），点它会弹表情商店/小程序
  // 2026-11-23 实测：356×356 的贴纸够宽但点下去开的是 WxaLiteAppLiteUI；
  // 而且表情本来就是原图，缩略图识别没损失，只有照片才需要点开看细节。
  const w = bubble.rect.w;
  const h = bubble.rect.h;
  const bigEnough = w >= Math.round(bmp.width * 0.3) && Math.abs(w - h) > Math.max(w, h) * 0.08;
  try {
    const cx = Math.round(bubble.rect.x + bubble.rect.w / 2);
    const cy = Math.round(bubble.rect.y + bubble.rect.h / 2);
    if (bigEnough) await actuator.tapPoint(cx, cy, 60);
    let focusAfterTap = "";
    for (let i = 0; i < (bigEnough ? 6 : 1); i++) {
      await new Promise((r) => setTimeout(r, 450));
      const f = await adb.focus();
      focusAfterTap = f.component;
      if (/gallery|imagepreview|imageviewer/i.test(f.component)) {
        opened = true;
        break;
      }
    }
    eventLog.append(
      "note",
      { stage: "read-image-tap", chat, which: n, at: { cx, cy }, big: bigEnough, focus: focusAfterTap, opened },
      { src: "handoff" },
    );
    // 不管有没有点开，都必须回到会话页 —— 点开的可能是小程序/表情商店
    if (!opened && bigEnough) {
      for (let i = 0; i < 3; i++) {
        const now = detectPage(decodeFrame(await adb.screencap()), await adb.focus());
        if (now.page === "chat") break;
        await adb.shell("input keyevent KEYCODE_BACK", 15000);
        await new Promise((r) => setTimeout(r, 500));
      }
      const settled = detectPage(decodeFrame(await adb.screencap()), await adb.focus());
      if (settled.page !== "chat") await enterChat(chat);
    }
    if (opened) {
      await new Promise((r) => setTimeout(r, 500));
      const big = decodeFrame(await adb.screencap());
      const box = contentBounds(big, { margin: 2 });
      if (box && box.w >= 120 && box.h >= 120) piece = crop(big, box);
      eventLog.append(
        "note",
        { stage: "read-image-open", chat, which: n, thumb: `${bubble.rect.w}x${bubble.rect.h}`, full: `${piece.width}x${piece.height}` },
        { src: "handoff" },
      );
      // 退回会话页；退不回去就重新进（别把手机留在预览页）
      await adb.shell("input keyevent KEYCODE_BACK", 15000);
      await new Promise((r) => setTimeout(r, 600));
      const back = detectPage(decodeFrame(await adb.screencap()), await adb.focus());
      if (back.page !== "chat") await enterChat(chat);
    }
  } catch (err) {
    eventLog.append("note", { stage: "read-image-open", chat, error: (err as Error).message }, { src: "handoff" });
  }
  const maxW = Number(fileConfig.ocr?.vlMaxWidth ?? 720);
  const scaled = piece.width > maxW ? resizeBitmap(piece, maxW) : piece;
  try {
    const r = await vision.describe(scaled);
    eventLog.append(
      "note",
      { stage: "read-image", chat, which: n, w: piece.width, h: piece.height, opened, ok: r.ok, chars: r.text.length },
      { src: "handoff" },
    );
    if (!r.ok) return { ok: false, reason: "视觉模型没看出内容" };
    return { ok: true, text: r.text, kind: "image", rect: { x: bubble.rect.x, y: bubble.rect.y, w: bubble.rect.w, h: bubble.rect.h } };
  } catch (err) {
    eventLog.append("note", { stage: "read-image", chat, error: (err as Error).message }, { src: "handoff" });
    return { ok: false, reason: `识图失败：${(err as Error).message}` };
  }
}

const daemon = await startDaemonServer(
  { world, auto, registry, runner: skillsRunner, eventLog, eventFile, state, control, probe, pending, sendReply, readLink, readImage: (chat: string, which?: number, opts?: { localId?: number; hash?: string; at?: number }) =>
      exclusive("read-image", () => readImage(chat, which, opts), 60000), say, recall: (chat: string, query: string) => auto.recall(chat, query), memoryOf: (chat: string) => auto.memoryOf(chat), onReplied: (chat: string, text: string) => auto.noteSent(chat, text), opportunities: () => auto.opportunities(), noteMemory: (chat: string, payload: unknown) => auto.noteMemory(chat, payload as Parameters<typeof auto.noteMemory>[1]), allowPendingInject: flag("allow-pending-inject"), exclusive, stickers, token: fileConfig.token,
    // v6 Phase 0：/health 里报数据层状态（灰度对账第一眼看这里）
    ...(dbHandle
      ? {
          db: {
            stats: () => {
              try {
                return dbHandle.stats();
              } catch (err) {
                // 关闭中的那一瞬间 /health 还在被轮询：报错别把整个健康检查打成 500
                return { ok: false, error: (err as Error).message };
              }
            },
          },
        }
      : dbError
        ? { db: { error: dbError } }
        : {}),
    // 交接路径（/pending/reply）发出去之后也要挂同一个冷却，否则引擎自己发和
    // 主模型发是两套节奏：交接那边不冷却，就会同一会话连着叫醒好几次。
    perChatCooldownMs: autoCfg.perChatCooldownMs, maxReplyChars: autoCfg.policy.maxReplyChars,
    // 判「这条不接」之后冷却多久再看下一批。默认 5 分钟（server 里的 DEFAULT_SKIP_COOLDOWN_MS），
    // 真机上群里一热，5 分钟攒 20 条、再来还是判不接 —— 看着就是一小时没人（2026-11-20 用户连问三次）。
    quoteAfterMs: replyCfg.quoteAfterMs,
    ...(typeof fileConfig.reply?.skipCooldownMin === "number"
      ? { skipCooldownMs: Math.max(0, fileConfig.reply.skipCooldownMin) * 60_000 }
      : {}),
  },
  { port },
);

console.log(
  JSON.stringify(
    {
      ok: true,
      eventLog: eventFile,
      runId,
      http: `http://127.0.0.1:${daemon.port}`,
      intervalSec,
      dryRun,
      vision: vision.provider(),
      search: deepseekKey ? "deepseek" : "bing",
      brain: brain.name,
      pc: { mode: pcConfig.mode, available: Boolean(pc) },
      policy: autoCfg.policy,
      db: dbHandle
        ? { enabled: true, file: dbHandle.file, version: dbHandle.version }
        : { enabled: Boolean(dbEnabled), ...(dbError ? { error: dbError } : {}) },
      once,
    },
    null,
    2,
  ),
);

if (once) {
  const result = await auto.tick();
  console.log(JSON.stringify(result, null, 2));
  await daemon.close();
  process.exit(result.acted ? 0 : 2);
}

let timer: NodeJS.Timeout | null = null;
let stopping = false;

/**
 * v6 Phase 0 维护：每小时清一次 90 天前的原文，每天 VACUUM INTO 一份冷备份。
 * 备份按「当天文件已存在就跳过」判重 —— 进程当天重启多次也只留一份。
 * 失败只记事件：维护不能影响聊天。
 */
let lastDbMaintainAt = 0;
const DB_MAINTAIN_EVERY_MS = 60 * 60 * 1000;
function maybeMaintainDb(): void {
  if (!dbHandle) return;
  const now = Date.now();
  if (now - lastDbMaintainAt < DB_MAINTAIN_EVERY_MS) return;
  lastDbMaintainAt = now;
  try {
    const purged = dbHandle.purgeOldMessages(dbRetentionDays, now);
    const d = new Date(now);
    const pad = (n: number) => String(n).padStart(2, "0");
    const dayKey = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    const backupDir = fileConfig.db?.backupDir ? resolve(fileConfig.db.backupDir) : join(dirname(dbFile), "backup");
    let backup: string | undefined;
    if (!existsSync(join(backupDir, `mimicd-${dayKey}.db`))) {
      backup = dbHandle.backup(backupDir);
    }
    eventLog.append("note", { stage: "db-maintain", purged, ...(backup ? { backup } : {}), retentionDays: dbRetentionDays }, { src: "db" });
  } catch (err) {
    eventLog.append("note", { stage: "db-maintain", error: (err as Error).message }, { src: "db" });
  }
}
/**
 * 这一拍之后等多久再跑下一拍。
 *
 * v4 的 PC 读取是毫秒级（读库 + 解码），没道理还跟着 OCR 的 20s 节奏走 ——
 * 消息进库到引擎看见，原来最坏 20s，现在可以压到 pc.pollMs（默认 4s）。
 * OCR 那一路完全不变：还是 --interval（默认 20s），因为一次 tick 真要占设备 6–8s。
 */
let tickWaitMs = intervalSec * 1000;
function pickTickWait(source?: "pc" | "ocr"): number {
  const poll = pcConfig.pollMs ?? 0;
  if (pc && pcConfig.mode !== "ocr" && source === "pc" && poll > 0) {
    return Math.max(1000, poll);
  }
  return intervalSec * 1000;
}

async function loop(): Promise<void> {
  if (stopping) return;
  if (state.paused) {
    timer = setTimeout(loop, tickWaitMs);
    return;
  }
  try {
    if (deviceBusy) {
      timer = setTimeout(loop, tickWaitMs);
      return;
    }
    const result = await exclusive("tick", () => auto.tick());
    if (offlineStrikes > 0) {
      console.log(`[tick] 设备恢复（掉线 ${offlineStrikes} 轮后）`);
      offlineStrikes = 0;
      offlineSinceAt = 0;
    }
    state.lastTick = { at: Date.now(), acted: result.acted, reason: result.reason, replied: result.replied, chat: result.chat, source: result.source };
    // 这一拍走的是 PC 就用 pc.pollMs 的节奏，退回 OCR 就回到 --interval
    tickWaitMs = pickTickWait(result.source);
    world.save(); // 每轮落盘：强杀进程时也不至于丢光会话状态
    maybeMaintainDb(); // v6：DB 保留期清理 + 每日备份（内部一小时/一天各一次）
    // 没有白名单未读 → 顺手做一次收藏巡检（不然红点被读掉后永远收不到新表情）
    if (
      !result.acted &&
      /没有未读|未读都不在白名单/.test(result.reason) &&
      (pending?.size ?? 0) === 0 && // 有待办在等主模型时别抢设备
      Date.now() - lastCollectPass > COLLECT_EVERY_MS
    ) {
      lastCollectPass = Date.now();
      try {
        await exclusive("collect-pass", collectPass);
      } catch (err) {
        console.log(`[collect-pass] 出错：${(err as Error).message}`);
      }
    }
    console.log(`[tick] ${new Date().toISOString()} source=${result.source ?? "-"} acted=${result.acted} replied=${result.replied ?? false} chat=${result.chat ?? "-"} ${result.reason} (${result.ms}ms)`);
  } catch (err) {
    const message = (err as Error).message;
    const kind = classifyDeviceError(message);
    // 命令被我们半路掐断（超时 / 超 buffer）也算掉线：adb server 那边大概率已经卡了
    const killedMidway = err instanceof AdbError && err.recoverable;
    if (kind !== "none" || killedMidway) {
      offlineStrikes++;
      if (offlineStrikes === 1) {
        offlineSinceAt = Date.now();
        console.log(
          `[tick] 设备掉线（第 1 次，${killedMidway ? "adb 被强杀" : kind}）：${message.slice(0, 140)} —— ` +
            `每 ${OFFLINE_RETRY_MS / 1000}s 重试，必要时自动重启 adb server`,
        );
      }
      // reconnect 只救「server 还知道这台设备」的情况，先试一下便宜的那步
      if (kind === "offline") await adb.exec(["reconnect", "offline"]).catch(() => Buffer.alloc(0));
      // 命令被强杀 → server 大概已经卡了，立刻重置；单纯掉线 → 第 2 轮再动手，别为一次抖动反复 kill
      if (killedMidway || offlineStrikes >= 2) {
        const ok = await maybeRecoverDevice(killedMidway ? "命令被强杀" : kind);
        if (ok) console.log("[tick] adb server 已重置，下一轮应该能连上");
      }
      const now = Date.now();
      if (now - lastAlertAt >= ALERT_EVERY_MS) {
        lastAlertAt = now;
        const mins = Math.max(1, Math.round((now - (offlineSinceAt || now)) / 60000));
        console.log(
          `[alert] 手机不可用 ${mins} 分钟（第 ${offlineStrikes} 轮）：${message.slice(0, 120)} —— ` +
            `自动重置救不回来就得人看一眼：USB 线、手机是否亮屏、USB 调试开关`,
        );
      }
    } else {
      console.log(`[tick] 出错：${message}`);
    }
  }
  if (!stopping) timer = setTimeout(loop, offlineStrikes > 0 ? OFFLINE_RETRY_MS : tickWaitMs);
}

const shutdown = async () => {
  stopping = true;
  if (timer) clearTimeout(timer);
  world.save();
  // 关库前先 checkpoint 一下，WAL 里的尾巴落进主文件（进程后面被强杀也不丢最近写入）
  try {
    dbHandle?.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    dbHandle?.close();
  } catch (err) {
    console.error(`[db] 关闭失败：${(err as Error).message}`);
  }
  eventLog.close();
  // 收掉还在跑的 adb 客户端：孤儿 adb.exe 会一直占着设备，下次启动就是「no devices」
  const killed = await adb.killAllChildren().catch(() => 0);
  if (killed > 0) console.log(`[adb] 退出前清掉 ${killed} 条 adb 客户端`);
  await daemon.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("SIGBREAK", () => void shutdown());

void loop();
