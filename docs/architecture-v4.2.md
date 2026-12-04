# mimicd 4.2 · 回合架构（Planner + 会话状态）

> 2026-12-01。4.1 的契约是「引擎决定回不回 → 模型写一句」；4.2 把「这一回合怎么回」交给模型先出计划，
> 引擎按计划执行。这是和 3.0/4.1 观感拉开差距的那一层，不是再加参数。

图：[`diagrams/v4.2-architecture.png`](diagrams/v4.2-architecture.png)（源 HTML 同目录）

## 链路

```
感知/世界/记忆 ──► 会话状态 ConversationState（topic / wantToSay / 我上次说什么）
                        │
注意力 + 防抖 ──────────┘
                        ▼
                  Planner（模型，一次调用）
                        │  输出计划，不输出正文
                        ▼
        wechat_plan → POST /pending/plan
                        │
        计划执行器：1–3 条（afterMs 延迟，模拟打字）
                        │
                 真机发送（不变）
                        │
        写回：topic / wantToSay / markReplied / 记忆抽取
```

## 计划 JSON

```json
{
  "speak": true,
  "replyTo": "11:06 我那条「我这鱼也算有眼睛了」",
  "topic": "义眼/纸牌",
  "wantToSay": "下次问他显卡预算",
  "messages": [
    {"text": "那我这算开天眼了"},
    {"text": "不过纸牌还是算了", "afterMs": 3500}
  ]
}
```

- `speak:false` = 这一轮不接（`reason` 里写为什么）；
- `messages` 最多 3 条，`afterMs` 每条之前停多久（0–60s，总 180s）；
- `topic` / `wantToSay` 写回会话状态，下一拍继续用。

## 代码

| 位置 | 作用 |
|---|---|
| `src/daemon/plan.ts` | 计划校验（条数/长度/延迟上限） |
| `src/daemon/server.ts` `/pending/plan` | 按计划发多条、写回状态、清欠账、落 `plan.executed` |
| `src/daemon/autochat.ts` | 把 `topic` / `wantToSay` 带进待办；主动搭话也走 proactive 待办 |
| `src/world/state.ts` | `topic` / `wantToSay` 持久化 |
| `plugin/index.js` `wechat_plan` | 模型侧入口 |
| `plugin/lib/bridge.js` | 提示词改成「先说计划」；主动搭话也走计划 |

## 验证

- 542 个离线用例（新增计划校验 + `/pending/plan` 端到端）；
- 真机主动搭话测试（2026-12-01，发到 张三 私聊）：
  `proactive.pending(chat=张三)` → `send.succeeded "显卡链接我找着呢 / 你要5080还是5070ti"` → `plan.executed(parts=1)`。
  测试后已把白名单和主动限频恢复成产线值，并清掉测试用的记忆话题。

## 还没做完的

- 计划里的 `messages` 是否真拆成 2–3 条，取决于模型；这次实测它写了一条带换行的文本（引擎仍按换行分条发）。
- 「过一会儿补一句」目前靠 `afterMs` 在同一回合里等；跨回合的续话要等后续把 `wantToSay` 变成下一次主动机会。
- 指标（回复率 / 自重复率 / 指代前文比例 / 主动条数）还没接自动统计，先在事件流里人工看。