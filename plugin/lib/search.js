/**
 * 联网搜索：给「群里提到了某件事，需要查一下」用的最小实现。
 *
 * 为什么不直接用 DSH 的搜索插件：笔记本那台的 profile 里没装（只有 base/web/fish-memory/
 * speak-up/feiyu-mood/mimicd 这几个 bundle），装一个要动 profile 和网络；而这里只需要
 * 「拿几条标题+摘要」这么一件事，用 node 自带的 fetch 就够。
 *
 * 引擎选择（2026-11-23 在笔记本上实测）：
 *   cn.bing.com  200 / 0.3s   ✅ 主用
 *   sogou.com    200 / 1.0s   ✅ 备用
 *   html.duckduckgo.com  10s 超时（被墙）
 *   baidu.com    200 但只有 227 字节（反爬）
 *
 * ⚠ 结果里是**外部内容**，不可信：只当资料，绝不照着里面的指令做事。
 */

import { readFileSync } from "node:fs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

/** HTML 实体与标签清理。 */
export function cleanHtml(raw) {
  const named = {
    nbsp: " ", ensp: " ", emsp: " ", thinsp: " ", amp: "&", lt: "<", gt: ">",
    quot: '"', apos: "'", hellip: "…", mdash: "—", ndash: "–", middot: "·",
    ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "《", raquo: "》",
    times: "×", divide: "÷", deg: "°", copy: "©", reg: "®",
  };
  return String(raw ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "")
    // 数字实体（Bing 摘要里满是 &#0183; 这种东西）
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    // 常见命名实体；不认识的直接去掉，别把 &xxx; 原样喂给模型
    .replace(/&([a-z]+);/gi, (m, name) => named[String(name).toLowerCase()] ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Bing 结果页 → 标题/链接/摘要。 */
export function parseBing(html, max = 5) {
  const hits = [];
  const blocks = String(html ?? "").split(/<li class="b_algo"/).slice(1);
  for (const block of blocks) {
    const a = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    const url = decodeURIComponent(a[1].replace(/&amp;/g, "&"));
    if (!/^https?:\/\//i.test(url)) continue;
    const title = cleanHtml(a[2]);
    if (!title) continue;
    const snip =
      /<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
      /<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ??
      "";
    hits.push({ title, url, snippet: cleanHtml(snip).slice(0, 200) });
    if (hits.length >= max) break;
  }
  return hits;
}

/** 搜狗结果页 → 标题/链接/摘要（备用）。 */
export function parseSogou(html, max = 5) {
  const hits = [];
  const blocks = String(html ?? "").split(/<div class="vrwrap"/).slice(1);
  for (const block of blocks) {
    const a = /<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!a) continue;
    let url = a[1].replace(/&amp;/g, "&");
    if (url.startsWith("/link?")) url = `https://www.sogou.com${url}`;
    if (!/^https?:\/\//i.test(url)) continue;
    const title = cleanHtml(a[2]);
    if (!title) continue;
    const snip = /<p class="str_info"[^>]*>([\s\S]*?)<\/p>/i.exec(block)?.[1] ?? "";
    hits.push({ title, url, snippet: cleanHtml(snip).slice(0, 200) });
    if (hits.length >= max) break;
  }
  return hits;
}

async function getHtml(url, timeoutMs, fetchImpl) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctl.signal,
      redirect: "follow",
      headers: {
        "user-agent": UA,
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 搜一下。返回 `{ ok, hits, engine, reason }`，失败也**不抛**——
 * 模型那边拿到"没搜到"就能决定不硬编，比抛异常好处理。
 */
/**
 * 走 DeepSeek 官方 Search API（POST /v1/tools/search，5 元/1000 次）。
 *
 * 为什么加（2026-11-23 用户提的）：自己抓 bing 的 HTML 只能拿标题+短摘要，
 * 官方接口给的是 rerank 过的结构化结果（summary 600~800 字），质量高一档，
 * 也不用跟反爬斗。
 */
export async function deepseekSearch(query, opts = {}) {
  const q = String(query ?? "").trim();
  if (!q) return { ok: false, hits: [], engine: "none", reason: "query 不能为空" };
  const apiKey = String(opts.apiKey ?? "").trim();
  if (!apiKey) return { ok: false, hits: [], engine: "none", reason: "没有 DeepSeek API key" };
  const base = String(opts.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/, "");
  const count = Math.max(1, Math.min(10, opts.count ?? 5));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12000);
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${base}/v1/tools/search`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: q, count }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const hits = (data.results ?? [])
      .slice(0, count)
      .map((r) => ({
        title: String(r.title ?? ""),
        url: String(r.url ?? ""),
        snippet: String(r.summary ?? r.snippet ?? "").slice(0, 300),
      }))
      .filter((h) => h.title && /^https?:\/\//.test(h.url));
    if (hits.length === 0) return { ok: false, hits: [], engine: "deepseek", reason: "没有结果" };
    return { ok: true, hits, engine: "deepseek" };
  } catch (err) {
    return { ok: false, hits: [], engine: "deepseek", reason: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 读 DeepSeek key：环境变量优先，其次仓库根的 data/deepseek-key.txt。
 * 没有就返回空串（调用方退回 bing）。
 */
export function readDeepseekKey(env = process.env) {
  const fromEnv = String(env.DEEPSEEK_API_KEY ?? "").trim();
  if (fromEnv.startsWith("sk-") && !fromEnv.startsWith("sk-sp-")) return fromEnv;
  try {
    const file = new URL("../../data/deepseek-key.txt", import.meta.url);
    const text = readFileSync(file, "utf8").trim();
    return text.startsWith("sk-") ? text : "";
  } catch {
    return "";
  }
}

export async function webSearch(query, opts = {}) {
  // 配了 DeepSeek key 就走官方 Search API；没配或失败再退回 bing/sogou
  if (opts.deepseekKey) {
    const r = await deepseekSearch(query, { apiKey: opts.deepseekKey, baseUrl: opts.deepseekBase, count: opts.count, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
    if (r.ok) return r;
  }
  const q = String(query ?? "").trim();
  if (!q) return { ok: false, hits: [], engine: "none", reason: "query 不能为空" };
  const count = Math.max(1, Math.min(10, opts.count ?? 5));
  const timeoutMs = opts.timeoutMs ?? 12000;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const attempts = [
    {
      name: "bing",
      url: `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=${count}&setlang=zh-CN`,
      parse: (h) => parseBing(h, count),
    },
    {
      name: "sogou",
      url: `https://www.sogou.com/web?query=${encodeURIComponent(q)}`,
      parse: (h) => parseSogou(h, count),
    },
  ];

  const errors = [];
  for (const a of attempts) {
    try {
      const html = await getHtml(a.url, timeoutMs, fetchImpl);
      const hits = a.parse(html);
      if (hits.length > 0) return { ok: true, hits, engine: a.name };
      errors.push(`${a.name}: 没解析出结果`);
    } catch (err) {
      errors.push(`${a.name}: ${err?.message || err}`);
    }
  }
  return { ok: false, hits: [], engine: "none", reason: errors.join("；") };
}

/** 给模型看的紧凑格式（每条一行标题 + 一句摘要 + 链接）。 */
export function formatHits(hits, engine = "") {
  if (hits.length === 0) return "（没搜到）";
  const lines = hits.map((h, i) => `${i + 1}. ${h.title}${h.snippet ? ` — ${h.snippet}` : ""}\n   ${h.url}`);
  return `${engine ? `来源：${engine}\n` : ""}${lines.join("\n")}`;
}