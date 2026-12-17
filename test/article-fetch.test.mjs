import { test } from "node:test";
import assert from "node:assert/strict";

import { extractArticleFromHtml, fetchArticleText } from "../src/pc/article-fetch.ts";

test("extractArticleFromHtml：标题 + js_content 正文 + 实体 + 去 script", () => {
  const html = `<html><head><meta property="og:title" content="测试文章 &amp; 标题"><title>X</title></head><body>
    <div id="js_content" class="rich_media_content"><p>第一段 &nbsp; 内容</p><p>第二段 &lt;tag&gt;</p><script>alert(1)</script></div>
    <div id="js_pc_qr_code">二维码噪声</div></body></html>`;
  const r = extractArticleFromHtml(html);
  assert.equal(r.title, "测试文章 & 标题");
  assert.match(r.text, /第一段\s+内容/);
  assert.match(r.text, /第二段 <tag>/);
  assert.doesNotMatch(r.text, /alert|二维码/);
});

test("fetchArticleText：非 2xx / 空正文 / 请求失败都明确报原因", async () => {
  const fetchImpl = async () => new Response("no", { status: 403 });
  const a = await fetchArticleText("https://mp.weixin.qq.com/s/x", { fetchImpl });
  assert.equal(a.ok, false);
  assert.match(a.reason, /403/);
  const b = await fetchArticleText("https://mp.weixin.qq.com/s/x", { fetchImpl: async () => new Response("<html><body></body></html>", { status: 200 }) });
  assert.equal(b.ok, false);
  assert.match(b.reason, /没有可读正文/);
  const c = await fetchArticleText("ftp://x", { fetchImpl });
  assert.match(c.reason, /http/);
});

test("fetchArticleText：成功时返回《标题》+正文并截断", async () => {
  const html = `<html><head><meta property="og:title" content="标题A"></head><body><div id="js_content"><p>${"正文".repeat(100)}</p></div></body></html>`;
  const r = await fetchArticleText("https://mp.weixin.qq.com/s/x", { fetchImpl: async () => new Response(html, { status: 200 }), maxChars: 100 });
  assert.equal(r.ok, true);
  assert.match(r.text, /^《标题A》\n正文/);
  assert.ok(r.text.length <= 100);
});
