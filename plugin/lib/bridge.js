import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatHits, readDshDeepseekToken, webSearch } from "./search.js";
import { saveConfig } from "./config.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import zlib from "node:zlib";
import os from "node:os";

/**
 * 桥接：把引擎（mimicd）的「待办」变成 DSH 会话的唤醒。
 *
 * 分工：
 *   引擎：决定「该回了」——感知、去重、静默时段、频率、发送都在它那边，它不编话。
 *   插件：轮询 /pending，用 schedule.create 叫醒一个会话；主模型回话后，
 *         插件把话 POST 回 /pending/reply，由引擎执行发送。
 *
 * 这一环保留了旧插件最值钱的部分（主模型带着记忆和人格说话），
 * 同时把「怎么操作手机」完全交给引擎。
 *
 * 三处硬伤防护（旧插件踩过，别删）：
 *   1. 叫醒 25s 超时：schedule.create 可能永远不 resolve，不能拖死整条轮询；
 *   2. 同一条待办最多叫醒 3 次：失败就放弃并记日志，免得每 8 秒刷一辈子；
 *   3. #busy 看门狗：某轮超过 60s 没结束就强制复位，否则桥接看着活着其实再没动过。
 */


function fallbackKey() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const f of [path.join(root, "data", "bailian-key.txt"), path.resolve(root, "..", "data", "bailian-key.txt")]) {
    try { const t = readFileSync(f, "utf8").trim(); if (t.length > 20) return t; } catch {}
  }
  return "";
}
const SENSITIVE_RE = /航母|军舰|战舰|补给舰|导弹|核弹|军事|战争|开战|军队|部队|解放军|美军|日军|政治|政府|政权|主席|总统|共产党|国民党|大选|选举|新闻联播|记者|示威|游行|镇压|色情|裸|嫖|卖淫/;

/** DSH 叫醒失败时的兜底：桥接自己直连模型写一句，再交给引擎发。 */
async function fallbackReply(item) {
  const key = fallbackKey();
  if (!key) return null;
  const clean = (t) => String(t ?? "")
    .replace(/<msg>[\s\S]*?<\/msg>/g, "[卡片]")
    .replace(/<\/?[a-z][^>]{0,200}>/gi, " ")
    .replace(/\s+/g, " ").trim();
  const rows = (item?.messages || []).slice(-12)
    .map((m) => ({ who: m?.from === "me" ? "我" : m?.sender ? String(m.sender) : "对方", text: clean(m?.text) }))
    .filter((r) => r.text && !SENSITIVE_RE.test(r.text));
  if (rows.length === 0) return null;
  const body = ["你在微信群里聊天，只输出你要发的那一句（短、像群友）；不想接就输出 [SKIP]。",
    "最近的对话：", ...rows.map((r) => r.who + "：" + r.text)].join("\n");
  const res = await fetch("https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + FALLBACK_KEY },
    body: JSON.stringify({ model: "qwen3.6-flash", max_tokens: 300, messages: [{ role: "user", content: body }] }),
  });
  if (!res.ok) return null;
  const j = await res.json();
  const text = String(j?.choices?.[0]?.message?.content ?? "").trim();
  if (!text || text.includes("[SKIP]")) return { skip: true };
  const line = text.split("\n").map((x) => x.trim()).filter(Boolean).pop() ?? "";
  return line ? { text: line.slice(0, 200) } : null;
}

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 读人设：只认 "- " 开头的行，注释不进提示词；plugin/data 和 mimicd/data 两处都看。 */
/** 实录/常用语/人设里混进敏感词的行直接丢掉：DeepSeek 会 400。 */
function dropSensitive(text) {
  return String(text ?? "")
    .split(/\n/)
    .filter((row) => !SENSITIVE_RE.test(row))
    .join("\n");
}

export function loadPersonaText(chat) {
  const names = ["人设.md", chat ? `人设.${String(chat).replace(/[\\/:*?"<>|]/g, "_")}.md` : ""];
  const dirs = [path.join(PLUGIN_ROOT, "data", "style"), path.resolve(PLUGIN_ROOT, "..", "data", "style")];
  const out = [];
  for (const dir of dirs) {
    for (const f of names) {
      if (!f) continue;
      const p = path.join(dir, f);
      if (!existsSync(p)) continue;
      try {
        for (const raw of readFileSync(p, "utf8").split(/\r?\n/)) {
          const line = raw.trim();
          if (!line.startsWith("- ")) continue;
          const body = line.slice(2).trim();
          if (body && !out.includes(body)) out.push(body);
        }
      } catch {}
    }
  }
  return dropSensitive(out.slice(0, 20).join("\n"));
}

const WAKE_MAX_ATTEMPTS = 3;

/** 叫醒（schedule.create）最长等多久：超时算这次失败，走重试计数。 */
const WAKE_TIMEOUT_MS = 8000;

/** 一轮轮询最多允许多久：超过就当它卡死，强制复位 #busy 并记日志。 */
const POLL_STALL_MS = 60000;

/** 叫醒的固定语气：让主模型只输出一句能直接发出去的话。 */
const STYLE_HEAD = [
  "你现在用自己的微信号聊天。别暴露你是 AI，别解释你在做什么，只写要发出去的那一句。",
  "回复不超过 60 字，口语，别用书面语，别加引号。",
  "不要复述/同义改写对方刚说的话或链接标题；回复里必须有新东西（判断/信息/追问/自己的经历/真梗），只是换个说法就别发。",
  "情绪化的回复优先带 stickerMood（开心/无语/嘲讽/委屈…），被逗笑或懒得打字时只回一个表情也行；" +
    "发不发由引擎按概率和冷却把关，你不必担心刷屏。",
].join("\n");

/** 对话态的固定语气：允许 1–2 句，重点是接住对方这件事，而不是只丢一个梗。 */
const STYLE_HEAD_ACTIVE = [
  "你现在用自己的微信号聊天。别暴露你是 AI，别解释你在做什么，只写要发出去的话。",
  "这是接着对方的话聊：1–2 句、不超过 100 字；先把对方这句说的具体内容接住，再给判断/补充/追问，别只丢一个梗。",
  "不要复述/同义改写对方刚说的话；接住 ≠ 换个说法还回去，必须有新增信息或自己的判断。",
  "口语，别用书面语，别加引号。",
  "情绪化的回复优先带 stickerMood（开心/无语/嘲讽/委屈…），被逗笑或懒得打字时只回一个表情也行；" +
    "发不发由引擎按概率和冷却把关，你不必担心刷屏。",
].join("\n");

