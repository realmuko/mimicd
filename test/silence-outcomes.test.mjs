import test from "node:test";
import assert from "node:assert/strict";

import { scoreSilenceOutcome } from "../src/context/silence-outcomes.ts";

test("沉默评分：之后有人 @/叫名字 → wrong_missed", () => {
  const out = scoreSilenceOutcome({
    messages: [{ text: "@测试账号 你刚说啥", fromMe: false, at: 2 }],
    selfNames: ["测试账号", "测试号"],
  });
  assert.equal(out.outcome, "wrong_missed");
  assert.equal(out.directed, true);
});

test("沉默评分：群里继续聊但没人找她 → right", () => {
  const out = scoreSilenceOutcome({
    messages: [{ text: "显卡又涨了", fromMe: false, at: 2 }],
    selfNames: ["测试号"],
  });
  assert.equal(out.outcome, "right");
});

test("沉默评分：之后没有新消息 → unknown", () => {
  const out = scoreSilenceOutcome({ messages: [], selfNames: ["测试号"] });
  assert.equal(out.outcome, "unknown");
});
