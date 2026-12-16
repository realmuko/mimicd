/**
 * v7.0：PC 优先 + 手机兜底的路由规则。
 *
 * 这里只测「什么时候可以安全回退手机」——尤其是 PC 结果 unknown 时绝不能瞎回退。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { sendTextWithFallback } from "../src/act/pc-send.ts";

function harness(attempt, opts = {}) {
  const calls = { pc: 0, phone: 0, verify: 0 };
  const events = [];
  const pc = attempt === undefined
    ? undefined
    : {
        async sendText(chat, text) {
          calls.pc++;
          calls.lastPc = { chat, text };
          if (attempt instanceof Error) throw attempt;
          return attempt;
        },
      };
  const phoneOutcome = opts.phoneOutcome ?? { ok: true, textSent: true };
  const opts2 = {
    chat: "测试群甲",
    text: "测试一句",
    mode: opts.mode ?? "auto",
    pc,
    phone: async () => {
      calls.phone++;
      return phoneOutcome;
    },
    ...(opts.verify
      ? {
          verifyByPcDb: async () => {
            calls.verify++;
            return typeof opts.verify === "function" ? opts.verify() : opts.verify;
          },
        }
      : {}),
    log: (stage, detail) => events.push({ stage, ...detail }),
  };
  return { opts: opts2, calls, events };
}

test("pc 发送确认成功 → 不回退手机", async () => {
  const { opts, calls, events } = harness({ status: "sent" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, true);
  assert.equal(r.via, "pc");
  assert.equal(r.textSent, true);
  assert.equal(calls.pc, 1);
  assert.equal(calls.phone, 0);
  assert.deepEqual(calls.lastPc, { chat: "测试群甲", text: "测试一句" });
  assert.ok(events.some((e) => e.stage === "pc-send.attempt"));
  assert.ok(events.some((e) => e.stage === "pc-send.result" && e.status === "sent"));
});

test("pc 在发送前明确没发出去 → 手机兜底", async () => {
  const { opts, calls } = harness({ status: "not_sent", reason: "前台切不过去" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, true);
  assert.equal(r.via, "phone");
  assert.equal(r.textSent, true);
  assert.equal(r.fallback, true);
  assert.equal(r.pcStatus, "not_sent");
  assert.equal(calls.pc, 1);
  assert.equal(calls.phone, 1);
});

test("没有 PC 发送器 → auto 直接手机", async () => {
  const { opts, calls } = harness(undefined);
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, true);
  assert.equal(r.via, "phone");
  assert.equal(r.pcStatus, "unavailable");
  assert.equal(r.fallback, true);
  assert.equal(calls.phone, 1);
});

test("mode=phone 不碰 PC", async () => {
  const { opts, calls } = harness({ status: "sent" }, { mode: "phone" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.via, "phone");
  assert.equal(calls.pc, 0);
  assert.equal(calls.phone, 1);
});

test("mode=pc 失败不回退手机", async () => {
  const { opts, calls } = harness({ status: "not_sent", reason: "not found" }, { mode: "pc" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.via, "pc");
  assert.equal(r.pcStatus, "not_sent");
  assert.equal(calls.phone, 0);
});

test("pc 抛异常 = unknown：没有核对渠道就停，绝不猜着回手机", async () => {
  const { opts, calls, events } = harness(new Error("timeout after Enter"));
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.via, "pc");
  assert.equal(r.uncertain, true);
  assert.equal(r.pcStatus, "unknown");
  assert.match(r.reason, /不确定/);
  assert.equal(calls.phone, 0);
  assert.ok(events.some((e) => e.stage === "pc-send.result" && e.status === "unknown"));
});

test("pc unknown + 本地库确认已发 → 成功，不再手机", async () => {
  const { opts, calls } = harness({ status: "unknown", reason: "Enter 之后超时" }, { verify: "sent" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, true);
  assert.equal(r.via, "pc");
  assert.equal(r.pcStatus, "unknown");
  assert.equal(calls.verify, 1);
  assert.equal(calls.phone, 0);
});

test("pc unknown + 本地库确认没发 → 才回退手机", async () => {
  const { opts, calls, events } = harness({ status: "unknown", reason: "Enter not delivered" }, { verify: "not_sent" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, true);
  assert.equal(r.via, "phone");
  assert.equal(r.fallback, true);
  assert.equal(r.pcStatus, "unknown");
  assert.equal(calls.verify, 1);
  assert.equal(calls.phone, 1);
  assert.ok(events.some((e) => e.stage === "pc-send.verify" && e.evidence === "not_sent"));
});

test("pc unknown + 本地库也查不清 → 停止，不回退手机", async () => {
  const { opts, calls } = harness({ status: "unknown", reason: "提交后连接断了" }, { verify: "unknown" });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.uncertain, true);
  assert.equal(r.via, "pc");
  assert.equal(calls.phone, 0);
});

test("pc unknown + 核对本地库抛错 → 当作 unknown，不回退手机", async () => {
  const { opts, calls } = harness({ status: "unknown", reason: "超时" }, { verify: () => { throw new Error("db locked"); } });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.uncertain, true);
  assert.equal(calls.phone, 0);
  assert.equal(calls.verify, 1);
});

test("手机兜底失败时把错误带回结果", async () => {
  const { opts } = harness({ status: "not_sent", reason: "foreground" }, { phoneOutcome: { ok: false, reason: "手机没连上" } });
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.via, "phone");
  assert.equal(r.reason, "手机没连上");
  assert.equal(r.fallback, true);
});

test("手机发送器抛异常时返回 ok=false 且不泄露栈", async () => {
  const { opts } = harness({ status: "not_sent", reason: "foreground" });
  opts.phone = async () => { throw new Error("adb exploded"); };
  const r = await sendTextWithFallback(opts);
  assert.equal(r.ok, false);
  assert.equal(r.via, "phone");
  assert.match(r.reason, /手机发送异常.*adb exploded/);
});
