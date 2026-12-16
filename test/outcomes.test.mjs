import test from "node:test";
import assert from "node:assert/strict";

import { scoreReplyOutcome } from "../src/context/outcomes.ts";

const T = 1_000_000;
const reply = { replyText: "显卡又涨价了", replyAt: T };

test("回复评分：10 分钟没人接 → 0 / auto_ignored", () => {
  const out = scoreReplyOutcome({ ...reply, messages: [], windowMs: 600_000 });
  assert.equal(out.score, 0);
  assert.equal(out.label, "auto_ignored");
});

test("回复评分：5 分钟内有人接 → 1.5 / auto_reply", () => {
  const out = scoreReplyOutcome({
    ...reply,
    messages: [{ text: "真的顶不住", fromMe: false, at: T + 60_000, sender: "阿瓜" }],
    windowMs: 600_000,
  });
  assert.equal(out.replies, 1);
  assert.equal(out.score, 1.5);
  assert.equal(out.label, "auto_reply");
});

test("回复评分：被 @/叫名字 → 2 / auto_engaged", () => {
  const out = scoreReplyOutcome({
    ...reply,
    messages: [{ text: "@测试账号 你说呢", fromMe: false, at: T + 120_000, sender: "阿瓜" }],
    windowMs: 600_000,
    selfNames: ["测试账号", "测试号"],
  });
  assert.equal(out.score, 2);
  assert.equal(out.label, "auto_engaged");
  assert.equal(out.mentions, 1);
});

test("回复评分：引用她的话 → auto_engaged", () => {
  const out = scoreReplyOutcome({
    ...reply,
    messages: [{ text: "[引用 我：显卡又涨价了] 是啊", fromMe: false, at: T + 180_000, sender: "小李" }],
    windowMs: 600_000,
  });
  assert.equal(out.quotes, 1);
  assert.equal(out.label, "auto_engaged");
});