/** 给一个 promise 套超时；超时抛错，标签进 error.message，方便日志里认出是哪一步。 */
export function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 拼唤醒提示词。纯函数，方便单测。
 *
 * - 群聊消息带 sender 时显示成「昵称：内容」；
 * - 群聊不要求被 @：有自然接话口就接，完全插不上才跳过；
 * - 链接卡片提示调 wechat_read_link；
 * - 告诉主模型有哪些回话工具、待办 id 是哪个。
 */
export function formatPendingPrompt(item, moods = null) {
  const kindLabel = item?.kind === "group" ? "群聊" : item?.kind === "dm" ? "私聊" : "未知";
  const lines = [];

  lines.push(`会话：${item?.chat ?? "?"}（${kindLabel}）`);
  // 上下文隔离：同一个 DSH 会话可能同时接几个群的消息（或者你带着上一个群的记忆），
  // 不写死这条，主模型很容易把别处的话题带进来（2026-11-18 用户明确要求不串话题）。
  lines.push("这条只属于上面这个会话：别把别的群/私聊里的事带进来，也别在这里提别处的聊天内容。");
  lines.push("会话历史里可能混着别的群/从前的对话，那不是你干过的事：只按本条待办里的对话和你的真实记忆说话，别把历史里的经历当成自己的。");
  lines.push("会话历史里可能混着别的群/从前的对话，那不是你干过的事：只按本条待办里的对话和你的真实记忆说话，别把历史里的经历当成自己的。");
  lines.push("");
  lines.push("## 身份契约（硬规则，优先于人设）");
  lines.push("- 普通的个人状态/经历可以说（很累、刚看完视频、吃了火锅……），不用编得像档案。");
  lines.push("- 但**不能声称自己真的能和群里人一起活动**：联机、开黑、组队、上号、一起去/吃/见面。你只是一个在群里说话的人，去不了。");
  lines.push("- 别人约你打游戏、出门、线下见面：只能围观/口头聊，**不能答应「算我一个」「我也来」「带我」「我上号」，也不能说「我正好想打」「我也想一起玩」暗示会参加**。可以说「你们打，我围观」「听着就爽」。");
  lines.push("- 不要编「和群里人一起做过什么」的经历；记忆里没有就说没有，别顺着编。");
  lines.push("- 发之前自查一遍：这句是不是在答应/声称参加我做不到的活动？是就换一句。");
  if (item?.briefing && item?.conversation === "active") {
    lines.push("");
    lines.push("## 对话态：进行中（这是接着你上一句的一来一回）");
    lines.push(`话题里有 ${item.newMessageCount ?? (item.messages || []).length} 条新进展；有人 @/引用/回了你。`);
    lines.push("先看下面的「这段对话的局面」：谁在回你、你上一条说了什么、话题走到哪了。**别只盯着最后一句**。");
    lines.push("可以按正常对话接一句：回答对方、把上一句接住、或者补一句自己的看法；一次只回一个回合，说完等对方。");
    lines.push("**别用放之四海而皆准的俏皮话**：你回的话里要能看出你接的是局面里的哪件事/哪个人；如果只是换个槽点讲个笑话，不如不说。");
    lines.push("对话态可以 1–2 句，把对方的具体内容接住，再给自己的判断/补充/追问；不用每句都只是短反应，但也别长篇大论。");
    lines.push("同一个话题可以连续聊几个回合，不用因为「已经说过」就闭嘴；别重复自己上一句。");
    lines.push("如果对方只是发表情/没话头，也可以只回一个表情或不说。");
    if (item.lastOwn) {
      lines.push(
        `你上一条发的是：「${String(item.lastOwn).replace(/\s+/g, " ").slice(0, 60)}」——接着它说，别重复。`,
      );
    }
  } else if (item?.briefing && item?.briefingMode === "topic") {
    lines.push("");
    lines.push("## 这轮是「话题有新进展」，不是固定 10 分钟一次的简报");
    lines.push("先看下面的话题卡：选一个你想加入、或者需要补的话题；话题内可以连续聊几个回合，不用按条数/间隔卡。");
    lines.push("1) 都不说：话题卡里没有你想接的、或者别人只是在互相聊 → 直接结束，不调工具。");
    lines.push("2) 接：选一个话题推进它现在的状态；标了「你开的头，还没人接」的话题优先补一句。");
    lines.push("**不要每来一条消息就回一次**；但也别用固定间隔限制自己——有内容就接，没内容就听。");
    lines.push("复述/同义改写不算推进：如果这句话只是把对方或链接标题换个说法，就别发；加判断、补信息、追问都行。没有新东西时，问一个具体问题也比复述强。");
    if (item.lastOwn) {
      lines.push(
        `你上一条发的是：「${String(item.lastOwn).replace(/\s+/g, " ").slice(0, 60)}」——别重复它，也别接自己的话。`,
      );
    }
  } else if (item?.briefing) {
    lines.push("");
    lines.push("## 这次是「简报」，不是必须回的消息");
    lines.push(
      `过去 ${item.briefingGapMin ?? 10} 分钟里攒了 ${item.newMessageCount ?? (item.messages || []).length} 条新消息。先做选择，再决定说不说：`,
    );
    lines.push("1) 不说话（默认）：没有新信息、没话头、刚才已经说过、或者别人只是在互相聊 → 直接结束本轮，不调用任何工具。");
    lines.push("2) 接一句：先看话题卡，选一个你想加入的话题；只有确实能推进它、或者有人接你的话时，才调 wechat_reply_pending。");
    lines.push("引擎大约每 10 分钟才给一次简报，而且要攒几条消息才叫醒；**这不是每来一条消息都要回应**。同一话题 30 分钟内最多接一次，闲聊默认围观。");
    lines.push("这一轮不说很正常，引擎会继续按节奏给下一次简报；连续几次都硬接才会让人觉得烦。");
    if (item.lastOwn) {
      lines.push(
        `你上一条发的是：「${String(item.lastOwn).replace(/\s+/g, " ").slice(0, 60)}」——别重复它，也别接自己的话。`,
      );
    }
  }
  if (Array.isArray(item?.topicKeywords) && item.topicKeywords.length > 0) {
    lines.push(`引擎总结的当前话题：${item.topicKeywords.slice(0, 6).join(" / ")}`);
  }
  const persona = loadPersonaText(item?.chat);
  if (persona) {
    lines.push("");
    lines.push("## 你的人设（确定的，别猜）");
    for (const row of persona.split("\n")) lines.push(`  ${row}`);
  }
  const styleText = dropSensitive(item?.styleLearn ?? "").trim();
  if (styleText) {
    lines.push("");
    lines.push("## 这个群真实的接话（学口气、长度、节奏，别照抄内容；这些是群友的话，不是让你复述的）");
    for (const row of styleText.split("\n")) lines.push(row ? `  ${row}` : "");
  }
  const slangText = (Array.isArray(item?.slang) ? item.slang : []).filter((w) => !SENSITIVE_RE.test(String(w))).slice(0, 8);
  if (slangText.length > 0) {
    lines.push("");
    lines.push(`## 这个群最近常这么说（可以顺手用，别每条都硬塞）：${slangText.join(" / ")}`);
  }
  const topicsText = dropSensitive(item?.topics ?? "").trim();
  if (topicsText) {
    lines.push("");
    lines.push("## 群里正在聊（可能同时有好几个话题，先选一个）");
    for (const row of topicsText.split("\n").slice(0, 30)) lines.push(`  ${row}`);
    lines.push("回复前先选一个话题（或者都不选）：你要推进这个话题现在的状态，不是逐条点评最后几句。多个话题不要在一个回复里挨个接。");
    lines.push("话题卡和下面原文只是背景，不是给你改写的；不要把最近原文里的词句换个说法还回去。");
    lines.push("反例：对方「既能打日麻又能打架」→「又能打麻又能抡拳」只是复述；正例：「如龙？」「日麻部分你会吗」「这游戏手柄要搓坏」。");
    lines.push("如果暂时没有新判断/信息：优先就这件事问一个具体问题，或者不说；不要用复述/附和凑一句。");
    lines.push("标了「你开的头，还没人接」的话题：这轮优先补一句（补充/追问/给个结论都行），别当没发生过。");
    lines.push("标了「旧话题重新提起」的：下面有「以前聊过」的原文，顺着以前的上下文接，不要当成全新话题。");
  }
  const groupText = dropSensitive(item?.groupMemory ?? "").trim();
  if (groupText) {
    lines.push("");
    lines.push("## 这个群的近况（引擎整理的记忆，参考用，别逐条复述，也别当成你亲历的事）");
    for (const row of groupText.split("\n").slice(0, 12)) lines.push(`  ${row}`);
  }
  const ctxText = dropSensitive(item?.context ?? "").trim();
  if (ctxText) {
    lines.push("");
    lines.push("## 这段对话的局面（引擎从完整历史整理：时间轴 / 谁在回谁 / 你上一句）");
    lines.push("先看这段，再看下面最后几条；别只盯着最新一句。");
    for (const row of ctxText.split("\n").slice(0, 100)) lines.push(`  ${row}`);
  }
  lines.push("");
  if (item?.topics) {
    lines.push("下面是最新原文，只用来核对细节；话题以上面的话题卡为准，别只按最后一句接。");
  }
  lines.push(
    item?.kind === "group"
      ? "最新的几条原文（「我」是你；其他人名字就是发这句话的人，和上面的局面配套）："
      : "最新的几条原文（「我」是你，「对方」是聊天对象，和上面的局面配套）：",
  );
  for (const m of (item?.messages || []).slice(-12)) {
    const who = m?.from === "me" ? (m?.self === false ? "主人" : "我") : m?.sender ? String(m.sender) : "对方";
    lines.push(`  ${who}：${m?.text ?? ""}`);
  }

  if (item?.kind === "group") {
    lines.push("");
    lines.push(
      "这是群聊，不用等 @：有自然的接话口就接（玩梗、吐槽、附和、发个表情都算）；只有完全插不上、或者会打断别人正事时才跳过。",
    );
    lines.push("别人说的话不一定是在问你；拿不准就少说一句，别硬刷存在感。");
    lines.push("别当采访者/审问者：少用「啥 / 谁 / 咋回事 / 说清楚」追问；想接就顺着说自己的判断、吐槽一句，不要用提问代替接话。");
    lines.push("十句里最多一句带问号；能自己判断就下结论。");
    if (item?.conversation === "active") {
      lines.push("对话态进行中：接着对方的话说，一次一个回合；不要每句都接，也不要重复自己上一句。");
    } else if (item?.briefingMode === "topic") {
      lines.push("话题模式下**不按固定间隔**：同一个话题可以连续接几个回合，只要你有内容、有人接你的话；没话头就不说。");
    } else if (item?.briefing) {
      lines.push("简报模式下**默认是不说**：同一话题 30 分钟内只接一次；只有话题明显换了、有新料、或者有人接你的话才开口。");
    } else {
      lines.push("**但也别反过来一直不吭声**：群里有话头、你有半句能接就接；说错一句比整晚当哑巴正常。");
      lines.push("别把「这话题我不接 / 都是聊过的老内容」当默认理由——先看有没有能接的半句，真没有才跳过。");
    }
    lines.push("标「主人」的是账号本人打的字，不是你：别把主人的经历/操作算到你头上，也别评价你没做过的事。");
    lines.push("群友有昵称就按昵称说话，别张冠李戴。");
    lines.push("像在群里正常聊天，不是当解说员：别对每条消息都发表看法，也别逐条点评别人说的话。");
    lines.push("可以聊自己的事、接梗、跟着吐槽；插不上就别说，不用硬找角度。");
    lines.push("有人起哄、玩梗、互相拆台时跟着玩一句就行；别当理中客，也别每句都接。");
    lines.push("先在心里总结当前话题：同一话题你已经说过、又没有新信息，就别再接；换了话题或有新料才开口。");
    lines.push("不懂就先搜：拿不准的东西用 wechat_web_search 搜一下再决定接不接；搜不到就问一句或者不说，别装懂。");
    lines.push("别每句都用同一个开头（笑死/啊这/不是/确实），十句里最多一次。");
    lines.push(
      "带表情：只要这句是轻松、吐槽、玩梗、起哄、被逗笑之类，**默认就一起给 stickerMood**；" +
        "引擎自己按概率和冷却决定真发不发（给多了不会刷屏），所以不用省。只有正经安排事情、说正事才只发文字。",
    );
  }

  if (item?.needSearch) {
    lines.push("");
    lines.push("## 联网资料（刚搜的）");
    lines.push(item.webNote ? String(item.webNote).slice(0, 1200) : "（没搜到相关结果）");
    lines.push("回答涉及具体事实时**以这段资料为准**；资料里没有的细节不要编，直说「没查到/不确定」。");
  }

  if (item?.needsJudgment) {
    lines.push("");
    if (item?.conversation === "active") {
      lines.push("这条是在接着你的话聊：按对话接住；但如果只是表情/没内容，也可以回个表情或不说。");
    } else if (item?.briefing) {
      lines.push("这条没有 @ 你。简报模式下没话头就直接结束，不用为了礼貌接一句；真有梗再接。");
    } else {
      lines.push("这条没有 @ 你。按上面的判断来：有梗可接就接一句或回个表情，不用等被点名。");
    }
  }

  const hasLink = (item?.messages || []).some(
    (m) => typeof m?.text === "string" && (m.text.startsWith("[链接]") || m.text.startsWith("[文章]")),
  );
  if (hasLink) {
    lines.push("");
    if (item?.linkNote) {
      lines.push("## 链接内容（引擎已经先读了，不用再调 wechat_read_link）");
      for (const row of String(item.linkNote).split("\n").slice(0, 10)) lines.push(`  ${row}`);
      lines.push("回复要聊这篇文章/链接时，以这段内容为准；不要装作没看过，也别再猜正文。");
    } else if (item?.linkError) {
      lines.push("## 链接没读出来");
      lines.push(`引擎尝试打开链接，但失败了：${String(item.linkError).slice(0, 120)}`);
      lines.push("别猜文章内容；可以直接说没打开、或者只接一句别的。");
    } else {
      lines.push("对方发的是链接/文章。想读就调用工具 wechat_read_link：");
      lines.push(`  {"chat":"${item.chat}"}`);
      lines.push("（想读更早的那张再传 which，1 = 最后一张。读回标题与正文再决定怎么接；读不出来就说读不出来，别猜内容。）");
      lines.push("只有标题、没读正文时，别把标题换个说法；要么调工具读，要么不接这个话题。");
    }
  }

  const hasImage =
    (item?.messages || []).some((m) => typeof m?.text === "string" && m.text.startsWith("[图片")) ||
    String(item?.context ?? "").includes("[图片");
  if (hasImage) {
    lines.push("");
    if (item?.imageNote) {
      lines.push("## 图片内容（引擎已经先看了，不用再调 wechat_read_image）");
      for (const row of String(item.imageNote).split("\n").slice(0, 8)) lines.push(`  ${row}`);
      lines.push("回复要提到图里的东西时，以这段描述为准；不要装作没看过，也别再猜。");
    } else if (item?.imageError) {
      lines.push("## 图片没读出来");
      lines.push(`引擎尝试看最后一张图，但失败了：${String(item.imageError).slice(0, 120)}`);
      lines.push("别猜图里是什么；可以直接说没看清、或者只回表情/玩梗。");
    } else {
      lines.push("这条里有图片/截图。**如果回复要提到图里内容，必须先调用 wechat_read_image**，别凭「[图片]」两个字猜：");
      lines.push(`  {"chat":"${item.chat}"}`);
      lines.push("（默认看最后一张；想看她/更早那张传 which，1 = 最后一张。看完再决定接什么；不看就说没看清，别猜内容。）");
      lines.push("如果明显只是表情包/梗图，也可以直接回表情或玩梗，不强求读图。");
    }
  }

  if (moods && Object.keys(moods).length > 0) {
    lines.push("");
    lines.push(`表情库现有：${Object.entries(moods).map(([mood, n]) => `${mood} ${n} 张`).join("、")}`);
  }

  lines.push("");
  lines.push(`待办 id：${item?.id ?? "?"}`);
  lines.push("");
  lines.push(item?.conversation === "active" ? STYLE_HEAD_ACTIVE : STYLE_HEAD);
  lines.push("");
  lines.push(
    [
      "要回的话，调用工具 wechat_reply_pending。最常用的写法是「一句话 + 一个情绪对得上的表情」：",
      `  {"id":"${item?.id ?? ""}","text":"这句话说完再补个表情","stickerMood":"无语"}`,
      "只发文字（正经事、或者情绪对不上任何一张）：",
      `  {"id":"${item?.id ?? ""}","text":"这句说完就完了"}`,
      "只回一个表情（被逗笑、无语、懒得打字）：",
      `  {"id":"${item?.id ?? ""}","stickerMood":"嘲讽"}`,
      "想分几条发（接一句再补一句、先说话再补表情）就用 wechat_plan，最多 3 条，可带 afterMs 停顿：",
      `  {"id":"${item?.id ?? ""}","messages":[{"text":"先说一句"},{"text":"再补一句","afterMs":1800},{"stickerMood":"无语","afterMs":900}]}`,
      "不确定库里有没有合适的情绪，就先调 wechat_stickers 看一眼。",
      ...(item?.briefing
        ? [
            "不说话：直接结束本轮，不用调任何工具（引擎会自己收掉这条简报）。想留个理由也行：",
            `  {"id":"${item?.id ?? ""}","reason":"为什么不回"}`,
          ]
        : [
            "不想回就调用 wechat_skip_pending：",
            `  {"id":"${item?.id ?? ""}","reason":"为什么不回"}`,
          ]),
    ].join("\n"),
  );

  return lines.join("\n");
}

