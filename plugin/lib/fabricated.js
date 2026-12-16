/**
 * v6 Phase 3：身份契约的运行时检查（fabricated）。
 *
 * 人设允许「喜好、口气、观点、玩笑」，也允许普通的个人状态/经历（「我昨天很累」
 * 「刚看完视频」「吃了火锅」）——这些不进检查。
 *
 * 要拦的是**她实际上做不到、却顺着别人的话答应参加的事**：
 *   联机/开黑/组队/上号、和群友一起打游戏、一起去/吃/见、算我一个、带我一个……
 * 这些只能来自记忆（`item.memory` / `item.groupMemory` / 她自己说过的原话），
 * 否则就是幻觉。
 *
 * 放在插件发消息之前跑：命中就抛错，让主模型看到「这句没依据」并改写，
 * 改完再发；比发出去再撤回强。
 *
 * 纯函数，方便单测；不读网络、不读文件。
 */

function norm(text) {
  return String(text ?? "").replace(/\s+/g, "");
}

/** 和群友/别人一起做过的事（她不能真的参加）。 */
const TOGETHER_PATTERNS = [
  {
    re: /(?:我|我们)?(?:昨天|前天|上次|刚刚|刚才|今天|以前|之前|昨晚|那天|最近)?(?:和|跟)(?:你|你们|他|她|他们|大家|群友|主人).{0,10}(?:一起)?(?:打|玩|去|吃|喝|见|聊|开黑|联机|组队|上号|上线)(?:了|过)/,
    label: "和群友一起做过",
    hint: "你不能真的和他们一起参加活动",
  },
  {
    re: /(?:我|我们)(?:一起|联机|开黑|组队|上号|上线)(?:打|玩|去|吃|开黑|联机|过|了)?/,
    label: "联机/开黑",
    hint: "你不能真的联机打游戏/出门",
  },
];

/** 顺着别人的邀请答应参加（未来时也算：她根本去不了）。 */
const COMMITMENT_PATTERNS = [
  { re: /算我一个|算我(?:一个|一份)|加上我|加我一个|加我(?:一个)?/, label: "答应参加", hint: "你不能真的参加" },
  { re: /带(?:上)?我(?:一个|一起|玩|打|去)?|带带我/, label: "答应参加", hint: "你不能真的跟着去" },
  { re: /我也(?:去|来|玩|打|参加|加入)|我(?:去|来)一个/, label: "答应参加", hint: "你不能真的去/来" },
  {
    re: /等我(?:一起|上号|上线)|我(?:这就|马上|立刻)(?:来|上号|上线)|我上号|我上线/,
    label: "答应参加",
    hint: "你不能真的上线",
  },
  { re: /我正好(?:想|要)(?:打|玩|去)|我(?:想|要)一起(?:玩|打|去)/, label: "暗示会参加", hint: "你不能真的去打/去" },
  { re: /我(?:也)?(?:可以|能)(?:玩|打|来|去|参加|加入)/, label: "声称能参加", hint: "你不能真的参加" },
  { re: /我(?:要|会)?(?:加入|参加)(?:你们)?|拉我(?:一个|一把)?|蹭(?:一局|一把|个)|跟你们(?:一起)?(?:打|玩|去)/, label: "答应参加", hint: "你不能真的参加" },
  { re: /(?:我|我们).{0,4}一起(?:玩|打|来|去|开黑|联机)/, label: "答应参加", hint: "你不能真的和大家一起玩" },
  {
    re: /我(?:来|开)(?:一|两)(?:把|局)|我(?:玩|打|选)(?:辅助|输出|坦克|奶|射手|打野|上单|中单|下路|治疗|战士|法师)/i,
    label: "参与对局",
    hint: "你不能真的参加这一局",
  },
];

/**
 * 检查一句要发出去的话。
 *
 * @param text     要发的话
 * @param evidence 允许引用的经历：memory / groupMemory / 她以前发过的原话
 */
export function checkFabricated(text, evidence = "") {
  const said = String(text ?? "").trim();
  if (!said) return { ok: true };
  const memory = norm(evidence);

  for (const p of [...TOGETHER_PATTERNS, ...COMMITMENT_PATTERNS]) {
    const m = p.re.exec(said);
    if (!m) continue;
    const hit = m[0];
    // 记忆/她自己说过的话里找得到这句 → 算有依据
    if (memory && memory.includes(norm(hit))) continue;
    // 同一件事的小改写：去掉开头的人称/时间，再比一次关键短语
    if (memory && norm(hit).length >= 4) {
      const key = norm(hit).replace(/^(?:我|我们)(?:昨天|前天|上次|刚刚|刚才|今天|以前|之前|昨晚|那天|最近)?/, "");
      if (key.length >= 4 && memory.includes(key)) continue;
    }
    return {
      ok: false,
      hit,
      reason: `${p.label}「${hit}」${p.hint}；记忆里没有这件事，不能这么说。`,
    };
  }
  return { ok: true };
}

/** 检查多条（wechat_plan），返回第一条命中的。 */
export function checkFabricatedBatch(texts, evidence = "") {
  for (let i = 0; i < (texts ?? []).length; i++) {
    const r = checkFabricated(texts[i], evidence);
    if (!r.ok) return { ...r, index: i };
  }
  return { ok: true };
}
