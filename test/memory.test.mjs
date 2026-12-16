/**
 * 记忆 v1：事实只失效不删除、话题线只留活的、注入有硬顶、规则抽取不瞎编。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore, recallMemory, renderMemoryText } from "../src/memory/store.ts";
import { RuleExtractor, isQuestion } from "../src/memory/extract.ts";

const T = 1_700_000_000_000;

test("MemoryStore：同一个 key 换值 → 旧的失效、不删；重复值不重复记", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-"));
  const store = new MemoryStore(dir);
  store.addFacts("群", [
    { subject: "阿瓜", key: "工作", value: "游戏公司", kind: "state", validFrom: T, confidence: 0.8 },
  ]);
  store.addFacts("群", [
    { subject: "阿瓜", key: "工作", value: "游戏公司", kind: "state", validFrom: T + 1, confidence: 0.8 },
  ]);
  assert.equal(store.load("群").facts.length, 1, "同值不重复");

  store.addFacts("群", [
    { subject: "阿瓜", key: "工作", value: "自己开工作室", kind: "state", validFrom: T + 2, confidence: 0.8 },
  ]);
  const facts = store.load("群").facts;
  assert.equal(facts.length, 2, "新值进来，旧的留着");
  assert.equal(facts[0].invalidAt, T + 2, "旧事实失效时间 = 新事实生效时间");
  assert.equal(facts[1].value, "自己开工作室");
});

test("MemoryStore：置信度太低的不入库；落盘能读回来", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-"));
  const store = new MemoryStore(dir);
  assert.equal(
    store.addFacts("群", [{ subject: "阿瓜", key: "喜欢", value: "猫", kind: "trait", validFrom: T, confidence: 0.3 }]),
    0,
  );
  store.addFacts("群", [
    { subject: "阿瓜", key: "宠物", value: "猫", kind: "trait", validFrom: T, confidence: 0.9 },
  ]);
  store.save("群");

  const again = new MemoryStore(dir);
  assert.equal(again.load("群").facts[0].value, "猫");
});

test("recallMemory：说话的人优先、失效的不给、话题线只给进行中的", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-"));
  const store = new MemoryStore(dir);
  store.addFacts("群", [
    { subject: "阿瓜", key: "宠物", value: "猫", kind: "trait", validFrom: T, confidence: 0.9 },
    { subject: "小李", key: "城市", value: "杭州", kind: "trait", validFrom: T, confidence: 0.9 },
  ]);
  store.upsertThread("群", { topic: "周末爬山", startedAt: T, lastAt: T, status: "open", promise: "帮你带水" });
  store.upsertThread("群", { topic: "早就聊完的", startedAt: T - 9e9, lastAt: T - 9e9, status: "closed" });

  const view = recallMemory(store.load("群"), { text: "周末爬山去吗", speakers: ["阿瓜"], now: T + 1000 });
  assert.equal(view.facts[0].subject, "阿瓜", "说话的人的事实排前面");
  assert.ok(view.facts.every((f) => !f.invalidAt));
  assert.equal(view.threads.length, 1);
  assert.match(view.text, /周末爬山/);
  assert.match(view.text, /帮你带水/);
});

test("renderMemoryText：有字符硬顶，不会把整本档案塞进去", () => {
  const facts = Array.from({ length: 20 }, (_, i) => ({
    subject: "阿瓜", key: "喜欢", value: `东西${i}`, kind: "trait", validFrom: T, confidence: 0.9,
  }));
  const text = renderMemoryText(facts, [], { maxFacts: 20, maxChars: 80 });
  assert.ok(text.length <= 82, `len=${text.length}`);
});

test("RuleExtractor：叫名字 / 养宠物 / 承诺 / 被点名的问句", () => {
  const r = new RuleExtractor();
  const out = r.extract(
    [
      { from: "other", text: "我叫阿瓜，你呢", sender: "阿瓜", at: T },
      { from: "other", text: "我养了一只猫", sender: "阿瓜", at: T + 1 },
      { from: "me", text: "明天发你显卡链接", at: T + 2 },
      { from: "other", text: "@阿鱼 在吗", sender: "小李", at: T + 3 },
      { from: "other", text: "今天好热", sender: "小李", at: T + 4 },
    ],
    { chat: "群", now: T + 10, selfNames: ["阿鱼"] },
  );
  assert.ok(out.facts.some((f) => f.subject === "阿瓜" && f.key === "名字" && f.value === "阿瓜"));
  assert.ok(out.facts.some((f) => f.key === "宠物" && f.value === "猫"));
  assert.ok(out.threads.some((t) => t.promise?.includes("显卡链接")));
  assert.ok(out.threads.some((t) => t.pendingQuestion?.by === "小李"));
  assert.ok(!out.threads.some((t) => t.topic.includes("今天好热")), "闲聊不该变成话题线");
});

test("isQuestion：问句粗判", () => {
  assert.equal(isQuestion("在吗"), true);
  assert.equal(isQuestion("周末去不去？"), true);
  assert.equal(isQuestion("今天好热"), false);
});
test("opportunities：旧话题（答应过 / 没答）能被列出来，太新的不算", async () => {
  const { AutoChat } = await import("../src/daemon/autochat.ts");
  const { World } = await import("../src/world/state.ts");
  const { Actuator } = await import("../src/act/actuator.ts");
  const { EventLog } = await import("../src/eventlog.ts");
  const { ScriptedBrain } = await import("../src/brain/brain.ts");
  const { createRng } = await import("../src/core/rng.ts");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "opp-"));
  const store = new MemoryStore(dir);
  store.upsertThread("群", { topic: "显卡", startedAt: T - 5 * 3600_000, lastAt: T - 4 * 3600_000, status: "open", promise: "发你链接" });
  store.upsertThread("群", { topic: "刚聊的", startedAt: T, lastAt: T, status: "open", promise: "不用管" });
  store.save("群");

  const world = new World();
  world.patch("群", { kind: "group" });
  const device = { adb: {}, ime: {}, injector: {} };
  const auto = new AutoChat({
    device,
    actuator: new Actuator(device, { rng: createRng(1) }),
    ocr: { recognize: async () => ({ lines: [], text: "", ms: 1 }) },
    graph: {},
    world,
    brain: new ScriptedBrain(),
    config: { policy: {}, memory: { enabled: true, dir } },
    sendReply: async () => ({ ok: true }),
  });

  const items = auto.opportunities(2 * 3600_000, 5, T);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "promise");
  assert.match(items[0].text, /链接/);
});

test("noteMemory：事实必须有原话（防把比喻当事实），话题摘要单独存", async () => {
  const { AutoChat } = await import("../src/daemon/autochat.ts");
  const { World } = await import("../src/world/state.ts");
  const { Actuator } = await import("../src/act/actuator.ts");
  const { EventLog } = await import("../src/eventlog.ts");
  const { ScriptedBrain } = await import("../src/brain/brain.ts");
  const { createRng } = await import("../src/core/rng.ts");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "note-"));
  const world = new World();
  world.patch("群", { kind: "group" });
  world.ingest("群", [
    { text: "我养了一只猫", from: "other", sender: "阿瓜", source: "pc", y: 1 },
    { text: "泰坦尼克就这样，不撞冰山不掉头", from: "other", sender: "小明", source: "pc", y: 2 },
  ]);

  const device = { adb: {}, ime: {}, injector: {} };
  const auto = new AutoChat({
    device,
    actuator: new Actuator(device, { rng: createRng(1) }),
    ocr: { recognize: async () => ({ lines: [], text: "", ms: 1 }) },
    graph: {},
    world,
    brain: new ScriptedBrain(),
    config: { policy: {}, memory: { enabled: true, dir } },
    sendReply: async () => ({ ok: true }),
  });

  const res = auto.noteMemory("群", {
    topic: "猫和比喻",
    summary: "阿瓜在说养猫，小明拿泰坦尼克打比方说一件事只有一个走向",
    participants: ["阿瓜", "小明"],
    facts: [
      { subject: "阿瓜", key: "宠物", value: "猫", quote: "我养了一只猫" },
      { subject: "小明", key: "观点", value: "不撞冰山不掉头", quote: "这句话原文里没有" },
    ],
  });
  assert.equal(res.facts, 1, "有原话的留下");
  assert.equal(res.dropped, 1, "对不上原话的丢掉");

  const mem = new MemoryStore(dir).load("群");
  assert.ok(mem.facts.some((f) => f.key === "宠物" && f.value === "猫"));
  const thread = mem.threads.find((t) => t.topic === "猫和比喻");
  assert.ok(thread?.summary?.includes("泰坦尼克"), "话题摘要要能说出比喻背后的意思");
  assert.ok(!mem.facts.some((f) => f.value === "不撞冰山不掉头"), "比喻不能当事实入库");
});

test("MemoryStore：listChats 能扫出已有记忆文件（DB 镜像回填用）", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-list-"));
  const store = new MemoryStore(dir);
  store.addFacts("测试群甲", [
    { subject: "阿瓜", key: "工作", value: "做后端", kind: "state", validFrom: T, confidence: 0.8 },
  ]);
  store.save("测试群甲");
  assert.deepEqual(new MemoryStore(dir).listChats(), ["测试群甲"]);
});