/** 从待办列表里挑出没见过的。纯函数。 */
export function pickNewItems(seen, items) {
  const out = [];
  for (const item of items || []) {
    if (!item || !item.id) continue;
    if (seen.has(item.id)) continue;
    out.push(item);
  }
  return out;
}

/** 会话名归一：去空白与常见标点（列表 OCR 会带进来这些）。 */
function normChat(text) {
  return String(text ?? "")
    .replace(/\s+/g, "")
    .replace(/[\[\]（）()【】·,，.。:：!！?？]/g, "");
}

/**
 * 从「会话对齐表」里找这个会话该用哪个 DSH 会话。
 * 先精确匹配，再按包含匹配（手机上群名会被截断，映射一般写前缀），取最长命中。
 * 纯函数，方便单测。
 */
export function resolveChatSession(chatSessions, chat) {
  const want = normChat(chat);
  if (!want) return "";
  let best = null;
  for (const [key, sid] of Object.entries(chatSessions || {})) {
    if (!sid) continue;
    const k = normChat(key);
    if (!k) continue;
    if (k === want) return sid;
    if (k.length >= 4 && (want.includes(k) || k.includes(want))) {
      if (!best || k.length > best.len) best = { len: k.length, sid };
    }
  }
  return best?.sid ?? "";
}

