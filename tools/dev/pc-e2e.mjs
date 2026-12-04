// v4.0 PC 主感知冒烟：真实微信本地库 + AutoChat（PC 分支），不碰手机、不真发。
// 用法：node tools/dev/pc-e2e.mjs [会话名片段]
// 需要本机微信登录着（有 db_storage 与可解的密钥）；没配 expectAccount 时读的是当前登录号。
import { AutoChat } from "../../src/daemon/autochat.ts";
import { World } from "../../src/world/state.ts";
import { EventLog } from "../../src/eventlog.ts";
import { ScriptedBrain } from "../../src/brain/brain.ts";
import { createPcSource } from "../../src/pc/source.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "mimicd-pc-e2e-"));
const eventLog = new EventLog({ file: join(dir, "events.jsonl"), run: "pc-e2e" });
const world = new World({ file: join(dir, "world.json") });
world.load();

const pc = createPcSource({ mode: "pc", staleMs: 0 });
const health = await pc.health();
console.log("health:", JSON.stringify(health));
if (!health.ok) process.exit(2);

const want = process.argv[2] ?? "";
const chats = await pc.listChats(30);
const target = chats.find((c) => c.unread > 0 && (!want || c.name.includes(want))) ?? chats.find((c) => c.unread > 0);
if (!target) {
  console.log("没有未读会话");
  process.exit(0);
}
console.log("target:", target.name, "unread=", target.unread);

const sent = [];
const auto = new AutoChat({
  pc,
  world,
  brain: new ScriptedBrain({ template: "（脚本回复）{last}" }),
  device: /** @type {any} */ ({}),
  actuator: /** @type {any} */ ({ dryRun: true }),
  ocr: /** @type {any} */ ({}),
  graph: /** @type {any} */ ({}),
  sendReply: async (text, chat) => {
    sent.push({ text, chat });
    return { ok: true };
  },
  eventLog,
  config: {
    policy: { whitelist: [], quietHours: null, minGapMs: 0, maxPerHour: 99, mergeWindowMs: 0 },
    forceChat: want || undefined,
    noSend: true,
    pc: { mode: "pc" },
  },
});

const r = await auto.tick();
console.log("tick:", JSON.stringify(r));
console.log("sendReply calls:", JSON.stringify(sent));
console.log("world chat:", JSON.stringify(world.chat(r.chat ?? target.name)).slice(0, 400));
console.log("--- events ---");
for (const e of eventLog.recent ? eventLog.recent(20) : []) console.log(e.kind, JSON.stringify(e.data).slice(0, 200));