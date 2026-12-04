/** 夜间巩固：去重 / 关死话题 / 写日记，纯本地。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "../src/memory/store.ts";
import { dreamAll } from "../src/memory/dream.ts";

const T = 1_700_000_000_000;

test("dreamAll：同一 key 两条有效事实 → 只留最新，旧的标失效", () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-"));
  const store = new MemoryStore(dir);
  store.addFacts("群", [
    { subject: "阿瓜", key: "工作", value: "A 公司", kind: "state", validFrom: T, confidence: 0.8 },
  ]);
  // 手动塞一条"同时有效"的旧版（模拟历史数据）
  store.load("群").facts.push({
    subject: "阿瓜", key: "工作", value: "B 公司", kind: "state", validFrom: T + 100, confidence: 0.8,
  });

  const res = dreamAll(store, ["群"], T + 1000);
  assert.equal(res.chats, 1);
  assert.ok(res.factsDeduped >= 1);
  const active = store.load("群").facts.filter((f) => !f.invalidAt);
  assert.equal(active.length, 1);
  assert.equal(active[0].value, "B 公司", "留最新的那条");
});

test("dreamAll：三天没动静的话题关掉，并写当天日记", () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-"));
  const store = new MemoryStore(dir);
  store.upsertThread("群", {
    topic: "周末爬山",
    startedAt: T - 5 * 86400_000,
    lastAt: T - 4 * 86400_000,
    status: "open",
    promise: "带水",
  });
  store.upsertThread("群", { topic: "今天的", startedAt: T, lastAt: T, status: "open" });

  const res = dreamAll(store, ["群"], T + 1000);
  assert.equal(res.threadsClosed, 1);
  const mem = store.load("群");
  assert.equal(mem.threads.filter((t) => t.status === "open").length, 1);
  assert.ok(mem.diary.length >= 1);
  assert.match(mem.diary[mem.diary.length - 1].text, /话题/);
});

test("dreamAll：同一天跑两次只更新日记，不重复追加", () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-"));
  const store = new MemoryStore(dir);
  store.addFacts("群", [{ subject: "阿瓜", key: "喜欢", value: "猫", kind: "trait", validFrom: T, confidence: 0.9 }]);
  dreamAll(store, ["群"], T);
  dreamAll(store, ["群"], T + 1000);
  assert.equal(store.load("群").diary.filter((d) => d.date === new Date(T).toISOString().slice(0, 10)).length, 1);
});