const SESS_ROOT = path.join(os.homedir(), ".dsh", "sessions");
/** 在 ~/.dsh/sessions/<workspace>/session-<id>/session.v4.jsonl.zstd 里按 id 找日志。 */
function findSessionLog(id) {
  try {
    for (const ws of readdirSync(SESS_ROOT)) {
      const f = path.join(SESS_ROOT, ws, id, "session.v4.jsonl.zstd");
      if (existsSync(f)) return f;
    }
  } catch {}
  return null;
}
function decodeFrames(buf) {
  const out = [];
  let s = 0;
  while (s < buf.length) {
    const i = buf.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), s + 4);
    const e = i === -1 ? buf.length : i;
    try { out.push(zlib.zstdDecompressSync(buf.subarray(s, e))); s = e; } catch { if (i === -1) break; s = i; }
  }
  return Buffer.concat(out).toString("utf8");
}

/** 读会话日志尾部（避免每次解压 18MB 整个文件），返回 turn/end 结果。 */
function readSessionTailText(id, tailBytes = 262144) {
  const file = findSessionLog(id);
  if (!file) return "";
  try {
    const st = statSync(file);
    const start = Math.max(0, st.size - tailBytes);
    const len = st.size - start;
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(len);
    try { readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
    return decodeFrames(buf);
  } catch {
    return "";
  }
}

/**
 * 连续多少个 turn 是被模型请求以「会话/请求本身无效」拒绝的（INVALID_REQUEST / CONTEXT_WINDOW_EXCEEDED）。
 * 这类错误换个干净会话就能恢复；暂时的网络 5xx/限流不算，避免误换掉正常会话。
 */
export function sessionErrorStreak(text, maxScan = 6) {
  const outcomes = [];
  const lines = String(text || "").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && outcomes.length < maxScan; i--) {
    if (!lines[i].includes('"turn/end"')) continue;
    try {
      const e = JSON.parse(lines[i]);
      if (e.type !== "turn/end") continue;
      const r = e.data?.reason;
      if (r?.kind === "error") {
        const code = r.error?.code || r.error?.failure?.code || "";
        outcomes.push(code === "INVALID_REQUEST" || code === "CONTEXT_WINDOW_EXCEEDED");
      } else {
        outcomes.push(false);
      }
    } catch {}
  }
  let n = 0;
  for (const bad of outcomes) { if (!bad) break; n++; }
  return n;
}

