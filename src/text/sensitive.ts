/**
 * 上游审核规避：把容易触发「输入内容审核」的消息从上下文里拿掉。
 *
 * 2026-12-03：百炼对**输入**做审核（data_inspection_failed），群里聊航母/补给舰/新闻卡片时
 * 整轮 400，模型连工具都调不了，待办卡住 → 一上午不回。这里只做最保守的词面过滤：
 * 命中就把这条消息从提示词里剔除（不是改写），剩下的照常聊；整批都命中就这一轮不接。
 */

const SENSITIVE =
  /航母|军舰|战舰|补给舰|导弹|核弹|军事|战争|开战|军队|部队|解放军|美军|日军|政治|政府|政权|主席|总统|共产党|国民党|大选|选举|新闻联播|记者|示威|游行|镇压|色情|裸|嫖|卖淫/;

export function looksSensitive(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  return SENSITIVE.test(t);
}

/** 把一批消息里的敏感条目标掉；返回剩下的和剔除了几条。 */
export function dropSensitive<T extends { text?: string }>(messages: T[]): { kept: T[]; dropped: number } {
  const kept: T[] = [];
  let dropped = 0;
  for (const m of messages) {
    if (looksSensitive(String(m?.text ?? ""))) dropped++;
    else kept.push(m);
  }
  return { kept, dropped };
}
