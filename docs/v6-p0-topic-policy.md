# P0：话题模式被 policy 提前拦死（2026-12-14）

## 现象

话题模式（`briefing.mode=topic`）上线后，实时日志仍然是：

```
intent.decided reply=false
reason: 刚说完，先等他们接（静默 8 分钟）
```

也就是说：

```
话题有新进展
  → decide() policy
      quietAfterOwnMs=8 分钟 / minGapMs=2 分钟 / attention
  → reply=false
  → 根本走不到 #briefingGate 的话题模式
```

话题卡、旧话题重开、她开的话题补一句，全被挡在模型之前。

## 修法

1. `#topicEngaged(name, now)`：有活跃话题，并且
   - 话题 `lastAt > lastBriefingAt`，或
   - 她开的话题 `followUpAt` 到点且后面没人接；
   就算「话题在继续」。
2. 决策前把 `topicEngaged` 传进 policy：
   - `conversationActive: conversationPre.active || topicEngaged`；
   - 话题模式下 `maxPerHour` 传 **0（不设上限）**；
   - policy 的 `engaged` 跳过 `quietAfterOwnMs`、`minGapMs`、attention、debounce。
3. 引擎的「消息太旧 / 同一话题 / 群里冷清」三道门也加 `!topicEngaged`，不再把话题继续当成闲聊拦掉。
4. 即使 LLM 话题命名刚刷新、`lastAt` 还没更新：只要当前有活跃话题 + 这一拍有别人的新消息，也算 `topicEngaged`，避免命名窗口里又掉回旧闸。

## 实测

10:47 引擎重启后：

```
intent.decided reply=true
reason: 群里没 @，交给主模型判断（补发 11 条）
intent.pending 测试群乙
```

不再是「静默 8 分钟」。`node --test` **577/577**。

## 回退

- `autochat.briefing.mode = "interval"` 回到旧的固定间隔；`topicEngaged` 只在 topic 模式生效。