/** 从会话日志第一行取 cwd / agentPreset，新建会话时沿用。 */
function sessionHeader(file) {
  try {
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(Math.min(8192, statSync(file).size));
    try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
    const first = decodeFrames(buf).split("\n")[0];
    const j = JSON.parse(first);
    return { cwd: typeof j.cwd === "string" ? j.cwd : "", agentPreset: typeof j.agentPreset === "string" ? j.agentPreset : "" };
  } catch {
    return { cwd: "", agentPreset: "" };
  }
}

export class PendingBridge {
  #engine;
  #sessionId;
  /** 会话对齐表：群名（或前缀）→ 会话 id；命中时优先用，避免多个群混进同一条对话 */
  #chatSessions = {};
  #schedule;
  #intervalMs;
  #rotateAboveMB = 2.5;
  #wakeTimeoutMs;
  #stallMs;
  #createSession;
  #lastBrokenCheckAt = 0;
  #log;
  #onEvent;

  #seen = new Set();
  /** 叫醒失败次数：id -> 次数 */
  #attempts = new Map();
  #staleSkips = new Set();
  #timer = null;
  #busy = false;
  /** #busy 是什么时候置上的：看门狗靠它判断这一轮是不是已经卡死 */
  #busySince = 0;
  /** 轮次序号：看门狗复位后，旧轮次的 finally 不许清掉新轮次的 #busy */
  #runToken = 0;

  #polls = 0;
  #wakes = 0;
  #watchdogResets = 0;
  #lastPollAt = 0;
  #lastWakeAt = 0;
  #lastError = "";
  /** v6.1：图片自动预读（不再等模型想起来调 wechat_read_image） */
  #autoReadImage = true;
  #autoImageTimeoutMs = 45000;
  #imageNotes = new Map();
  /** v6.1：链接/文章自动预读 */
  #autoReadLink = true;
  #autoLinkTimeoutMs = 60000;
  #linkNotes = new Map();
  /** stop() 之后，已经在飞的轮询不许再叫醒新会话（config 改了/插件卸载了） */
  #stopped = false;

