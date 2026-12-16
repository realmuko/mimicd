/**
 * 引擎的 HTTP 接口：给插件（DSH）、监控页、人用的。
 *
 * 契约（DECISIONS D5）：只监听 127.0.0.1；受理 ≠ 发出，
 * 执行结果从 /events 里读；引擎离线时调用方只读降级，不许自己发。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { readEvents } from "../eventlog.ts";
import type { EventLog } from "../eventlog.ts";
import type { SkillRegistry } from "../skills/registry.ts";
import type { SkillRunner } from "../skills/runner.ts";
import type { World } from "../world/state.ts";
import type { AutoChat } from "./autochat.ts";
import type { PendingItem, PendingQueue } from "./pending.ts";
import { normalizePlan } from "./plan.ts";
import type { StickerLibrary } from "../stickers/library.ts";

/** 交接回复成功后的每会话冷却：和 DEFAULT_AUTOCHAT.perChatCooldownMs 保持一致 */
const DEFAULT_HANDOFF_COOLDOWN_MS = 5 * 60 * 1000;
/** 「这条不接」之后的短冷却：默认 5 分钟 */
const DEFAULT_SKIP_COOLDOWN_MS = 5 * 60 * 1000;

/** 只清「这条待办真正处理到的时间点之前」的欠账；在处理期间新进来的消息留着下一拍。 */
function clearHandled(world: { dropUnsent(chat: string, pred: (m: { at?: number }) => boolean): number; clearUnsent(chat: string): void }, chat: string, messages: Array<{ at?: number }>) {
  const cut = Math.max(0, ...messages.map((m) => Number(m.at ?? 0)).filter((n) => n > 0));
  if (cut > 0) world.dropUnsent(chat, (m) => (m.at ?? 0) <= cut);
  else world.clearUnsent(chat);
}

/** 发送必须有时限：手机卡住时不能把 DSH 的整轮 turn 挂死（2026-12-09 实测挂了 10 小时）。 */
const SEND_TIMEOUT_MS = 180_000;
function sendWithTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("发送超时（180s），这一拍先放弃")), SEND_TIMEOUT_MS)),
  ]);
}

export interface DaemonState {
  paused: boolean;
  dryRun: boolean;
  startedAt: number;
  lastTick?: { at: number; acted: boolean; reason: string; replied?: boolean; chat?: string; source?: "pc" | "ocr" };
}

export interface DaemonDeps {
  world: World;
  auto: AutoChat;
  registry: SkillRegistry;
  runner: SkillRunner;
  eventLog: EventLog;
  eventFile: string;
  state: DaemonState;
  /** 控制：暂停/继续/干跑/立即跑一轮 */
  control: (action: string, opts?: { chat?: string }) => Promise<{ ok: boolean; message: string }>;
  /** 设备与页面现状 */
  probe: () => Promise<{ focus: string; page: string; online: boolean }>;
  /** 交接模式下的待回复队列 */
  pending?: PendingQueue;
  /** 交接回复：文本或表情 */
  sendReply?: (
    chat: string,
    kind: { text?: string; stickerMood?: string },
  ) => Promise<{
    ok: boolean;
    reason?: string;
    textSent?: boolean;
    stickerSent?: boolean;
    /** 实际用到的情绪（模型给的，或引擎兜底猜的）；诊断「到底带没带表情」看这个 */
    mood?: string;
  }>;
  /** 主动搭话：dsh-speak-up 掷中后由主模型调过来，引擎负责限额与发送 */
  say?: (chat: string, kind: { text?: string; stickerMood?: string }) => Promise<{ ok: boolean; reason?: string; refused?: string }>;
  /** 读链接（交接模式的「眼睛」） */
  readLink?: (chat: string, which?: number) => Promise<{ ok: boolean; text?: string; reason?: string }>;
  /** 看一眼会话里的图片（对方发的），返回视觉模型的描述 */
  readImage?: (
    chat: string,
    which?: number,
    opts?: { localId?: number; hash?: string; at?: number },
  ) => Promise<{ ok: boolean; text?: string; reason?: string; kind?: string; rect?: { x: number; y: number; w: number; h: number } }>;
  /** 表情库（/stickers 给主模型看「现在有哪些情绪可用」） */
  stickers?: StickerLibrary;
  /** 允许 POST /pending/inject（只在本地测链路时打开） */
  allowPendingInject?: boolean;
  /** 回忆：按关键词翻这个会话的事实/话题/旧消息（只读） */
  recall?: (chat: string, query: string) => unknown;
  /** 记忆面板：看这个会话存了哪些事实/话题/日记（只读） */
  memoryOf?: (chat: string) => unknown;
  /** 主动搭话的机会（只读：答应过的事 / 没答的问题） */
  opportunities?: () => unknown;
  /** 主模型主动记一条记忆（事实必须带原话） */
  noteMemory?: (chat: string, payload: unknown) => unknown;
  /**
   * /pending/reply 成功后给这个会话挂的冷却（毫秒）。
   * 默认 5 分钟，和 DEFAULT_AUTOCHAT.perChatCooldownMs 一致；装配处可以传
   * autoCfg.perChatCooldownMs，让「自动回」和「交接回」共用一个节奏。
   */
  perChatCooldownMs?: number;
  /** /pending/skip 之后的短冷却（毫秒），默认 5 分钟 */
  skipCooldownMs?: number;
  /** 最后一条消息超过这么久（毫秒）就用引用回复；0=关 */
  quoteAfterMs?: number;
  /**
   * 交接回复写回世界之后的可选钩子（装配处接：落盘、记账、同步 pending 等）。
   * 回写本身在 server 里做完了；这个回调只是给 Lead 留的扩展点。
   */
  onReplied?: (chat: string, text: string) => void | Promise<void>;
  /** 设备互斥：/intent 也是「碰手机」的动作，必须和 tick 排同一条队 */
  exclusive?: <T>(label: string, fn: () => Promise<T>) => Promise<T>;
  token?: string;
  /** 单条回复字符上限（计划校验用） */
  maxReplyChars?: number;
  /**
   * v6 Phase 0：数据层。给了就在 /health 里报镜像条数（灰度对账第一眼）；
   * 没开 / 打开失败时传 `{ error }` 说明原因，别让「没数据」看起来像「都正常」。
   */
  db?: { stats?: () => unknown; error?: string };
}

