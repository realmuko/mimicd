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

import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
 * 从 DSH 的凭证库读「DeepSeek 账号」token（`deepseek-account-platform/default`）。
 *
 * 为什么能这么干：DSH 官方工具调 api.deepseek.com/v1/tools/* 走的就是这个账号 token，
 * 请求头是 `x-dsh-auth-token`（Bearer 会被 401）。插件跑在同一个用户下，复用同一份凭证，
 * 不用再让用户单独配一个 search API key。
 *
 * 读不到 / 过期都只返回空串，调用方退回 bing 抓取。
 */
export function parseDshDeepseekToken(yamlText) {
  const lines = String(yamlText ?? "").split(/\r?\n/);
  let inDefault = false;
  let inPayload = false;
  for (const line of lines) {
    if (/^\s{2}deepseek-account-platform\/default:\s*$/.test(line)) {
      inDefault = true;
      continue;
    }
    // 离开这个 record（下一个同级 key）
    if (inDefault && /^\s{2}[A-Za-z0-9._/-]+:\s*$/.test(line) && !line.includes("deepseek-account-platform/default")) break;
    if (!inDefault) continue;
    if (/^\s{4}payload:\s*$/.test(line)) {
      inPayload = true;
      continue;
    }
    if (!inPayload) continue;
    const m = /^\s{6}token:\s*(.+)$/.exec(line);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  return "";
}

let dshTokenCache = { file: "", mtimeMs: 0, token: "" };

/** 读 DSH 凭证文件里的 DeepSeek 账号 token（带 mtime 缓存）。失败返回空串。 */
export function readDshDeepseekToken() {
  const file = path.join(os.homedir(), ".dsh", ".credentials.yaml");
  try {
    const mtimeMs = statSync(file).mtimeMs;
    if (dshTokenCache.file === file && dshTokenCache.mtimeMs === mtimeMs) return dshTokenCache.token;
    const token = parseDshDeepseekToken(readFileSync(file, "utf8"));
    dshTokenCache = { file, mtimeMs, token };
    return token;
  } catch {
    return "";
  }
}

/**
 * 走 DSH 的 DeepSeek 账号 token 调官方 Search API（POST /v1/tools/search）。
 * 结果带 rerank/summary，比抓 Bing HTML 稳得多。
 */
export async function deepseekAccountSearch(query, opts = {}) {
  const q = String(query ?? "").trim();
  if (!q) return { ok: false, hits: [], engine: "deepseek", reason: "query 不能为空" };
  const token = String(opts.token ?? "").trim();
  if (!token) return { ok: false, hits: [], engine: "deepseek", reason: "没有 DSH DeepSeek 账号 token" };
  const base = String(opts.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/, "");
  const count = Math.max(1, Math.min(10, opts.count ?? 5));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12000);
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${base}/v1/tools/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dsh-auth-token": token },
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
        snippet: String(r.summary ?? r.snippet ?? "").replace(/\s+/g, " ").slice(0, 300),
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
  // DSH 已登录 DeepSeek 账号时优先走官方 Search API（token 由调用方解析后传进来）
  if (opts.deepseekToken) {
    const r = await deepseekAccountSearch(query, {
      token: opts.deepseekToken,
      baseUrl: opts.deepseekBase,
      count: opts.count,
      timeoutMs: opts.timeoutMs,
      fetchImpl: opts.fetchImpl,
    });
    if (r.ok) return r;
  }
  // 配了 DeepSeek API key 就走官方 Search API；没配或失败再退回 bing/sogou
  if (opts.deepseekKey) {
    const r = await deepseekSearch(query, { apiKey: opts.deepseekKey, baseUrl: opts.deepseekBase, count: opts.count, timeoutMs: opts.timeoutMs, fetchImpl: opts.fetchImpl });
    if (r.ok) return r;
  }
  const original = String(query ?? "").replace(/\s+/g, " ").trim();
  if (!original) return { ok: false, hits: [], engine: "none", reason: "query 不能为空" };
  const count = Math.max(1, Math.min(10, opts.count ?? 5));
  const timeoutMs = opts.timeoutMs ?? 12000;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const attempts = [
    {
      name: "bing",
      url: (q) => `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=${count}&setlang=zh-CN`,
      parse: (h) => parseBing(h, count),
    },
    {
      name: "sogou",
      url: (q) => `https://www.sogou.com/web?query=${encodeURIComponent(q)}`,
      parse: (h) => parseSogou(h, count),
    },
  ];

  const errors = [];
  // Bing 对「长中文短语 + 额外词」很敏感：查「数字人身份标识体系 全国统一 政策 2026」会
  // 退回成「数字」的结果（2026-12-10 真机撞到）。所以按「原句 → 最长词加引号 → 单词 …」
  // 依次试，并且**结果必须真的相关**才收，不相关宁可报「没搜到」也不喂给模型。
  for (const candidate of candidateQueries(original)) {
    for (const a of attempts) {
      try {
        const html = await getHtml(a.url(candidate), timeoutMs, fetchImpl);
        const hits = a.parse(html);
        if (hits.length === 0) {
          errors.push(`${a.name}(${candidate}): 没解析出结果`);
          continue;
        }
        if (!isRelevant(hits, original)) {
          errors.push(`${a.name}(${candidate}): 结果不相关`);
          continue;
        }
        return { ok: true, hits, engine: a.name, query: candidate };
      } catch (err) {
        errors.push(`${a.name}(${candidate}): ${err?.message || err}`);
      }
    }
  }
  return { ok: false, hits: [], engine: "none", reason: errors.slice(0, 6).join("；") };
}

