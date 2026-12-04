/**
 * 防抖（v4.1 P1.5）：真人说话是一句一句敲的，机器人不能看见半句就抢答。
 *
 * 这一层只回答一个问题：**这批消息还要不要再等一会儿**。
 * 档位抄 MaiBot（natural 是默认）：
 *   fast    安静 1s / 活跃 3s / 同人 1s / 换人 0.5s / 整批上限 8s
 *   natural 安静 2.5s / 活跃 6s / 同人 2.5s / 换人 1s / 整批上限 10s
 *   steady  安静 5s / 活跃 9s / 同人 5s / 换人 3s / 整批上限 12s
 *
 * 判定依据是我们自己的 `firstSeenAt`（引擎第一次看到这条消息的时间），
 * 不是服务端时间 —— PC 分支 4 秒一拍，等的是"下一拍能不能把这一波看全"。
 * 纯函数，方便离线回放。
 */

export type DebounceMode = "off" | "fast" | "natural" | "steady";

export interface DebouncePreset {
  /** 上一波结束超过 30s，算"安静"，开新批时等这么久 */
  quietMs: number;
  /** 群还在活跃时，开新批等这么久 */
  activeMs: number;
  /** 同一个人接着补一句 */
  sameMs: number;
  /** 换人说话（可能是在接别人的话，别急着插） */
  switchMs: number;
  /** 整批最多等这么久，防止一直有人说话就永远不开口 */
  capMs: number;
}

export const DEBOUNCE_PRESETS: Record<Exclude<DebounceMode, "off">, DebouncePreset> = {
  fast: { quietMs: 1000, activeMs: 3000, sameMs: 1000, switchMs: 500, capMs: 8000 },
  natural: { quietMs: 2500, activeMs: 6000, sameMs: 2500, switchMs: 1000, capMs: 10000 },
  steady: { quietMs: 5000, activeMs: 9000, sameMs: 5000, switchMs: 3000, capMs: 12000 },
};

/** 两条消息之间超过这个间隔，就认为是"安静"（新一批）而不是"活跃" */
const QUIET_GAP_MS = 30_000;

export interface DebounceMessage {
  from: "me" | "other" | "unknown";
  text: string;
  sender?: string;
  firstSeenAt: number;
}

export interface DebounceWait {
  /** 还要等多久（毫秒） */
  waitMs: number;
  /** 等到什么时刻就可以放行 */
  until: number;
  /** 人话理由，进事件流 */
  reason: string;
}

function senderOf(m: DebounceMessage): string {
  return m.sender ? String(m.sender) : "";
}

/**
 * 算出这批消息还要不要等。返回 null = 现在就可以处理。
 * 只统计**对方**的消息：自己刚发的那条不该拖住下一句。
 */
export function debounceWait(
  messages: DebounceMessage[],
  now: number,
  mode: Exclude<DebounceMode, "off">,
): DebounceWait | null {
  const preset = DEBOUNCE_PRESETS[mode];
  const others = (messages || [])
    .filter((m) => m && m.from === "other")
    .sort((a, b) => a.firstSeenAt - b.firstSeenAt);
  if (others.length === 0) return null;

  const latest = others[others.length - 1]!;
  const prev = others[others.length - 2];
  const earliest = others[0]!;

  const quiet = !prev || latest.firstSeenAt - prev.firstSeenAt > QUIET_GAP_MS;
  let waitMs: number;
  let why: string;
  if (quiet) {
    waitMs = preset.quietMs;
    why = "这一波刚开头";
  } else {
    const same = senderOf(prev) !== "" && senderOf(latest) !== "" && senderOf(prev) === senderOf(latest);
    if (same) {
      waitMs = preset.sameMs;
      why = "同一个人还在续发";
    } else {
      waitMs = Math.min(preset.switchMs, preset.activeMs);
      why = "换人说话了";
    }
  }

  const until = Math.min(latest.firstSeenAt + waitMs, earliest.firstSeenAt + preset.capMs);
  if (until <= now) return null;
  return { waitMs: until - now, until, reason: `${mode} 档防抖：${why}` };
}