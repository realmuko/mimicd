// 远程看一眼/控制跑着的 mimicd 引擎（不碰手机，只调 127.0.0.1:65480）。
//
//   node tools/dev/ctl.mjs            # 状态 + 最近 30 条事件
//   node tools/dev/ctl.mjs restart    # 自尽等 supervisor 拉起（改完代码用）
//   node tools/dev/ctl.mjs dry_run    # 只记账不真发
//   node tools/dev/ctl.mjs wet        # 恢复真发
//   node tools/dev/ctl.mjs tick       # 立刻跑一轮
//   node tools/dev/ctl.mjs send       # 最近发送/待办/交接事件 + 待办队列
//
// 笔记本上通过 SSH 跑：ssh <user>@<laptop-ip> "cd D:\mimicd && node tools\dev\ctl.mjs status"

import { writeMaintenance } from "../../scripts/maintenance.mjs";

const base = process.env.MIMICD_URL ?? "http://127.0.0.1:65480";
const dataDir = new URL("../../data/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const action = process.argv[2] ?? "status";

async function call(path, body) {
  const r = await fetch(base + path, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : {});
  if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`);
  return r.json();
}

const brief = (h) =>
  JSON.stringify({
    ok: h.ok,
    paused: h.paused,
    dryRun: h.dryRun,
    uptimeMs: h.uptimeMs,
    lastTick: h.lastTick,
    source: h.source,
    run: h.run,
  });

try {
  if (action === "restart") {
    // 手动重启先占维护窗口：watchdog 在 3 分钟内不会把端口空着当成崩溃
    writeMaintenance(dataDir, { reason: "ctl restart" });
  }
  if (action !== "status" && action !== "send") {
    console.log("ctl:", JSON.stringify(await call("/control", { action })));
  }
  const health = await call("/health");
  console.log("health:", brief(health));

  if (action === "send") {
    const ev = await call("/events?limit=800");
    const rows = ev.events.filter((e) => /^send\.|pending|handoff|reply/.test(e.kind)).slice(-25);
    for (const e of rows) console.log(e.kind, JSON.stringify(e.data ?? {}).slice(0, 260));
    const pending = await call("/pending");
    console.log("--- pending ---");
    console.log(JSON.stringify(pending).slice(0, 900));
  } else {
    const ev = await call("/events?limit=30");
    for (const e of ev.events ?? []) {
      console.log(e.kind, JSON.stringify(e.data ?? {}).slice(0, 220));
    }
  }
} catch (err) {
  console.error("引擎不可达:", err.message);
  process.exitCode = 2;
}