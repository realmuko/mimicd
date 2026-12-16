# v6.1 话题质量：空结果重试、缩短刷新、合并碎片

## 1. 命名空结果重试

- 之前 qwen4-max 空结果后要等满 10 分钟才重试；
- 现在 `topics.labelRetryMs`（默认 2 分钟）：空结果/失败把 `topicsLabeledAt` 往回拨，
  到 2 分钟就重试，不用等满刷新周期；
- `topics.labelRefreshMs` 默认从 10 分钟改成 **5 分钟**，话题切换跟得更紧。

## 2. 合并碎片

词面聚类容易把同一件事拆成「显卡涨价」「显卡又涨」两条。`updateTopics` 结束前做一次合并：

- 两条 active 话题，10 分钟内都有消息；
- 关键词重合 ≥2；
- 合并 heat/participants/msgIds/recent/self 字段，保留更早那条的标题，另一条标 closed。

## 3. 保留旧话题

LLM 重新命名后，`closed` 旧话题仍保留在库里（最多 12 条），
重新被提及时才能回查；不会因为一次命名就把历史删掉。

## 4. 配置

```json
"autochat": {
  "topics": {
    "labelRefreshMs": 300000,
    "labelRetryMs": 120000
  }
}
```

测试：新增「高度重合的碎片话题会合并」，全量 **584/584**。
