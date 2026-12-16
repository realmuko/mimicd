import test from "node:test";
import assert from "node:assert/strict";

import {
  cleanHtml,
  deepseekSearch,
  deepseekAccountSearch,
  formatHits,
  parseBing,
  parseSogou,
  parseDshDeepseekToken,
  webSearch,
  searchTerms,
  candidateQueries,
  isRelevant,
} from "../lib/search.js";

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
      text: async () => (String(url).includes("bing") ? "<html>空</html>" : SOGOU_HTML.replace("搜狗结果一", "微信 搜狗结果一")),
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

test("webSearch：长中文 query 被 Bing 误判成「数字」时，换加引号的最长词再搜", async () => {
  const JUNK_BING = `<li class="b_algo"><h2><a href="https://baike.baidu.com/item/数字/6204">数字（汉语词语）_百度百科</a></h2><div class="b_caption"><p>数字分好几种，阿拉伯数字是最普遍的一种。</p></div></li>`;
  const GOOD_BING = `<li class="b_algo"><h2><a href="https://www.stdaily.com/x">我国将建立全国统一的数字人身份标识体系</a></h2><div class="b_caption"><p>据新华社，我国将建立全国统一的数字人身份标识体系。</p></div></li>`;
  const urls = [];
  const r = await webSearch("数字人身份标识体系 全国统一 政策 2026", {
    fetchImpl: async (url) => {
      urls.push(String(url));
      const u = new URL(String(url));
      const q = u.searchParams.get("q") ?? u.searchParams.get("query") ?? "";
      return { ok: true, status: 200, text: async () => (q.includes('"数字人身份标识体系"') ? GOOD_BING : JUNK_BING) };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "bing");
  assert.match(r.hits[0].title, /数字人身份标识体系/);
  assert.match(String(r.query), /数字人身份标识体系/);
  assert.ok(urls.length >= 2, "第一次结果不相关后要换 query 重试");
});

test("webSearch：所有候选都只返回不相关结果时，报没搜到而不是喂垃圾", async () => {
  const JUNK_BING = `<li class="b_algo"><h2><a href="https://baike.baidu.com/item/数字/6204">数字（汉语词语）_百度百科</a></h2><div class="b_caption"><p>数字分好几种。</p></div></li>`;
  const r = await webSearch("数字人身份标识体系 全国统一 政策 2026", {
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JUNK_BING }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.hits.length, 0);
  assert.match(r.reason, /不相关/);
});

test("searchTerms：从一句人话里抽搜索词（去掉指令词/泛词）", () => {
  assert.deepEqual(searchTerms("查查数字人身份标识体系的相关信息"), ["数字人身份标识体系"]);
  const terms = searchTerms("数字人身份标识体系 全国统一 政策 2026");
  assert.equal(terms[0], "数字人身份标识体系", "最长的词排最前");
  assert.ok(!terms.includes("2026"), "纯数字（年份）不参与相关性判断");
  assert.ok(candidateQueries("数字人身份标识体系 全国统一 政策 2026").some((q) => q.includes('"数字人身份标识体系"')));
  assert.equal(isRelevant([{ title: "数字（汉语词语）_百度百科", snippet: "数字分好几种" }], "数字人身份标识体系 全国统一"), false);
  assert.equal(
    isRelevant([{ title: "我国将建立全国统一的数字人身份标识体系", snippet: "" }], "数字人身份标识体系 全国统一"),
    true,
  );
});

test("parseDshDeepseekToken：从 DSH 凭证里抠出 DeepSeek 账号 token", () => {
  const yaml = [
    "version: 1",
    "records:",
    "  deepseek-account-platform/default:",
    "    kind: token",
    "    payload:",
    "      version: 1",
    "      token: abcdefghijklmnopqrstuvwxyz012345",
    "      issuer: https://platform.deepseek.com",
    "refs:",
    "  DEEPSEEK_API_KEY: ref",
  ].join("\n");
  assert.equal(parseDshDeepseekToken(yaml), "abcdefghijklmnopqrstuvwxyz012345");
  assert.equal(parseDshDeepseekToken("version: 1\nrecords: {}\n"), "");
  assert.equal(parseDshDeepseekToken(""), "");
});

test("deepseekAccountSearch：用 x-dsh-auth-token 调 /v1/tools/search", async () => {
  const calls = [];
  const r = await deepseekAccountSearch("数字人身份标识体系", {
    token: "tok-123",
    count: 3,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return { results: [{ title: "光明网：数字人也有身份证", url: "https://m.gmw.cn/x", summary: "央视新闻…" }] };
        },
      };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "deepseek");
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/search");
  assert.equal(calls[0].headers["x-dsh-auth-token"], "tok-123");
  assert.equal(calls[0].headers.authorization, undefined, "账号 token 不用 Bearer（会 401）");
  assert.equal(calls[0].body.query, "数字人身份标识体系");
  assert.match(r.hits[0].snippet, /央视新闻/);
});

test("webSearch：有 DSH token 时优先官方接口，不走 bing 抓取", async () => {
  const urls = [];
  const r = await webSearch("数字人身份标识体系", {
    deepseekToken: "tok-123",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        async json() {
          return { results: [{ title: "官方结果", url: "https://x.example/1", summary: "S" }] };
        },
      };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.engine, "deepseek");
  assert.equal(r.hits[0].title, "官方结果");
  assert.equal(urls.length, 1);
  assert.match(urls[0], /api\.deepseek\.com\/v1\/tools\/search/);
  assert.doesNotMatch(urls[0], /bing/);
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
