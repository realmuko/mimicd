/**
 * 夜间巩固（v4.1 P3）：把「今天记住的东西」收一收，写一行日记，关掉死掉的话题。
 *
 * 不做"自我改写人设"那种高风险的事：只做三件确定性的整理 ——
 *  1) 同一个人同一个 key 的重复事实去重（同值只留一条）；
 *  2) 三天没动静的话题线关掉；
 *  3) 写一行日记（保留最近 14 天），给以后「翻旧账」留个入口。
 *
 * 每天第一次 tick 后跑，纯本地文件，不发消息、不碰手机。
 */

import type { ChatMemory } from "./store.ts";
import { MemoryStore } from "./store.ts";

export interface DreamResult {
  chats: number;
  factsDeduped: number;
  threadsClosed: number;
}

export function dreamAll(store: MemoryStore, chats: string[], now = Date.now()): DreamResult {
  let factsDeduped = 0;
  let threadsClosed = 0;
  const names = [...new Set(chats.filter(Boolean))];
  for (const chat of names) {
    const mem = store.load(chat);
    factsDeduped += dedupeActiveFacts(mem);
    threadsClosed += store.closeStaleThreads(chat, now);
    writeDiary(mem, now);
    store.save(chat);
  }
  return { chats: names.length, factsDeduped, threadsClosed };
}

/** 同一个 (subject,key) 同时有多条有效事实时，只保留最新一条，其余标失效。 */
function dedupeActiveFacts(mem: ChatMemory): number {
  const latest = new Map<string, number>();
  for (const f of mem.facts) {
    if (f.invalidAt) continue;
    const id = `${f.subject}\u0000${f.key}`;
    const cur = latest.get(id);
    if (cur === undefined || f.validFrom > cur) latest.set(id, f.validFrom);
  }
  let n = 0;
  for (const f of mem.facts) {
    if (f.invalidAt) continue;
    const id = `${f.subject}\u0000${f.key}`;
    if (latest.get(id) !== f.validFrom) {
      f.invalidAt = f.validFrom + 1;
      n++;
    }
  }
  return n;
}

function writeDiary(mem: ChatMemory, now: number): void {
  const date = new Date(now).toISOString().slice(0, 10);
  const active = mem.facts.filter((f) => !f.invalidAt);
  const open = mem.threads.filter((t) => t.status === "open");
  const parts: string[] = [];
  if (active.length) parts.push(`记得 ${active.length} 件事`);
  if (open.length) parts.push(`还有 ${open.length} 个话题在聊（${open.slice(0, 3).map((t) => t.topic).join("、")}）`);
  if (parts.length === 0) return;
  const text = parts.join("；");
  const hit = mem.diary.find((d) => d.date === date);
  if (hit) hit.text = text;
  else mem.diary.push({ date, text });
  mem.diary = mem.diary.slice(-14);
}