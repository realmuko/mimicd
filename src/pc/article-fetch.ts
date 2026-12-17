/**
 * 从公众号文章 URL 抓正文（PC 读链接快路径用）。
 * 只做简单的服务端 HTML 抽取：优先 #js_content 区块；失败就明确返回 reason，让上层回退手机。
 */

export interface ArticleResult {
  ok: boolean;
  title?: string;
  text?: string;
  reason?: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)));
}

function attr(tag: string, name: string): string {
  const m = new RegExp(`${name}="([^"]*)"`, "i").exec(tag);
  return m ? decodeEntities(m[1]!) : "";
}

export function extractArticleFromHtml(html: string): { title?: string; text?: string } {
  const raw = String(html ?? "");
  let title = "";
  for (const m of raw.matchAll(/<meta\b[^>]*>/gi)) {
    if (/og:title/i.test(m[0])) {
      title = attr(m[0], "content") || attr(m[0], "data-content");
      if (title) break;
    }
  }
  if (!title) {
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    if (m) title = decodeEntities(m[1]!.replace(/\s+/g, " ").trim());
  }
  let body = "";
  // 公众号正文区块：id="js_content" 的 div 起，到下一个明显边界（script / 推荐区）前。
  const start = raw.search(/id=["']js_content["']/i);
  if (start >= 0) {
    const from = raw.indexOf(">", start);
    const rest = from >= 0 ? raw.slice(from + 1) : raw.slice(start);
    const end = rest.search(/<script\b|class=["'][^"']*rich_media_area_extra|<div[^>]+id=["']js_pc_qr_code/i);
    body = end >= 0 ? rest.slice(0, end) : rest.slice(0, 120000);
  } else {
    // 有些页面没有 js_content：退而用整页可读文本
    body = raw;
  }
  const text = decodeEntities(
    body
      .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p\s*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
  return { ...(title ? { title } : {}), ...(text ? { text } : {}) };
}

export async function fetchArticleText(
  url: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxChars?: number } = {},
): Promise<ArticleResult> {
  if (!/^https?:\/\//i.test(url)) return { ok: false, reason: "不是 http(s) 链接" };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxChars = opts.maxChars ?? 6000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ac.signal,
      redirect: "follow",
      headers: {
        "user-agent":
          "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 MicroMessenger/8.0.50 NetType/WIFI Language/zh_CN",
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const html = await res.text();
    const got = extractArticleFromHtml(html);
    if (!got.text || got.text.length < 20) return { ok: false, reason: "页面没有可读正文" };
    const head = got.title ? `《${got.title}》\n` : "";
    return { ok: true, ...(got.title ? { title: got.title } : {}), text: (head + got.text).slice(0, maxChars) };
  } catch (err) {
    const e = err as Error;
    return { ok: false, reason: e?.name === "AbortError" ? `抓取超时（${timeoutMs}ms）` : String(e?.message ?? err).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}