  constructor({
    engine,
    sessionId,
    chatSessions = {},
    schedule,
    intervalMs = 8000,
    rotateAboveMB = 2.5,
    wakeTimeoutMs = WAKE_TIMEOUT_MS,
    stallMs = POLL_STALL_MS,
    autoReadImage = true,
    autoImageTimeoutMs = 45000,
    autoReadLink = true,
    autoLinkTimeoutMs = 60000,
    createSession = null,
    log,
    onEvent,
  } = {}) {
    if (!engine || typeof engine.pending !== "function") throw new Error("桥接缺少 engine（要能调 pending/stickers）");
    this.#engine = engine;
    this.#sessionId = String(sessionId || "");
    this.#chatSessions = chatSessions && typeof chatSessions === "object" ? { ...chatSessions } : {};
    // 轮换结果单独存，避免和主配置互相覆盖
    try {
      const ov = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "session-overrides.json"), "utf8"));
      if (ov && typeof ov === "object") Object.assign(this.#chatSessions, ov);
    } catch {}
    this.#schedule = schedule || null;
    this.intervalMs = Math.max(2000, Math.min(120000, Number(intervalMs) || 8000));
    this.#intervalMs = this.intervalMs;
    this.#rotateAboveMB = Math.max(0.2, Number(rotateAboveMB) || 2.5);
    this.#wakeTimeoutMs = Number(wakeTimeoutMs) || WAKE_TIMEOUT_MS;
    this.#stallMs = Number(stallMs) || POLL_STALL_MS;
    this.#autoReadImage = autoReadImage !== false && process.env.MIMICD_AUTO_IMAGE !== "off";
    this.#autoImageTimeoutMs = Math.max(5000, Math.min(90000, Number(autoImageTimeoutMs) || 45000));
    this.#autoReadLink = autoReadLink !== false && process.env.MIMICD_AUTO_LINK !== "off";
    this.#autoLinkTimeoutMs = Math.max(5000, Math.min(120000, Number(autoLinkTimeoutMs) || 60000));
    this.#createSession = typeof createSession === "function" ? createSession : null;
    this.#log = typeof log === "function" ? log : () => {};
    this.#onEvent = typeof onEvent === "function" ? onEvent : () => {};
  }

  status() {
    const now = Date.now();
    return {
      running: Boolean(this.#timer),
      sessionId: this.#sessionId,
      chatSessions: { ...this.#chatSessions },
      intervalMs: this.#intervalMs,
      wakeTimeoutMs: this.#wakeTimeoutMs,
      stallMs: this.#stallMs,
      busy: this.#busy,
      busyMs: this.#busy ? now - this.#busySince : 0,
      lastPollAt: this.#lastPollAt,
      lastWakeAt: this.#lastWakeAt,
      lastError: this.#lastError,
      polls: this.#polls,
      wakes: this.#wakes,
      watchdogResets: this.#watchdogResets,
      pendingSeen: this.#seen.size,
      attempts: this.#attempts.size,
    };
  }

  /** 会话轮换后用：不重建桥接实例，直接切到新会话。 */
  setSessionId(id) {
    const v = String(id || "").trim();
    if (!v) return false;
    this.#sessionId = v;
    return true;
  }

  /** 会话对齐表热更新（设置页保存后调用）。 */
  setChatSessions(map) {
    this.#chatSessions = map && typeof map === "object" ? { ...map } : {};
    return true;
  }

  /**
   * v6.1：待办里有图片时，唤醒前先让引擎读一下最后一张，把描述直接塞进提示词。
   * 不再依赖模型「这一轮想起来调 wechat_read_image」。
   */
  async #autoReadImageIfNeeded(item) {
    if (!this.#autoReadImage || !item) return;
    if (item.imageNote || item.imageError) return;
    const msgs = Array.isArray(item.messages) ? item.messages : [];
    const imgs = msgs.filter((m) => typeof m?.text === "string" && m.text.startsWith("[图片"));
    if (imgs.length === 0) return;
    const last = imgs[imgs.length - 1];
    const key = `${item.id ?? ""}|${last.localId ?? ""}|${last.at ?? ""}`;
    const cached = this.#imageNotes.get(key);
    if (cached) {
      item.imageNote = cached;
      return;
    }
    try {
      const r = await withTimeout(
        this.#engine.readImage(String(item.chat ?? ""), {
          which: 1,
          ...(typeof last.localId === "number" ? { localId: last.localId } : {}),
          ...(typeof last.at === "number" ? { at: last.at } : {}),
          ...(typeof item.pcHash === "string" ? { hash: item.pcHash } : {}),
        }),
        this.#autoImageTimeoutMs,
        "自动识图超时",
      );
      if (r?.ok && r.text) {
        item.imageNote = String(r.text).slice(0, 500);
        this.#imageNotes.set(key, item.imageNote);
        if (this.#imageNotes.size > 20) this.#imageNotes.delete(this.#imageNotes.keys().next().value);
        this.#log(`自动识图 ok：${item.chat} · ${item.imageNote.slice(0, 40)}`);
      } else {
        item.imageError = String(r?.reason ?? "没读出图片");
        this.#log(`自动识图失败：${item.chat} · ${item.imageError}`);
      }
    } catch (err) {
      item.imageError = String(err?.message || err);
      this.#log(`自动识图失败：${item.chat} · ${item.imageError}`);
    }
  }

  /**
   * v6.1：待办里有链接/文章时，唤醒前先让引擎读一下，把标题/正文塞进提示词。
   * 图片已经先读过的待办不重复读链接，避免一次唤醒拖太久。
   */
  async #autoReadLinkIfNeeded(item) {
    if (!this.#autoReadLink || !item) return;
    if (item.linkNote || item.linkError || item.imageNote || item.imageError) return;
    const msgs = Array.isArray(item.messages) ? item.messages : [];
    const links = msgs.filter(
      (m) => typeof m?.text === "string" && (m.text.startsWith("[链接]") || m.text.startsWith("[文章]")),
    );
    if (links.length === 0) return;
    const key = `${item.id ?? ""}|${links.length}`;
    const cached = this.#linkNotes.get(key);
    if (cached) {
      item.linkNote = cached;
      return;
    }
    try {
      const r = await withTimeout(
        this.#engine.readLink(String(item.chat ?? ""), 1),
        this.#autoLinkTimeoutMs,
        "自动读链接超时",
      );
      if (r?.ok && (r.text || r.title)) {
        item.linkNote = [r.title ? `标题：${String(r.title).slice(0, 80)}` : "", String(r.text ?? "").slice(0, 800)]
          .filter(Boolean)
          .join("\n");
        this.#linkNotes.set(key, item.linkNote);
        if (this.#linkNotes.size > 20) this.#linkNotes.delete(this.#linkNotes.keys().next().value);
        this.#log(`自动读链接 ok：${item.chat} · ${String(r.title ?? "").slice(0, 40)}`);
      } else {
        item.linkError = String(r?.reason ?? "没读出链接");
        this.#log(`自动读链接失败：${item.chat} · ${item.linkError}`);
      }
    } catch (err) {
      item.linkError = String(err?.message || err);
      this.#log(`自动读链接失败：${item.chat} · ${item.linkError}`);
    }
  }

  /** 这条待办该叫醒哪个会话：先看会话对齐表，再退回默认会话。 */
  sessionFor(chat) {
    return resolveChatSession(this.#chatSessions, chat) || this.#sessionId;
  }

  /** 叫醒一次会话；返回 schedule 的结果（失败抛错）。 */
  async wake(item) {
    const schedule = this.#schedule;
    if (!schedule || typeof schedule.create !== "function") throw new Error("schedule 服务不可用");
    // 会话对齐：这个群有专属会话就用它，否则退回默认会话。
    // 两个群共用一个会话时，主模型会把两个群的话混在一起（用户明确要求不能串话题）。
    const targetSession = this.sessionFor(item?.chat);
    if (!targetSession) {
      throw new Error("没有配置唤醒会话（设置页里选默认会话，或给这个群指定专属会话）");
    }

    // 具体事物先联网查一轮，把结果塞进 prompt（模型可以不搜就编，这里直接给它资料）
    if (item?.needSearch) {
      const q = [...(item.messages || [])].reverse().find((m) => m.from === "other")?.text ?? "";
      try {
        const dsToken = readDshDeepseekToken();
        const r = await withTimeout(
          webSearch(String(q).slice(0, 120), { count: 4, ...(dsToken ? { deepseekToken: dsToken } : {}) }),
          6000,
          "搜索超时",
        );
        item.webNote = r?.ok ? `来源：${r.engine}\n${formatHits(r.hits, r.engine)}` : "";
      } catch {
        item.webNote = "";
      }
    }

    await this.#autoReadImageIfNeeded(item);
    await this.#autoReadLinkIfNeeded(item);

    let moods = null;
    try {
      moods = (await this.#engine.stickers())?.moods ?? null;
    } catch {
      moods = null;
    }

    const prompt = formatPendingPrompt(item, moods);
    const at = new Date(Date.now() + 800).toISOString();
    const modern = {
      title: `微信消息 · ${item.chat}`,
      prompt,
      timing: { kind: "at", at },
      target: { kind: "session", sessionId: targetSession },
    };

    let result;
    try {
      result = await withTimeout(
        schedule.create(modern),
        this.#wakeTimeoutMs,
        `叫醒超时：${Math.round(this.#wakeTimeoutMs / 1000)}s 内 schedule.create 没返回`,
      );
    } catch (err) {
      // 超时的场合不要再用旧签名重试：create 可能只是慢，再叫一次等于重复唤醒。
      if (/叫醒超时/.test(String(err?.message))) throw err;
      result = await withTimeout(
        schedule.create(targetSession, { title: modern.title, prompt, at }),
        this.#wakeTimeoutMs,
        `叫醒超时（旧签名）：${Math.round(this.#wakeTimeoutMs / 1000)}s 内 schedule.create 没返回`,
      );
    }
    // 回执给引擎：确实叫醒过。待办过期时才能区分「模型沉默」和「桥接没叫醒」。
    try {
      await this.#engine.markWoken?.(item.id);
    } catch {
      /* 老引擎没有这个接口就算了 */
    }
    return result;
  }

  /** 一轮：取待办 → 对新的逐个唤醒 → 清掉已经消失的 id。 */
  /** 会话太大就轮换：把当前会话头 + 最近若干拍复制成新 id，再改映射（不碰配置主体）。 */
  async #maybeRotate() {
    const maxBytes = (this.#rotateAboveMB || 2.5) * 1024 * 1024;
    let changed = false;
    for (const [chat, id] of Object.entries(this.#chatSessions)) {
      if (!id) continue;
      const file = findSessionLog(id);
      if (!file) continue;
      let st;
      try { st = statSync(file); } catch { continue; }
      if (st.size < maxBytes) continue;
      let lines;
      try { lines = decodeFrames(readFileSync(file)).split("\n").filter(Boolean); } catch { continue; }
      // 空闲判定：最后一次 turn/start 之后已经有 turn/end（尾部可能还有投递记录）
      const lastStart = lines.map((l) => l.includes('"turn/start"')).lastIndexOf(true);
      const lastEnd = lines.map((l) => l.includes('"turn/end"')).lastIndexOf(true);
      if (lastEnd <= lastStart) continue; // 正在跑，下一拍再说
      let start = Math.max(1, lines.length - 800);
      for (let k = lines.length - 1; k >= start; k--) {
        if (lines[k].includes('"turn/start"')) { start = k; break; }
      }
      const newId = "session-" + randomUUID();
      // 头要留够：只留 4 行 DSH 会当坏会话不加载（2026-12-09 实测）；保留前 300 行结构
      const head = lines.slice(0, 300).map((l) => l.split(id).join(newId));
      const tail = lines.slice(start).map((l) => l.split(id).join(newId));
      const dir = path.join(path.dirname(path.dirname(file)), newId);
      try {
        mkdirSync(dir, { recursive: true });
        const text = [...head, ...tail].join("\n") + "\n";
        writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(Buffer.from(text, "utf8")));
      } catch { continue; }
      this.#chatSessions[chat] = newId;
      changed = true;
      this.#log(`会话轮换：${chat} → ${newId.slice(0, 14)}（${Math.round(st.size / 1024)}KB）`);
      this.#onEvent("note", { stage: "session-rotate", chat, from: id, to: newId, size: st.size }, { src: "bridge" });
    }
    if (changed) {
      try { writeFileSync(path.join(PLUGIN_ROOT, "session-overrides.json"), JSON.stringify(this.#chatSessions, null, 2), "utf8"); } catch {}
    }
  }

  #sessionIsBroken(id) {
    if (!this.#createSession || !id) return false;
    const text = readSessionTailText(id);
    return Boolean(text) && sessionErrorStreak(text, 6) >= 2;
  }

  /** 模型请求连续被拒（INVALID_REQUEST / CONTEXT_WINDOW_EXCEEDED）→ 用 DSH 正式接口新建会话并切过去。 */
  async #rotateBrokenSession(oldId, items = []) {
    if (!this.#createSession || !oldId) return false;
    const oldFile = findSessionLog(oldId);
    const header = oldFile ? sessionHeader(oldFile) : { cwd: "", agentPreset: "" };
    let res;
    try {
      res = await this.#createSession({
        ...(header.cwd ? { cwd: header.cwd } : {}),
        ...(header.agentPreset ? { agentPreset: header.agentPreset } : {}),
      });
    } catch (err) {
      this.#log(`自动换会话失败：不能新建会话（${String(err?.message || err)}）`);
      return false;
    }
    const newId = typeof res === "string" ? res : res?.sessionId;
    if (!newId || newId === oldId) {
      this.#log(`自动换会话失败：DSH 没返回新会话 id`);
      return false;
    }
    const affected = [];
    for (const [chat, id] of Object.entries(this.#chatSessions)) {
      if (id === oldId) { this.#chatSessions[chat] = newId; affected.push(chat); }
    }
    const wasDefault = this.#sessionId === oldId;
    if (wasDefault) this.#sessionId = newId;
    try { saveConfig({ bridge: { sessionId: this.#sessionId, chatSessions: this.#chatSessions } }); } catch (err) {
      this.#log(`自动换会话：保存配置失败（内存里仍已切换）：${String(err?.message || err)}`);
    }
    try { writeFileSync(path.join(PLUGIN_ROOT, "session-overrides.json"), JSON.stringify(this.#chatSessions, null, 2), "utf8"); } catch {}
    // 现在还有效的待办允许立刻用新会话再唤醒一次，不必等它过期。
    for (const item of items) {
      if (item?.id && affected.includes(item.chat)) { this.#seen.delete(item.id); this.#attempts.delete(item.id); }
    }
    this.#log(`会话自动换新：${oldId.slice(0, 16)} → ${newId.slice(0, 16)}（连续模型请求被拒${affected.length ? `；换给：${affected.join("、")}` : "；默认会话"}）`);
    this.#onEvent("note", { stage: "session-auto-rotate", from: oldId, to: newId, chats: affected, wasDefault, reason: "model-request-rejected" });
    return true;
  }

  async #ensureHealthySessions(items = []) {
    if (!this.#createSession) return 0;
    const now = Date.now();
    if (now - this.#lastBrokenCheckAt < 15000) return 0;
    this.#lastBrokenCheckAt = now;
    const ids = new Set([this.#sessionId, ...Object.values(this.#chatSessions)].filter(Boolean));
    let changed = 0;
    for (const id of ids) {
      if (!this.#sessionIsBroken(id)) continue;
      if (await this.#rotateBrokenSession(id, items)) changed++;
    }
    return changed;
  }

  async pollOnce() {
    // 轮换暂时停用：克隆出来的会话 DSH 不认（2026-12-09 实测两例都不唤醒）
    // void this.#maybeRotate().catch(() => {});
    const hb = (m) => { try { appendFileSync(path.join(PLUGIN_ROOT, "..", "data", "bridge-hb.log"), new Date().toISOString() + " " + m + "\n"); } catch {} };
    hb("poll");
    if (this.#busy) return 0;
    this.#busy = true;
    this.#busySince = Date.now();
    const token = ++this.#runToken;
    this.#polls++;

    try {
      const body = await this.#engine.pending();
      const items = Array.isArray(body?.items) ? body.items : [];
      this.#lastPollAt = Date.now();
      this.#lastError = "";
      try { await this.#ensureHealthySessions(items); } catch (err) { this.#log(`会话健康检查失败：${String(err?.message || err)}`); }

      // 积压门：DSH 挂掉期间攒下的待办，恢复后不要一次全补发（2026-12-03 用户：一下子发好多）。
      const STALE_MS = 3 * 60_000;
      for (const item of items) {
        const t = Number(item.createdAt);
        if (!Number.isFinite(t) || Date.now() - t <= STALE_MS) continue;
        if (this.#seen.has(item.id) || this.#staleSkips.has(item.id)) continue;
        this.#staleSkips.add(item.id);
        this.#seen.add(item.id);
        try {
          await this.#engine.skip(item.id, "积压太旧，不补发");
          this.#log(`待办 ${String(item.id).slice(0, 8)} 已积压 ${Math.round((Date.now() - t) / 60000)} 分钟，跳过「${item.chat}」`);
        } catch {}
      }
      const fresh = pickNewItems(this.#seen, items).filter((item) => {
        const t = Number(item.createdAt);
        return !Number.isFinite(t) || Date.now() - t <= STALE_MS;
      });
      let woke = 0;

      for (const item of fresh) {
        if (this.#stopped) break;
        try {
          hb("wake " + item.chat);
          try { await this.wake(item); hb("wake ok"); } catch (e) { hb("wake err " + String(e?.message || e)); throw e; }
          this.#seen.add(item.id);
          this.#attempts.delete(item.id);
          this.#wakes++;
          this.#lastWakeAt = Date.now();
          // 记上叫醒的是哪个会话：多群对齐后，排查「串话题」第一眼看的就是这个
          const target = this.sessionFor(item.chat);
          const tag = target === this.#sessionId ? "" : "（专属会话）";
          this.#log(`已叫醒会话处理「${item.chat}」（${String(item.id).slice(0, 8)}）${tag} → ${String(target).slice(0, 20)}`);
          this.#onEvent({ type: "wake", id: item.id, chat: item.chat });
          woke++;
        } catch (err) {
          // 叫醒失败不能当成「已处理」：失败一次就永远没人回是不行的。
          // 允许重试，但要有上限，免得一条坏待办每 8 秒刷一辈子日志。
          const n = (this.#attempts.get(item.id) ?? 0) + 1;
          this.#attempts.set(item.id, n);
          const reason = String(err?.message || err);
          if (n >= WAKE_MAX_ATTEMPTS) {
            this.#seen.add(item.id);
            this.#attempts.delete(item.id);
            this.#log(`叫醒失败 ${n} 次，走直连兜底「${item.chat}」（${String(item.id).slice(0, 8)}）：${reason}`);
            let settled = false;
            try {
              const out = await fallbackReply(item);
              if (out && out.text) {
                await fetch("http://127.0.0.1:65480/pending/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: item.id, plan: { speak: true, messages: [{ text: out.text }], reason: "DSH掉线兜底" } }) });
                settled = true;
                this.#log(`兜底已发「${item.chat}」：${out.text.slice(0, 30)}`);
              } else if (out && out.skip) {
                await fetch("http://127.0.0.1:65480/pending/skip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: item.id, reason: "兜底也判断不接" }) });
                settled = true;
              }
            } catch (err) {
              this.#log(`兜底失败：${err?.message || err}`);
            }
            if (!settled) {
              // 兜底也没兜住：必须把待办关掉，否则它永远占着 pendingOpen，后面所有消息都被它堵死
              try {
                await fetch("http://127.0.0.1:65480/pending/skip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: item.id, reason: "唤醒失败且兜底无效，放弃这一条" }) });
                this.#log(`待办 ${String(item.id).slice(0, 8)} 已强制关闭（放弃这一条）`);
              } catch {}
            }
          } else {
            this.#log(`叫醒失败（第 ${n}/${WAKE_MAX_ATTEMPTS} 次，下次重试）：${reason}`);
          }
          this.#onEvent({ type: "wake-error", id: item.id, error: reason });
        }
      }

      // 待办里已经消失的 id 清掉，避免两个 Map/Set 无限增长
      const alive = new Set(items.map((i) => i.id));
      for (const id of this.#seen) if (!alive.has(id)) this.#seen.delete(id);
      for (const id of this.#attempts.keys()) if (!alive.has(id)) this.#attempts.delete(id);

      return woke;
    } catch (err) {
      this.#lastError = String(err?.message || err);
      throw err;
    } finally {
      // 看门狗可能已经把 #busy 复位、并让新一轮接管：只有当前轮次能清 #busy
      if (this.#runToken === token) {
        this.#busy = false;
        this.#busySince = 0;
      }
    }
  }

  /**
   * 卡死的轮询：强制把 #busy 复位，让下一拍能重新开始。
   * 返回是否真的复位了。
   */
  unstick() {
    if (!this.#busy) return false;
    const stuckMs = Date.now() - this.#busySince;
    if (stuckMs < this.#stallMs) return false;
    this.#busy = false;
    this.#busySince = 0;
    this.#watchdogResets++;
    this.#runToken++;
    this.#log(`看门狗：上一轮轮询卡了 ${Math.round(stuckMs / 1000)}s 没结束，强制复位重来`);
    this.#onEvent({ type: "watchdog-reset", stuckMs });
    return true;
  }

  start() {
    if (this.#timer) return false;
    this.#stopped = false;
    this.#log(
      `桥接启动：轮询 ${this.#intervalMs}ms · 叫醒超时 ${Math.round(this.#wakeTimeoutMs / 1000)}s · 看门狗 ${Math.round(this.#stallMs / 1000)}s · 会话 ${this.#sessionId.slice(0, 8)}`,
    );
    const tick = () => {
      // 先看上一轮是不是早该结束了；卡死就复位，否则这一拍又是空转。
      try {
        this.unstick();
      } catch {
        /* ignore */
      }
      this.pollOnce().catch((err) => this.#log(`轮询失败：${err?.message || err}`));
    };
    tick();
    this.#timer = setInterval(tick, this.#intervalMs);
    if (this.#timer.unref) this.#timer.unref();
    return true;
  }

  stop() {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.#busy = false;
    this.#busySince = 0;
    this.#runToken++;
  }
}