export interface DaemonServer {
  server: Server;
  close: () => Promise<void>;
  port: number;
}

export async function startDaemonServer(deps: DaemonDeps, opts: { port: number; host?: string }): Promise<DaemonServer> {
  const host = opts.host ?? "127.0.0.1";
  const server = createServer((req, res) => {
    void handle(req, res, deps);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => resolve());
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;

  return {
    server,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const DASHBOARD_HTML = "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>mimicd · 运行状态</title>\n<style>\n  :root{--ink:#16202e;--muted:#5b6b80;--line:#d7dee8;--bg:#f5f7fb;--blue:#2f6df6;--green:#15906b;--red:#c0392b}\n  *{box-sizing:border-box}\n  body{margin:0;background:var(--bg);font-family:\"Microsoft YaHei\",system-ui,sans-serif;color:var(--ink)}\n  .wrap{max-width:1180px;margin:0 auto;padding:20px}\n  h1{font-size:20px;margin:0 0 4px}\n  .sub{color:var(--muted);font-size:12px;margin-bottom:14px}\n  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}\n  .card{background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px 12px}\n  .card .k{font-size:11px;color:var(--muted);margin-bottom:4px}\n  .card .v{font-size:14px;font-weight:600;word-break:break-all}\n  .toolbar{display:flex;gap:8px;align-items:center;margin:14px 0 8px;font-size:12px;color:var(--muted)}\n  button{border:1px solid var(--line);background:#fff;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer}\n  button:hover{border-color:var(--blue);color:var(--blue)}\n  table{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:12.5px}\n  th,td{padding:7px 9px;border-bottom:1px solid #eef1f6;text-align:left;vertical-align:top}\n  th{background:#fafbfd;color:var(--muted);font-weight:600;font-size:11.5px}\n  tr:last-child td{border-bottom:none}\n  .t{color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}\n  .kind{white-space:nowrap}\n  .k-intent{color:var(--blue)} .k-send{color:var(--green)} .k-note{color:#c46a12} .k-msg{color:#6d4ad6}\n  .noise{display:none}\n  .ok{color:var(--green)} .bad{color:var(--red)}\n</style></head><body><div class=\"wrap\">\n<h1>mimicd · 运行状态</h1>\n<div class=\"sub\">每 3 秒自动刷新 · 原始数据：<a href=\"/health\">/health</a> · <a href=\"/state\">/state</a> · <a href=\"/pending\">/pending</a> · <a href=\"/stickers\">/stickers</a> · <a href=\"/events?limit=200\">/events</a></div>\n\n<div class=\"cards\">\n  <div class=\"card\"><div class=\"k\">引擎</div><div class=\"v\" id=\"engine\">—</div></div>\n  <div class=\"card\"><div class=\"k\">设备</div><div class=\"v\" id=\"device\">—</div></div>\n  <div class=\"card\"><div class=\"k\">上一轮</div><div class=\"v\" id=\"tick\">—</div></div>\n  <div class=\"card\"><div class=\"k\">待办</div><div class=\"v\" id=\"pending\">—</div></div>\n</div>\n\n<div class=\"toolbar\">\n  <button id=\"btnPause\">暂停</button><button id=\"btnResume\">继续</button>\n  <label style=\"margin-left:8px\"><input type=\"checkbox\" id=\"showAll\"> 显示全部（动作/截图/消息）</label>\n  <span id=\"status\" style=\"margin-left:auto\"></span>\n</div>\n\n<table><thead><tr><th style=\"width:86px\">时间</th><th style=\"width:140px\">类型</th><th>内容 / 原因</th></tr></thead>\n<tbody id=\"rows\"></tbody></table>\n</div>\n<script>\nvar KIND = {\n  \"intent.decided\":[\"决定\",\"k-intent\",1],\n  \"intent.pending\":[\"挂起待办\",\"k-intent\",1],\n  \"intent.skipped\":[\"跳过\",\"k-intent\",1],\n  \"send.succeeded\":[\"发出\",\"k-send\",1],\n  \"send.failed\":[\"发送失败\",\"k-send\",1],\n  \"message.seen\":[\"看到消息\",\"k-msg\",0],\n  \"action.executed\":[\"动作\",\"\",0],\n  \"action.verified\":[\"动作完成\",\"\",0],\n  \"frame.captured\":[\"截图\",\"\",0],\n  \"plan.planned\":[\"计划\",\"\",0],\n  \"note\":[\"备注\",\"k-note\",1]\n};\nfunction esc(s){return String(s==null?\"\":s).replace(/[&<>\"]/g,function(c){return {\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\"}[c];});}\nfunction summary(e){\n  var d=e.data||{};\n  if(e.kind===\"intent.decided\") return (d.chat||\"\")+\" · 回复=\"+d.reply+\" · \"+(d.reason||\"\");\n  if(e.kind===\"intent.pending\") return (d.chat||\"\")+\" · 已交给主模型\";\n  if(e.kind===\"intent.skipped\") return (d.chat||\"\")+\" · \"+(d.reason||\"\");\n  if(e.kind===\"send.succeeded\") return (d.chat||\"\")+\" · \"+(d.text?(\"文字：\"+d.text):\"\")+(d.stickerMood?(\" 表情：\"+d.stickerMood):\"\");\n  if(e.kind===\"message.seen\") return (d.chat||\"\")+\" · \"+(d.from===\"me\"?\"我\":\"对方\")+\"：\"+(d.text||\"\");\n  if(e.kind===\"action.executed\") return (d.kind||\"\")+\" (\"+(d.detail&&d.detail.x!=null?d.detail.x+\",\"+d.detail.y:\"\")+\")\";\n  if(e.kind===\"action.verified\") return (d.skill?(\"技能 \"+d.skill+\" \"+(d.ok?\"成功\":\"失败\")+\" \"+(d.reason||\"\")):(d.check||\"\")+\" \"+(d.ok?\"ok\":\"fail\"));\n  if(e.kind===\"frame.captured\") return (d.tag||\"\")+\" \"+(d.page||\"\")+\" 未读行=\"+(d.unreadRows!=null?d.unreadRows:\"\");\n  if(e.kind===\"plan.planned\") return \"技能 \"+(d.skill||\"\")+\" \"+JSON.stringify(d.params||{});\n  if(e.kind===\"note\") return (d.stage||d.op||\"\")+\" \"+JSON.stringify(d);\n  return JSON.stringify(d);\n}\nfunction ref(id){return document.getElementById(id);}\nfunction refresh(){\n  fetch(\"/health\").then(function(r){return r.json();}).then(function(h){\n    var e = ref(\"engine\");\n    e.textContent = (h.ok?\"在线\":\"离线\")+\" · \"+(h.paused?\"已暂停\":\"运行中\")+\" · 已跑 \"+Math.round((h.uptimeMs||0)/1000)+\"s\";\n    e.className=\"v \"+(h.ok?\"ok\":\"bad\");\n    ref(\"device\").textContent = (h.device&&h.device.online?\"在线\":\"离线\")+\" · \"+(h.device&&h.device.page||\"\")+\" · \"+(h.device&&h.device.focus||\"\").split(\"/\").pop();\n    var t=h.lastTick;\n    ref(\"tick\").textContent = t? (new Date(t.at).toLocaleTimeString(\"zh-CN\",{hour12:false})+\" · \"+(t.acted?\"有动作\":\"不动\")+\" · \"+(t.reason||\"\")) : \"还没有跑过\";\n  }).catch(function(){ref(\"engine\").textContent=\"连不上引擎\";});\n  fetch(\"/pending\").then(function(r){return r.json();}).then(function(p){\n    var items=(p.items||[]);\n    ref(\"pending\").textContent = items.length===0? \"无\" : items.map(function(x){return x.chat+\"（\"+x.kind+\"）\";}).join(\"、\");\n  }).catch(function(){});\n  fetch(\"/events?limit=160\").then(function(r){return r.json();}).then(function(j){\n    var all=(j.events||[]).slice(-120).reverse();\n    var showAll=ref(\"showAll\").checked;\n    var html=\"\";\n    var lastSeqAt=0;\n    for(var i=0;i<all.length;i++){\n      var e=all[i]; var meta=KIND[e.kind]||[e.kind,\"\",1];\n      var noise = meta[2]===0 || (e.kind===\"note\" && ((e.data||{}).wait || (e.data||{}).region));\n      if(!showAll && noise) continue;\n      var t=new Date(e.t||e.time).toLocaleTimeString(\"zh-CN\",{hour12:false});\n      html += \"<tr class='\"+(meta[2]===0?\"noise\":\"\")+\"'><td class='t'>\"+t+\"</td><td class='kind \"+meta[1]+\"'>\"+esc(meta[0])+\"</td><td>\"+esc(summary(e))+\"</td></tr>\";\n    }\n    ref(\"rows\").innerHTML = html || \"<tr><td colspan=3 style='color:#888'>还没有事件</td></tr>\";\n    ref(\"status\").textContent = \"最后刷新 \" + new Date().toLocaleTimeString(\"zh-CN\",{hour12:false}) + \" · 当前 run \" + (j.run||\"\");\n  }).catch(function(){});\n}\nfunction control(action){ fetch(\"/control\",{method:\"POST\",headers:{\"content-type\":\"application/json\"},body:JSON.stringify({action:action})}).then(refresh); }\nref(\"btnPause\").onclick=function(){control(\"pause\");};\nref(\"btnResume\").onclick=function(){control(\"resume\");};\nref(\"showAll\").onchange=refresh;\nrefresh(); setInterval(refresh,3000);\n</script></body></html>\n"; // 运行状态页（GET /），每 3 秒自动刷新

async function handle(req: IncomingMessage, res: ServerResponse, deps: DaemonDeps): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const send = (code: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
    res.end(text);
  };

  // 可选 token（放在 Authorization: Bearer 或 ?token=）
  if (deps.token) {
    const header = String(req.headers.authorization ?? "");
    const given = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token");
    if (given !== deps.token) return send(401, { ok: false, error: "unauthorized" });
  }

  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/dash")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(DASHBOARD_HTML);
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      const probe = await deps.probe().catch(() => ({ focus: "", page: "unknown", online: false }));
      return send(200, {
        ok: true,
        paused: deps.state.paused,
        dryRun: deps.state.dryRun,
        uptimeMs: Date.now() - deps.state.startedAt,
        lastTick: deps.state.lastTick ?? null,
        device: probe,
        // v4.0：这一轮到底在用 PC 本地库还是截图 OCR，以及 PC 数据源的健康情况。
        // 没有它的话，PC 悄悄退回 OCR 时人只能从事件流里猜。
        source: sourceView(deps.auto),
        // v6 Phase 0：数据层是否启用、镜像里现在有多少行。打开失败时给 error。
        db: deps.db
          ? deps.db.error
            ? { ok: false, error: deps.db.error }
            : { ok: true, ...(deps.db.stats ? { stats: deps.db.stats() } : {}) }
          : { ok: false, disabled: true },
        run: deps.eventLog.run,
      });
    }

    if (req.method === "GET" && url.pathname === "/state") {
      return send(200, {
        ok: true,
        paused: deps.state.paused,
        dryRun: deps.state.dryRun,
        world: deps.world.snapshot(),
      });
    }

    if (req.method === "GET" && url.pathname === "/events") {
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? "100")));
      const all = readEvents(deps.eventFile, { afterSeq: Number.isFinite(afterSeq) ? afterSeq : 0 });
      return send(200, { ok: true, run: deps.eventLog.run, events: all.slice(-limit) });
    }

    if (req.method === "GET" && url.pathname === "/stickers") {
      if (!deps.stickers) return send(200, { ok: true, total: 0, moods: {}, items: [] });
      const items = deps.stickers.list().map((e) => ({
        mood: e.mood,
        tags: e.tags,
        funny: e.funny,
        collected: Boolean(e.collectedAt),
        sends: e.sends.length,
      }));
      return send(200, { ok: true, total: items.length, moods: deps.stickers.moodCounts(), items });
    }

    if (req.method === "GET" && url.pathname === "/skills") {
      return send(200, {
        ok: true,
        issues: deps.registry.issues,
        skills: [...deps.registry.skills.values()].map((s) => ({
          id: s.id,
          version: s.version,
          title: s.title,
          intent: s.intent,
          idempotency: s.idempotency,
        })),
      });
    }

    if (req.method === "POST" && url.pathname === "/intent") {
      const body = await readJson(req);
      const skill = String(body["skill"] ?? "");
      const params = (body["params"] ?? {}) as Record<string, unknown>;
      const { skill: resolved, params: parsed } = deps.registry.resolve(skill, params);
      const run = () => deps.runner.run(resolved, parsed);
      const result = deps.exclusive ? await deps.exclusive("intent", run) : await run();
      return send(result.ok ? 200 : 422, { ok: result.ok, result });
    }

    if (req.method === "GET" && url.pathname === "/pending") {
      if (!deps.pending) return send(200, { ok: true, items: [], note: "未开启交接模式" });
      return send(200, { ok: true, items: deps.pending.list() });
    }

    // 测试用：不等真消息也能验「引擎挂起 → 会话唤醒 → 主模型回话」这一整条链。
    // 只监听 127.0.0.1，且必须显式打开（默认关），不会在产线路径上被误用。
    if (req.method === "POST" && url.pathname === "/say") {
      if (!deps.say) return send(400, { ok: false, error: "没有配置主动搭话" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "");
      const text = String(body["text"] ?? "").trim();
      const stickerMood = body["stickerMood"] === undefined ? undefined : String(body["stickerMood"]);
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      if (!text && stickerMood === undefined) return send(400, { ok: false, error: "text 或 stickerMood 至少给一个" });
      const result = await deps.say(chat, {
        ...(text ? { text } : {}),
        ...(stickerMood !== undefined ? { stickerMood } : {}),
      });
      if (!result.ok) {
        deps.eventLog.append("note", { stage: "proactive", chat, refused: result.refused ?? null, reason: result.reason ?? null }, { src: "proactive" });
        return send(422, { ok: false, error: result.reason ?? "发不出去", refused: result.refused });
      }
      return send(200, { ok: true, chat, text: text || `[表情:${stickerMood}]` });
    }

    if (req.method === "POST" && url.pathname === "/memory/note") {
      if (!deps.noteMemory) return send(400, { ok: false, error: "没有配置记忆" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "").trim();
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      return send(200, deps.noteMemory(chat, body));
    }

    if (req.method === "GET" && url.pathname === "/opportunities") {
      if (!deps.opportunities) return send(400, { ok: false, error: "没有配置机会列表" });
      return send(200, { ok: true, items: deps.opportunities() });
    }

    if (req.method === "GET" && url.pathname === "/memory") {
      if (!deps.memoryOf) return send(400, { ok: false, error: "没有配置记忆" });
      const chat = String(url.searchParams.get("chat") ?? "").trim();
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      return send(200, deps.memoryOf(chat));
    }

    if (req.method === "POST" && url.pathname === "/recall") {
      if (!deps.recall) return send(400, { ok: false, error: "没有配置回忆" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "").trim();
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      return send(200, deps.recall(chat, String(body["query"] ?? "")));
    }

    if (req.method === "POST" && url.pathname === "/pending/inject") {
      if (!deps.pending) return send(400, { ok: false, error: "未开启交接模式" });
      if (!deps.allowPendingInject) return send(403, { ok: false, error: "测试注入没打开（启动时加 --allow-pending-inject）" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "");
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      const rawMessages = Array.isArray(body["messages"]) ? body["messages"] : [];
      const messages = rawMessages
        .map((m) => {
          const rec = m as Record<string, unknown>;
          return {
            from: (String(rec["from"] ?? "other") === "me" ? "me" : "other") as "me" | "other",
            text: String(rec["text"] ?? ""),
          };
        })
        .filter((m) => m.text);
      if (messages.length === 0) return send(400, { ok: false, error: "messages 不能为空" });
      const kindRaw = String(body["kind"] ?? "dm");
      const item = deps.pending.add({
        chat,
        kind: kindRaw === "group" ? "group" : "dm",
        needsJudgment: body["needsJudgment"] === true,
        messages,
      });
      deps.eventLog.append("intent.pending", { chat, id: item.id, injected: true }, { src: "handoff" });
      return send(200, { ok: true, item });
    }

    if (req.method === "POST" && url.pathname === "/pending/wake") {
      if (!deps.pending) return send(400, { ok: false, error: "未开启交接模式" });
      const body = await readJson(req);
      const id = String(body["id"] ?? "");
      const ok = deps.pending.markWoken(id);
      return send(ok ? 200 : 404, { ok });
    }

    if (req.method === "POST" && url.pathname === "/pending/reply") {
      if (!deps.pending) return send(400, { ok: false, error: "未开启交接模式" });
      if (!deps.sendReply) return send(400, { ok: false, error: "没有配置发送器" });
      const body = await readJson(req);
      const id = String(body["id"] ?? "");
      const text = String(body["text"] ?? "").trim();
      const stickerMood = body["stickerMood"] === undefined ? undefined : String(body["stickerMood"]);
      const item = deps.pending.claim(id);
      if (!item) return send(404, { ok: false, error: `没有待回复项 ${id}（可能已过期）` });
      if (!text && stickerMood === undefined) {
        deps.pending.release(id);
        return send(400, { ok: false, error: "text 或 stickerMood 至少给一个" });
      }
      // 隔得久的消息用「引用」回复：手机端长按气泡选引用（wechat.send_quote）
      const quoteAfterMs = deps.quoteAfterMs ?? 0;
      const lastOther = [...item.messages].reverse().find((m) => m.from === "other" && m.text && !m.text.startsWith("["));
      const lastOtherAt = Number((lastOther as { at?: number } | undefined)?.at ?? item.createdAt);
      const shouldQuote =
        body["quote"] !== false &&
        quoteAfterMs > 0 &&
        !!lastOther?.text &&
        Date.now() - lastOtherAt >= quoteAfterMs;
      const kind = {
        ...(shouldQuote ? { quoteText: lastOther!.text } : {}),
        ...(text ? { text } : {}),
        ...(stickerMood !== undefined ? { stickerMood } : {}),
      };
      let result;
      try {
        result = await sendWithTimeout(deps.sendReply(item.chat, kind));
      } catch (err) {
        deps.pending.release(id);
        deps.eventLog.append("note", { stage: "send-timeout", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        return send(504, { ok: false, error: (err as Error).message });
      }
      // 文字已经发出去了 → 这次交接就算成功，绝不能 release 待办。
      // 回归（2026-11-20 / 11-21）：主模型给了「文字 + 表情」，文字发成功、表情那步失败，
      // sendReply 返回 ok:false + textSent:true；旧代码在这里 release，待办退回队列 →
      // 桥接认为没处理，再叫醒一次 → 同一条消息又发一遍，群里就看到两遍。
      const textWentOut = result.textSent === true;
      if (!result.ok && !textWentOut) {
        deps.pending.release(id);
        return send(422, { ok: false, error: result.reason ?? "发送失败" });
      }
      if (!result.ok && textWentOut) {
        deps.eventLog.append(
          "note",
          { stage: "handoff-partial", chat: item.chat, error: result.reason ?? null, keptPending: true },
          { src: "handoff" },
        );
      }
      const textSent = result.textSent ?? Boolean(text);
      const stickerSent = result.stickerSent ?? (stickerMood !== undefined && !text);
      deps.pending.finish(id, text || `[表情:${stickerMood}]`);

      // T1：交接路径也必须回写世界。
      // 旧插件的坑：发送走的是「主模型给文本 → 引擎发」，发送成功后没有记 repliedTo / 冷却，
      // 于是 policy 里 minGapMs、maxPerHour、repliedTo、每会话冷却在产线路径上全部失效 ——
      // 主模型连着叫几次，引擎就会对着同一条消息回好几次。
      const sentText = text || `[表情:${stickerMood}]`;
      const now = Date.now();
      try {
        const lastOtherId = latestOtherMessageId(deps.world, item);
        deps.world.markReplied(item.chat, lastOtherId, now, sentText, {
          ...(stickerSent && (result.mood ?? stickerMood) ? { sticker: String(result.mood ?? stickerMood) } : {}),
        });
        deps.world.patch(item.chat, { cooldownUntil: now + (deps.perChatCooldownMs ?? DEFAULT_HANDOFF_COOLDOWN_MS) });
        // 回过的消息要从待补发队列里删掉：不清的话下一拍又当欠账捞出来问一遍 ——
        // 真机上同一个群的 9 条刚回完，下一轮又「补发 9 条」跑去问主模型。
        // 回完直接清空这个会话的欠账：只删「本批出现过」的，会把没进批的旧账留到下一拍，
        // 于是同一批旧消息被反复叫醒、反复回（2026-12-04 用户：「突然开始乱回话」）。
        const owed = deps.world.peekUnsent(item.chat).length;
        clearHandled(deps.world, item.chat, item.messages);
        deps.world.save();
        if (owed > 0) {
          deps.eventLog.append("note", { stage: "handoff-clear-unsent", chat: item.chat, cleared: owed }, { src: "handoff" });
        }
        deps.eventLog.append(
          "note",
          {
            stage: "handoff-writeback",
            chat: item.chat,
            repliedTo: lastOtherId ?? null,
            cooldownMs: deps.perChatCooldownMs ?? DEFAULT_HANDOFF_COOLDOWN_MS,
            // 主模型有没有给表情、最后到底发出去没有：排查「一直不带表情」第一眼看这两行
            // （mood=null 且 usedMood 有值 = 模型漏给、引擎兜底猜的；usedMood 有值但 stickerSent=false = 闸/面板没成）
            mood: stickerMood ?? null,
            usedMood: result.mood ?? stickerMood ?? null,
            stickerSent,
          },
          { src: "handoff" },
        );
      } catch (err) {
        // 已经发出去了，回写失败不能反过来说「没回成」；落一条事件方便排查
        deps.eventLog.append("note", { stage: "handoff-writeback", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
      }
      if (deps.onReplied) {
        try {
          await deps.onReplied(item.chat, sentText);
        } catch (err) {
          deps.eventLog.append("note", { stage: "onReplied", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        }
      }

      deps.eventLog.append(
        "send.succeeded",
        {
          chat: item.chat,
          ...(textSent && text ? { text } : {}),
          // 用实际发出去的那个情绪（模型给的，或引擎兜底猜的）。
          // 以前这里只记模型给的那个，兜底发出去的表情在日志里看不出来 ——
          // 排查「怎么老发同一张」时一脸茫然（2026-11-19 22 点爬山群）。
          ...(stickerSent && (result.mood ?? stickerMood) ? { stickerMood: result.mood ?? stickerMood } : {}),
          via: "handoff",
        },
        { src: "handoff" },
      );
      const sentLabel = [textSent && text ? text : "", stickerSent && stickerMood ? `[表情:${stickerMood}]` : ""]
        .filter(Boolean)
        .join(" + ");
      return send(200, {
        ok: true,
        id,
        chat: item.chat,
        text: sentLabel || "（已发送）",
        // 文字成功、表情没成：告诉调用方实情，但别让它当成失败去重发
        ...(result.ok ? {} : { warning: result.reason ?? "表情没发出去", stickerSent: false }),
      });
    }

    if (req.method === "POST" && url.pathname === "/pending/plan") {
      if (!deps.pending) return send(400, { ok: false, error: "没有待回复队列" });
      if (!deps.sendReply) return send(400, { ok: false, error: "没有配置发送" });
      const body = await readJson(req);
      const id = String(body["id"] ?? "").trim();
      const check = normalizePlan(body["plan"] ?? body, {
        ...(deps.maxReplyChars ? { maxReplyChars: deps.maxReplyChars } : {}),
      });
      if (!id) return send(400, { ok: false, error: "id 不能为空" });
      if (!check.ok || !check.plan) return send(400, { ok: false, error: check.error ?? "计划不合法" });
      const plan = check.plan;
      const item = deps.pending.claim(id);
      if (!item) return send(404, { ok: false, error: `没有待回复项 ${id}（可能已过期）` });

      if (!plan.speak) {
        deps.pending.finish(id, "(skip)");
        deps.eventLog.append("intent.skipped", { chat: item.chat, id, reason: plan.reason ?? "这一轮不说" }, { src: "handoff" });
        const now = Date.now();
        // v6 Phase 0.4：模型层 skip 也要留痕（silences.stage=model_skip），和引擎 gate 分开统计
        deps.world.addSilence({
          chat: item.chat,
          stage: "model_skip",
          thought: String(plan.reason ?? "这一轮不说"),
          windowStart: item.createdAt,
          windowEnd: now,
          createdAt: now,
        });
        try {
          deps.world.patch(item.chat, { cooldownUntil: now + (deps.skipCooldownMs ?? DEFAULT_SKIP_COOLDOWN_MS) });
          clearHandled(deps.world, item.chat, item.messages);
          deps.world.save();
        } catch (err) {
          deps.eventLog.append("note", { stage: "plan-skip-writeback", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        }
        return send(200, { ok: true, id, skipped: true });
      }

      const sent: string[] = [];
      for (let i = 0; i < plan.messages.length; i++) {
        const m = plan.messages[i]!;
        const wait = m.afterMs ?? 0;
        if (i > 0 && wait > 0) await new Promise((r) => setTimeout(r, wait));
        const kind = {
          ...(m.text ? { text: m.text } : {}),
          ...(m.stickerMood ? { stickerMood: m.stickerMood } : {}),
        };
        let result;
      try {
        result = await sendWithTimeout(deps.sendReply(item.chat, kind));
      } catch (err) {
        deps.pending.release(id);
        deps.eventLog.append("note", { stage: "send-timeout", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        return send(504, { ok: false, error: (err as Error).message });
      }
        const wentOut = result.ok || result.textSent === true;
        if (!wentOut) {
          if (sent.length === 0) {
            deps.pending.release(id);
            return send(422, { ok: false, error: result.reason ?? "发送失败" });
          }
          break;
        }
        const label = m.text ?? `[表情:${m.stickerMood ?? ""}]`;
        sent.push(label);
        deps.eventLog.append(
          "send.succeeded",
          { chat: item.chat, text: label, via: "plan", part: i + 1, parts: plan.messages.length },
          { src: "handoff" },
        );
      }

      deps.pending.finish(id, sent[sent.length - 1] ?? "");
      const now = Date.now();
      try {
        const lastOtherId = latestOtherMessageId(deps.world, item);
        const lastPart = plan.messages[plan.messages.length - 1];
        deps.world.markReplied(item.chat, lastOtherId, now, sent[sent.length - 1], {
          ...(lastPart?.stickerMood ? { sticker: lastPart.stickerMood } : {}),
          result: sent.length === plan.messages.length ? "sent" : "partial",
        });
        deps.world.patch(item.chat, {
          cooldownUntil: now + (deps.perChatCooldownMs ?? DEFAULT_HANDOFF_COOLDOWN_MS),
          ...(plan.topic ? { topic: plan.topic } : {}),
          wantToSay: plan.wantToSay,
        });
        clearHandled(deps.world, item.chat, item.messages);
        deps.world.save();
      } catch (err) {
        deps.eventLog.append("note", { stage: "plan-writeback", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
      }
      if (deps.onReplied) {
        try {
          await deps.onReplied(item.chat, sent[sent.length - 1] ?? "");
        } catch (err) {
          deps.eventLog.append("note", { stage: "onReplied", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        }
      }
      deps.eventLog.append(
        "plan.executed",
        {
          chat: item.chat,
          id,
          parts: sent.length,
          topic: plan.topic ?? null,
          reason: plan.reason ?? null,
          know: plan.know ?? null,
          intent: plan.intent ?? null,
        },
        { src: "handoff" },
      );
      return send(200, { ok: true, id, sent });
    }

    if (req.method === "POST" && url.pathname === "/pending/skip") {
      const body = await readJson(req);
      const id = String(body["id"] ?? "");
      const reason = String(body["reason"] ?? "");
      const item = deps.pending?.skip(id);
      if (item) {
        deps.eventLog.append("intent.skipped", { chat: item.chat, id, reason }, { src: "handoff" });
        // v6 Phase 0.4：模型层 skip（wechat_skip_pending 带 reason）→ silences(stage=model_skip)
        deps.world.addSilence({
          chat: item.chat,
          stage: "model_skip",
          thought: reason || "（没给理由）",
          windowStart: item.createdAt,
          windowEnd: Date.now(),
        });
        // 「这条不接」也要挂一个短冷却：否则下一拍又扫到同一条未读，再来问一遍主模型，
        // 事件流里就是同一个会话每分钟被叫醒一次（旧插件 wakeCooldown 的意义）。
        const now = Date.now();
        try {
          deps.world.patch(item.chat, { cooldownUntil: now + (deps.skipCooldownMs ?? DEFAULT_SKIP_COOLDOWN_MS) });
          // 判过「不接」的消息要从待补发队列里删掉：留着的话冷却一过又会被捞出来问一遍，
          // 5 分钟一次、一小时上限 20 次 —— 全在问同一批已经明确不接的垃圾消息。
          const shown = new Set(item.messages.map((m) => `${m.from}\u0000${m.text}`));
          const dropped = deps.world.dropUnsent(item.chat, (m) => shown.has(`${m.from}\u0000${m.text}`));
          if (dropped > 0) {
            deps.eventLog.append("note", { stage: "skip-clear-unsent", chat: item.chat, dropped }, { src: "handoff" });
          }
          deps.world.save();
        } catch (err) {
          deps.eventLog.append("note", { stage: "skip-writeback", chat: item.chat, error: (err as Error).message }, { src: "handoff" });
        }
      }
      return item ? send(200, { ok: true, id }) : send(404, { ok: false, error: "没有这个待回复项" });
    }

    if (req.method === "POST" && url.pathname === "/observe/image") {
      if (!deps.readImage) return send(400, { ok: false, error: "没有配置看图" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "");
      const which = body["which"] === undefined ? undefined : Number(body["which"]);
      const localId = body["localId"] === undefined ? undefined : Number(body["localId"]);
      const hash = body["hash"] === undefined ? undefined : String(body["hash"]);
      const at = body["at"] === undefined ? undefined : Number(body["at"]);
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      const result = await deps.readImage(chat, which, {
        ...(Number.isFinite(localId) && localId ? { localId } : {}),
        ...(hash ? { hash } : {}),
        ...(Number.isFinite(at) && at ? { at } : {}),
      });
      return send(result.ok ? 200 : 422, result);
    }

    if (req.method === "POST" && url.pathname === "/observe/link") {
      if (!deps.readLink) return send(400, { ok: false, error: "没有配置读链接" });
      const body = await readJson(req);
      const chat = String(body["chat"] ?? "");
      const which = body["which"] === undefined ? undefined : Number(body["which"]);
      if (!chat) return send(400, { ok: false, error: "chat 不能为空" });
      const result = await deps.readLink(chat, which);
      deps.eventLog.append("note", { stage: "read-link", chat, ok: result.ok }, { src: "handoff" });
      return send(result.ok ? 200 : 422, result);
    }

    if (req.method === "POST" && url.pathname === "/control") {
      const body = await readJson(req);
      const action = String(body["action"] ?? "");
      const result = await deps.control(action, { chat: body["chat"] ? String(body["chat"]) : undefined });
      return send(result.ok ? 200 : 400, result);
    }

    if (req.method === "POST" && url.pathname === "/tick") {
      const result = await deps.auto.tick();
      deps.state.lastTick = {
        at: Date.now(),
        acted: result.acted,
        reason: result.reason,
        replied: result.replied,
        chat: result.chat,
        source: result.source,
      };
      return send(200, { ok: true, result });
    }

    return send(404, { ok: false, error: `没有这个接口：${req.method} ${url.pathname}` });
  } catch (err) {
    return send(500, { ok: false, error: (err as Error).message });
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * /health 的 source 段：active = 引擎最近一轮实际用的感知源，pc = 最近一次 PC health 快照。
 *
 * 还没跑过 tick（或跑的是 v3 老版本引擎）时没有 pcHealth，pc.ok 就报 false ——
 * 宁可说「没确认过」，也别假装 PC 能用。
 */
function sourceView(auto: AutoChat): {
  active: "pc" | "ocr";
  pc: {
    ok: boolean;
    reason?: string;
    account?: string;
    dataDir?: string;
    lastOkAt?: number;
    decryptMs?: number;
    /** PC 连续失败后的冷却（auto 模式下冷却期内整轮走 OCR）；0/不出现 = 没在冷却 */
    cooldownUntil?: number;
    cooldownLeftMs?: number;
    /** PC 连续失败次数（成功一轮清零） */
    fails?: number;
  };
} {
  const health = auto.pcHealth;
  const cooldown = Number(auto.pcCooldownUntil ?? 0);
  const fails = Number(auto.pcFails ?? 0);
  return {
    active: auto.lastSource ?? "ocr",
    pc: {
      ok: health?.ok === true,
      ...(health?.reason !== undefined ? { reason: health.reason } : {}),
      ...(health?.account !== undefined ? { account: health.account } : {}),
      ...(health?.dataDir !== undefined ? { dataDir: health.dataDir } : {}),
      ...(health?.lastOkAt !== undefined ? { lastOkAt: health.lastOkAt } : {}),
      ...(health?.decryptMs !== undefined ? { decryptMs: health.decryptMs } : {}),
      ...(cooldown > Date.now() ? { cooldownUntil: cooldown, cooldownLeftMs: cooldown - Date.now() } : {}),
      ...(fails > 0 ? { fails } : {}),
    },
  };
}

/**
 * 交接回复要记「回到哪条消息」：优先用世界里最近一条对方消息的 id；
 * 世界还没读到（交接来自别处 / 刚重启）就按待办里的文本反查。都拿不到就返回 undefined
 * —— markReplied 允许空 id，冷却和回复时间照样记。
 */
function latestOtherMessageId(world: World, item: PendingItem): string | undefined {
  const seen = world.context(item.chat, 60);
  const lastOther = [...seen].reverse().find((m) => m.from === "other");
  if (lastOther) return lastOther.id;
  const lastItemOther = [...(item.messages ?? [])].reverse().find((m) => m.from === "other");
  if (!lastItemOther?.text) return undefined;
  return [...seen].reverse().find((m) => m.text === lastItemOther.text)?.id;
}
