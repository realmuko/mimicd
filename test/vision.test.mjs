import { test } from "node:test";
import assert from "node:assert/strict";

import { VisionDescriber, describeWithDeepSeek, describeWithOpenAICompatible, tidyDescription } from "../src/brain/vision.ts";

/** 一张 40×40 的纯色小图，够 encode 出合法 PNG。 */
function tinyBitmap() {
  const w = 40;
  const h = 40;
  const data = Buffer.alloc(w * h * 4, 200);
  return { width: w, height: h, data };
}

function fakeFetch(reply, { status = 200, calls = [] } = {}) {
  return async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return { message: { content: reply } };
      },
    };
  };
}

test("看图：把裁好的图交给视觉模型，拿回一段中文描述", async () => {
  const calls = [];
  const v = new VisionDescriber({ fetchImpl: fakeFetch("一只橘猫趴在键盘上，屏幕上是代码。", { calls }) });
  const r = await v.describe(tinyBitmap());
  assert.equal(r.ok, true);
  assert.match(r.text, /橘猫/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/chat$/);
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.messages[0].images.length, 1, "必须真的把图带上了");
  assert.ok(calls[0].body.messages[0].content.includes("看不清"), "提示词要求不许编");
});

test("看图：模型返回空就当没看清，不假成功", async () => {
  const v = new VisionDescriber({ fetchImpl: fakeFetch("") });
  const r = await v.describe(tinyBitmap());
  assert.equal(r.ok, false);
  assert.equal(r.text, "");
});

test("看图：HTTP 出错要抛出来，调用方才知道失败", async () => {
  const v = new VisionDescriber({ fetchImpl: fakeFetch("x", { status: 500 }) });
  await assert.rejects(() => v.describe(tinyBitmap()), /500/);
});

test("tidyDescription：去掉「这张图片显示」这类开场，别让描述带着套话", () => {
  assert.equal(tidyDescription("这张图片显示，一只狗在沙发上。"), "一只狗在沙发上。");
  assert.equal(tidyDescription("以下是图片描述：两只猫打架"), "两只猫打架");
  assert.equal(tidyDescription("  一张超市小票，金额 38 元  "), "一张超市小票，金额 38 元");
  assert.equal(tidyDescription(""), "");
});

test("tidyDescription：太长要截断，避免把一大段塞进对话", () => {
  const long = "很长的描述".repeat(200);
  const out = tidyDescription(long);
  assert.ok(out.length <= 401, `实际 ${out.length}`);
  assert.ok(out.endsWith("…"));
});

// ---- DeepSeek 官方 API 看图（主模型走百炼不吃图，改用它）----

test("provider=deepseek 且有 key 时走官方 API", () => {
  const v = new VisionDescriber({ provider: "deepseek", apiKey: "sk-test" });
  assert.equal(v.provider(), "deepseek");
});

test("provider=deepseek 但没有 key 时退回本机 ollama（别崩）", () => {
  const v = new VisionDescriber({ provider: "deepseek", apiKey: "" });
  assert.equal(v.provider(), "ollama");
});

test("describeWithDeepSeek：把图并发进 image_url，解析回答", async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: "一张猫的截图" } }] }; } };
  };
  try {
    const r = await describeWithDeepSeek({ apiKey: "sk-test" }, "AAAA", "描述这张图");
    assert.equal(r.ok, true);
    assert.equal(r.text, "一张猫的截图");
    assert.match(calls[0].url, /api\.deepseek\.com\/chat\/completions$/);
    const content = calls[0].body.messages[0].content;
    assert.equal(content[1].type, "image_url");
    assert.match(content[1].image_url.url, /^data:image\/png;base64,AAAA/);
    assert.equal(calls[0].body.model, "deepseek-flash");
  } finally {
    globalThis.fetch = orig;
  }
});

test("describeWithDeepSeek：HTTP 400 要抛出来（带响应体，好排查）", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 400, async text() { return "bad image"; } });
  try {
    await assert.rejects(() => describeWithDeepSeek({ apiKey: "sk-test" }, "AAAA", "x"), /400.*bad image/);
  } finally {
    globalThis.fetch = orig;
  }
});


// ---- 百炼 token-plan（2026-11-23 实测支持图片：qwen4-max / qwen3.7-plus）----

test("provider=bailian 且有 key 时用百炼，不走本机模型", () => {
  const v = new VisionDescriber({ provider: "bailian", apiKey: "sk-sp-x", baseUrl: "https://x.example/v1", model: "qwen4-max" });
  assert.equal(v.provider(), "bailian");
});

test("describeWithOpenAICompatible：baseUrl/model 按传入的用，请求体带 image_url", async () => {
  const orig = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(init.body) };
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: "一只猫" } }] }; } };
  };
  try {
    const r = await describeWithOpenAICompatible(
      { apiKey: "k", baseUrl: "https://token-plan.example/v1", model: "qwen4-max" },
      "BBBB",
      "描述",
    );
    assert.equal(r.ok, true);
    assert.equal(seen.url, "https://token-plan.example/v1/chat/completions");
    assert.equal(seen.body.model, "qwen4-max");
    assert.match(seen.body.messages[0].content[1].image_url.url, /^data:image\/png;base64,BBBB/);
  } finally {
    globalThis.fetch = orig;
  }
});
