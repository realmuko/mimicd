import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = "data/events/2026-12-14";
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
const rows = [];
for (const f of files) {
  for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (["note", "send.succeeded", "intent.pending"].includes(e.kind)) rows.push(e);
  }
}
rows.sort((a, b) => a.t - b.t);
for (const e of rows.slice(-80)) {
  const d = e.data ?? {};
  const s = JSON.stringify(d);
  if (!/quote|stale-will|send\.succeeded|reply-quote/.test(`${e.kind} ${s}`)) continue;
  console.log(new Date(e.t).toLocaleTimeString("zh-CN", { hour12: false }), e.kind, s.slice(0, 300));
}