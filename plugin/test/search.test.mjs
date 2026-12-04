import test from "node:test";
import assert from "node:assert/strict";

import { cleanHtml, deepseekSearch, formatHits, parseBing, parseSogou, webSearch } from "../lib/search.js";

const BING_HTML = `
<ol id="b_results">
<li class="b_algo"><h2><a href="https://example.com/a" h="x">微信 <strong>电脑版</strong> 下载</a></h2>
<div class="b_caption"><p class="b_lineclamp2">官方下载页面，支持 Windows 与 macOS。</p></div></li>
<li class="b_algo"><h2><a href="https://example.com/b">第二个结果</a></h2>
<div class="b_caption"><p>摘要二</p></div></li>
</ol>`;

const SOGOU_HTML = `
<div class="vrwrap"><h3 class="vr-title"><a href="https://example.org/x">搜狗结果一</a></h3>
<p class="str_info">摘要一</p></div>`;

test("cleanHtml 去掉标签和实体", () => {
  assert.equal(cleanHtml("<b>你好</b>&nbsp;世界 &amp; 你"), "你好 世界 & 你");
});

test("parseBing 解析出标题/链接/摘要", () => {
  const hits = parseBing(BING_HTML);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, "微信 电脑版 下载");
  assert.equal(hits[0].url, "https://example.com/a");
  assert.match(hits[0].snippet, /官方下载页面/);
});

test("parseBing 遇到没有结果的页面给空数组，不炸", () => {
  assert.deepEqual(parseBing("<html>没有结果</html>"), []);
  assert.deepEqual(parseBing(""), []);
});

test("parseSogou 解析备用引擎", () => {
  const hits = parseSogou(SOGOU_HTML);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "搜狗结果一");
});

test("webSearch：bing 有结果就用 bing", async () => {
  const calls = [];
  const r = await webSearch("微信", {
    fetchImpl: async (url) => {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => BING_HTML };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "bing");
  assert.equal(r.hits.length, 2);
  assert.match(calls[0], /cn\.bing\.com/);
});

test("webSearch：bing 空结果时退回搜狗", async () => {
  const r = await webSearch("微信", {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      text: async () => (String(url).includes("bing") ? "<html>空</html>" : SOGOU_HTML),
    }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "sogou");
});

test("webSearch：两个都失败也不抛，返回 ok:false 和原因", async () => {
  const r = await webSearch("微信", {
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.hits.length, 0);
  assert.match(r.reason, /network down/);
});

test("webSearch：空 query 直接拒绝", async () => {
  const r = await webSearch("   ");
  assert.equal(r.ok, false);
  assert.match(r.reason, /query/);
});

test("formatHits 给模型看的格式紧凑、带链接", () => {
  const s = formatHits([{ title: "标题", url: "https://x.y", snippet: "摘要" }], "bing");
  assert.match(s, /来源：bing/);
  assert.match(s, /1\. 标题 — 摘要/);
  assert.match(s, /https:\/\/x\.y/);
  assert.equal(formatHits([]), "（没搜到）");
});

test("cleanHtml 解掉数字实体和 ensp（Bing 摘要里常见）", () => {
  assert.equal(cleanHtml("2026年8月13日&ensp;&#0183;&ensp;DeepSeek"), "2026年8月13日 · DeepSeek");
  assert.equal(cleanHtml("&ldquo;引号&rdquo;"), "“引号”");
  assert.equal(cleanHtml("未知实体&foo;尾巴"), "未知实体尾巴");
});


// ---- DeepSeek 官方 Search API ----

test("deepseekSearch：没有 key 就直说，不发请求", async () => {
  const r = await deepseekSearch("x", {});
  assert.equal(r.ok, false);
  assert.match(r.reason, /key/);
});

test("deepseekSearch：解析 results（title/url/summary）", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /api\.deepseek\.com\/v1\/tools\/search$/);
    const body = JSON.parse(init.body);
    assert.equal(body.query, "deepseek v4");
    return { ok: true, status: 200, async json() { return { results: [
      { title: "标题一", url: "https://a.example/1", summary: "长摘要一" },
      { title: "标题二", url: "https://a.example/2", snippet: "短摘要二" },
      { title: "坏条目", url: "not-a-url" },
    ] }; } };
  };
  try {
    const r = await deepseekSearch("deepseek v4", { apiKey: "sk-test", count: 3 });
    assert.equal(r.ok, true);
    assert.equal(r.engine, "deepseek");
    assert.equal(r.hits.length, 2, "坏 url 要丢掉");
    assert.equal(r.hits[0].snippet, "长摘要一");
    assert.equal(r.hits[1].snippet, "短摘要二");
  } finally {
    globalThis.fetch = orig;
  }
});

test("webSearch 配了 deepseekKey 时优先走官方接口", async () => {
  const orig = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, async json() { return { results: [{ title: "T", url: "https://x.y", summary: "S" }] }; } };
  };
  try {
    const r = await webSearch("随便", { deepseekKey: "sk-test" });
    assert.equal(r.engine, "deepseek");
    assert.match(urls[0], /deepseek/);
  } finally {
    globalThis.fetch = orig;
  }
});
