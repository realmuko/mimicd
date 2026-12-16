# v6 Phase 0.5：回复评分已接（只采集，不改行为）

> 2026-12-14。之前 `outcomes/feedback` 只有表，没有采集/打分；现在补上最小闭环。

## 1. 怎么打分

发送成功后等 **10 分钟**，看同一会话里回复之后的消息：

- 没人接 → `score=0`，`auto_ignored`；
- 有人接 → `score=1`；5 分钟内接 +0.5；
- 被 @/叫名字/引用她的话 → 再 +0.5，最高 2，`auto_engaged`。

写入：

- `outcomes(reply_id, features, score, computed_at, detail)`；
- `feedback(reply_id, signal, label, note, source='auto', weight=score/2)`。

`features` 记录：`replies / mentions / quotes / firstReplyMs`。

## 2. 实现位置

- 纯函数：`src/context/outcomes.ts`（`scoreReplyOutcome`）；
- DB：`unscoredReplies` / `messagesAfter` / `insertOutcome` / `insertFeedback` / `countOutcomes`；
- 引擎：`AutoChat.#maybeScoreReplies()`，每拍扫最近 24h 未评分回复，只处理发出 ≥10 分钟的；
- 配置：`autochat.scoring`（默认开，`waitMs=10min`、`windowMs=10min`、`maxPerTick=10`）。

## 3. 实测

14:08 重启后第一次扫描：

```
outcomes 45 条 / feedback 45 条
score 1.5「114s 后有人接」
score 1.5「284s 后有人接」
score 0「10 分钟内没人接」
```

## 4. 没做的

- **分数还没有反馈到行为**：话题排序、主动额度、风格都还没读 score；
- **沉默没评分**：`silences.outcome`（T+5/10 判断 right / wrong_missed）仍是 Phase 0.4 欠账；
- 没有面板/报表，只能用 SQL 看；
- 被“接话”不等于“接得好”，score 只是是否有人理，不是质量分。

下一步建议：先出「评分周报/最近分布」给主人看，再决定要不要让分数影响话题选择。

## 5. 沉默评分（Phase 0.4）

`AutoChat.#maybeScoreSilences()`：对 10 分钟前的沉默扫后续消息：

- 有人 @/叫名字 → `wrong_missed`；
- 群里继续聊但没人找她 → `right`；
- 窗口里没有新消息 → `unknown`。

**重要修正**：`engine_gate` 沉默是「闸门没放行」，不是模型主动选择沉默；4 秒一拍会产生大量重叠记录，
拿后面的 @ 去判会虚高成 `wrong_missed`。所以：

- `engine_gate` 一律标 `unknown`，不参与判断；
- 只对 `model_skip` 做 right/wrong_missed；
- 历史遗留的 gate `wrong_missed` 保留，但报表分开显示、不用于结论。

## 6. 报表

```bash
node tools/dev/score-report.mjs --days 7 --limit 8
```

输出：回复评分条数/平均分/分布/标签、沉默评分（model_skip + gate 分开）、最近没人接的回复、最近有回应的回复。

### 第一次报表（14:30）

- 回复评分：50 条，平均 1.54；0 分 4、1 分 2、1.5 分 26、2 分 18；
- `auto_engaged` 18、`auto_reply` 28、`auto_ignored` 4；
- 沉默：`model_skip` 只有 3 条（right 1 / unknown 1 / pending 1），`engine_gate` 大量但已不作为判断依据。

**暴露出的下一个问题**：模型选择沉默时经常直接结束、不调 `skip`，所以 `model_skip` 极少；
沉默评分现在几乎没有样本，待办也会空转到 TTL。

## 7. 模型沉默自动记账（14:35 加）

之前模型选择不说时经常直接结束、不调 `skip`，所以 `model_skip` 只有 3 条，沉默评分几乎没有样本。

现在 `PendingQueue` 加 `onExpire` 回调：

- 待办 5 分钟到期仍 `open`（既没回也没 skip）→ daemon 调 `AutoChat.notePendingExpired()`；
- 写一条 `model_skip` 沉默：
  - `ruleReason = 待办过期：主模型没回也没跳过`
  - `thought = 看完未处理`
  - `trigger_msg_ids` 用待办里的消息；
- 事件 `silence-pending-expired`；
- 之后沉默评分再按 T+10 分钟看后续反应。

这样「模型看完就结束」也会被看见，不再只统计 `wechat_skip_pending` 主动 skip 的那几次。

## 8. P0 收尾（14:50）

- `/health` 的 `db.stats` 现在直接带 `outcomes / feedback`（当前各 54 条），不用开脚本也能看到评分在长；
- `score-report.mjs` 是只读报表：平均分、0/1/1.5/2 分布、最近没人接/有人接的回复；
- `note/recall` 工具 0 调用**不是记忆缺口**：发送和挂待办前已有规则抽取（`#extractMemory`）
  和语义抽取（`#extractSemantics`），自动写 `data/memory/chats/*.json`；两个工具只是手动查询，保留但不再当 P0 缺口；
- 仍未做：`memories` 表镜像（DB 里还是 0 条，记忆在 JSON 文件）、分数反馈到行为、没有自动日报推送。

## 9. P0 之后

1. 记忆 DB 镜像（memories 表）——让 DB 成为可查询的记忆源；
2. 评分反馈到话题/额度（先只读报表，样本够了再改）；
3. 引擎 watchdog / 待办空转的剩余情况；
4. 复述复发监控。

## 10. 唤醒回执 + 每日日报（16:26）

- 插件 `schedule.create` 成功后调 `/pending/wake`，待办记 `wokeAt/wakes`；
- 待办过期时：
  - `wokeAt` 有值 → `model_skip`（模型确实被叫醒但没处理）；
  - 没有 `wokeAt` → `engine_gate`，原因「桥接没有唤醒（DSH/插件可能离线）」，不再污染 model_skip；
- 历史 `engine_gate` 沉默统一改 `unknown`（本次 254 条），报表不再有大量假 wrong_missed；
- 新增 DSH 每日 22:00 评分日报（schedule-a84affd1），自动跑 score-report 并发微信。
