/**
 * 看图：把一张裁好的聊天图片交给本地视觉模型，要一段中文描述。
 *
 * 为什么单独一条路（2026-11-23 用户提的）：OCR 为了不混乱，把聊天里的图片统一标成
 * 「[图片]」——主模型只知道「他发了张图」，不知道图里是什么，接话就只能瞎猜。
 * 但每张图都描述一遍又太贵太慢。所以做成**按需**的：主模型觉得需要，才调一次。
 *
 * 和表情打标（labeler.ts）的区别：那个只要一个窄 JSON（情绪/标签/有趣度），
 * 这个要的是「这张图到底拍的是什么」，所以是自由文本，但仍然要求「没看清就说没看清」，
 * 不许编。
 */

import { readFileSync } from "node:fs";
import { encode, type Bitmap } from "../image/image.ts";

export interface DescribeOptions {
  /**
   * ollama = 本机 qwen3-vl；
   * deepseek = 官方 API（deepseek-flash 支持图片输入）；
   * bailian = 百炼 token-plan 的 OpenAI 兼容口子（qwen4-max / qwen3.7-plus 支持图片）
   */
  provider?: "ollama" | "deepseek" | "bailian";
  /** Ollama 地址（provider=ollama 时用） */
  url?: string;
  model?: string;
  timeoutMs?: number;
  /** 任意 OpenAI 兼容后端的 key（deepseek / bailian 都用它） */
  apiKey?: string;
  baseUrl?: string;
  /** 测试注入 */
  fetchImpl?: typeof fetch;
}

export const DEFAULT_VL = {
  url: "http://127.0.0.1:11434",
  model: "qwen3-vl:4b-instruct",
  timeoutMs: 90000,
};

/** DeepSeek 官方 API：deepseek-flash 支持图片输入（见官方「图像理解」文档）。 */
export const DEEPSEEK_VL = {
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
};

/**
 * 百炼 token-plan 的 OpenAI 兼容口子。
 *
 * 2026-11-23 实测：这个口子**支持图片输入** —— qwen4-max 3.6s、qwen3.7-plus 4.9s
 * 都能正确说出一张测试图的内容；glm-5.2 会明确报「只支持文本」。
 * 用的就是 DSH 已经在用的 BAILIAN_API_KEY，不用另建 key。
 */
export const BAILIAN_VL = {
  baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
  model: "qwen4-max",
};

const PROMPT = [
  "这是微信聊天里对方发来的一张图片（可能是照片、截图、表情包或梗图）。",
  "用中文说清楚它是什么，80 字以内，不要客套话，不要分点。",
  "要说：图里有什么（人/物/文字）、大概在什么场景、有没有明显好笑的点。",
  "看清什么说什么；看不清的部分直接说看不清，**不要猜、不要编**。",
].join("\n");