/** 指令性词/泛词：不拿它们当搜索词，也不拿它们判相关性。 */
const STOP_TERMS = new Set([
  "搜一下", "搜搜", "搜一搜", "查一下", "查查", "查一查", "看看", "看一下", "了解一下",
  "帮我", "帮忙", "请问", "麻烦", "这个", "那个", "这个事", "这件事", "这事", "那事",
  "东西", "事情", "信息", "相关", "相关信息", "最新", "消息", "是什么", "是啥",
  "怎么样", "如何", "一下", "目前", "现在", "最近",
]);

const INSTRUCTION_HEAD = /^(?:帮我|请|麻烦|你)?(?:搜一下|搜搜|搜一搜|查一下|查查|查一查|看一下|看看|了解一下|问一下)/;
const INSTRUCTION_TAIL = /(?:的相关信息|相关信息|的信息|的情况|是什么|是啥|怎么样|如何|最新消息|最新情况)$/;

/** 从一句人话里抽可用的搜索词（中文按空格切；英文/型号按词）。 */
export function searchTerms(query) {
  const q = String(query ?? "")
    .replace(/[@＠][^\s，。！？、；：,.!?;:]{0,30}/g, " ")
    .replace(/[，。！？、；：,.!?;:（）()【】\[\]“”"']/g, " ");
  const terms = new Set();
  for (const part of q.split(/\s+/)) {
    let p = part.trim().replace(INSTRUCTION_HEAD, "").replace(INSTRUCTION_TAIL, "").trim();
    if (!p || STOP_TERMS.has(p)) continue;
    // 纯数字（年份、编号）不拿来判相关性：Bing 的「数字」垃圾结果里也满是 2026 这种年份
    if (/^\d+$/.test(p)) continue;
    if (/^[\u4e00-\u9fa5]{2,}$/.test(p) || /^[A-Za-z0-9.+#_-]{3,}$/.test(p)) terms.add(p);
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

/** 结果是不是真的跟 query 有关：至少命中一个 >=3 字的词（英文按整词）。 */
export function isRelevant(hits, query) {
  const terms = searchTerms(query);
  if (terms.length === 0) return true; // 抽不出词（比如纯数字），没法判断，交给调用方
  const strong = terms.filter((t) => t.length >= 3);
  const use = strong.length > 0 ? strong : terms;
  const text = (hits ?? []).map((h) => `${h.title ?? ""} ${h.snippet ?? ""}`).join(" ");
  return use.some((t) => text.includes(t));
}

/** 候选 query：原句优先，其次最长的 2–3 个词加引号/单独试。 */
export function candidateQueries(query) {
  const original = String(query ?? "").replace(/\s+/g, " ").trim();
  const out = [];
  const seen = new Set();
  const push = (q) => {
    const v = String(q ?? "").replace(/\s+/g, " ").trim();
    if (!v || seen.has(v) || out.length >= 6) return;
    seen.add(v);
    out.push(v);
  };
  push(original);
  const terms = searchTerms(original);
  for (const t of terms.slice(0, 3)) {
    push(`"${t}"`);
    push(t);
  }
  if (terms.length >= 2) push(`${terms[0]} ${terms[1]}`);
  return out;
}

/** 给模型看的紧凑格式（每条一行标题 + 一句摘要 + 链接）。 */
export function formatHits(hits, engine = "") {
  if (hits.length === 0) return "（没搜到）";
  const lines = hits.map((h, i) => `${i + 1}. ${h.title}${h.snippet ? ` — ${h.snippet}` : ""}\n   ${h.url}`);
  return `${engine ? `来源：${engine}\n` : ""}${lines.join("\n")}`;
}