export class VisionDescriber {
  readonly #opts: Required<Pick<DescribeOptions, "provider" | "url" | "model" | "timeoutMs" | "apiKey" | "baseUrl">> & {
    fetchImpl: typeof fetch;
  };

  constructor(opts: DescribeOptions = {}) {
    this.#opts = {
      provider: opts.provider ?? "ollama",
      url: opts.url ?? DEFAULT_VL.url,
      model: opts.model ?? DEFAULT_VL.model,
      timeoutMs: opts.timeoutMs ?? DEFAULT_VL.timeoutMs,
      apiKey: String(opts.apiKey ?? ""),
      baseUrl: (opts.baseUrl ?? DEEPSEEK_VL.baseUrl).replace(/\/+$/, ""),
      fetchImpl: opts.fetchImpl ?? fetch,
    };
  }

  /** 现在实际会用哪个后端（日志/排查用）。 */
  provider(): string {
    if (this.#opts.apiKey && this.#opts.provider !== "ollama") return this.#opts.provider;
    return "ollama";
  }

  async #describeOpenAICompatible(base64: string, prompt: string): Promise<{ ok: boolean; text: string; raw?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#opts.timeoutMs);
    try {
      return await describeWithOpenAICompatible(
        {
          apiKey: this.#opts.apiKey,
          baseUrl: this.#opts.baseUrl,
          model: this.#opts.model,
          signal: controller.signal,
        },
        base64,
        prompt,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** 直接看一个本地图片文件（PC 微信缓存的 jpg 缩略图）。 */
  async describeFile(path: string, prompt = PROMPT): Promise<{ ok: boolean; text: string; raw?: string }> {
    const base64 = Buffer.from(readFileSync(path)).toString("base64");
    if (this.provider() !== "ollama") return this.#describeOpenAICompatible(base64, prompt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#opts.timeoutMs);
    try {
      const res = await this.#opts.fetchImpl(`${this.#opts.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.#opts.model,
          stream: false,
          messages: [{ role: "user", content: prompt, images: [base64] }],
          options: { temperature: 0.2 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`视觉模型 HTTP ${res.status}`);
      const data = (await res.json()) as { message?: { content?: string } };
      const raw = String(data.message?.content ?? "").trim();
      const text = tidyDescription(raw);
      return { ok: Boolean(text), text, raw };
    } finally {
      clearTimeout(timer);
    }
  }

  async describe(bmp: Bitmap, prompt = PROMPT): Promise<{ ok: boolean; text: string; raw?: string }> {
    const base64 = encode(bmp).toString("base64");
    if (this.provider() !== "ollama") return this.#describeOpenAICompatible(base64, prompt);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#opts.timeoutMs);
    try {
      const res = await this.#opts.fetchImpl(`${this.#opts.url}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.#opts.model,
          stream: false,
          messages: [{ role: "user", content: prompt, images: [base64] }],
          options: { temperature: 0.2 },
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`视觉模型 HTTP ${res.status}`);
      const data = (await res.json()) as { message?: { content?: string } };
      const raw = String(data.message?.content ?? "").trim();
      const text = tidyDescription(raw);
      return { ok: Boolean(text), text, raw };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 走 DeepSeek 官方 API 的图片理解（deepseek-flash）。
 *
 * 为什么加这条（2026-11-23 用户提的）：主模型是走百炼 token-plan 的，那边不吃图；
 * 本机 qwen3-vl:4b 又太小。官方 API 的 deepseek-flash 支持 image_url 输入，
 * 效果比 4B 好，按 token 计费（一张图最多 1024 token）。
 */
export async function describeWithDeepSeek(
  opts: { apiKey: string; baseUrl?: string; model?: string; signal?: AbortSignal },
  imageBase64: string,
  prompt: string,
): Promise<{ ok: boolean; text: string; raw?: string }> {
  return describeWithOpenAICompatible(
    { ...opts, baseUrl: opts.baseUrl ?? DEEPSEEK_VL.baseUrl, model: opts.model ?? DEEPSEEK_VL.model },
    imageBase64,
    prompt,
  );
}

/** 通用：任何 OpenAI 兼容的 chat/completions + image_url。 */
export async function describeWithOpenAICompatible(
  opts: { apiKey: string; baseUrl: string; model: string; signal?: AbortSignal },
  imageBase64: string,
  prompt: string,
): Promise<{ ok: boolean; text: string; raw?: string }> {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({
      model: opts.model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:image/png;base64,${imageBase64}`, detail: "high" } },
          ],
        },
      ],
    }),
    signal: opts.signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`DeepSeek 图像理解 HTTP ${res.status} ${body.slice(0, 120)}`);
  }
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const raw = String(data.choices?.[0]?.message?.content ?? "").trim();
  return { ok: Boolean(raw), text: tidyDescription(raw), raw };
}

/** 收拾模型输出：去掉「这张图片显示」「以下是」这类开头，压掉多余空行。 */
export function tidyDescription(raw: string): string {
  let s = String(raw ?? "").replace(/\r/g, "").trim();
  s = s.replace(/^(这张|该|此)(图片|照片|图|截图)[^，。:：]{0,12}[，。:：]\s*/, "");
  s = s.replace(/^(下面|以下)(是|为)[^，。:：]{0,16}[：:]\s*/, "");
  s = s.replace(/\n{2,}/g, "\n").trim();
  if (s.length > 400) s = `${s.slice(0, 400)}…`;
  return s;
}