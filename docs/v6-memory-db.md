# v6 Phase 0.2：memories DB 镜像（15:00）

## 做了什么

自动记忆之前只写 `data/memory/chats/*.json`，DB 的 `memories` 表一直是 0 条。现在补上镜像：

- `MimicdDb.upsertMemory()`：按「chat + kind + subject + key」做幂等 upsert，同一事实换值只更新一行；
- `MimicdDb.listMemories()` / `countMemories()`；
- `World.recordMemory()` / `listMemories()`；
- `AutoChat.#mirrorMemories()`：
  - 规则抽取（`#extractMemory`）后镜像 facts / threads；
  - 语义抽取（`#extractSemantics`）后镜像 facts / topics；
  - `wechat_note` 写入后也镜像；
- 启动时 `MemoryStore.listChats()` 扫已有 JSON 文件，把历史记忆补写进 DB（幂等）。

## 结果

```
/health db.stats: memories=346
```

示例行：

| chat | kind | subject | key | value |
|---|---|---|---|---|
| 测试群乙 | trait | 测试群友乙 | 身份 | 量化从业者（自称“量化佬”） |
| 测试群乙 | thread | 数据安全与办公工具 | open | 表面在聊中金禁用 Google Drive… |

## 说明

- JSON 仍是行为真源；DB 是镜像，读路径暂不依赖它；
- `note/recall` 工具仍然是手动查询，0 调用不等于没记忆（自动抽取在跑）；
- 下一步可用 DB 做「旧事重提」检索、人物卡聚合，不必再扫 JSON。

测试：新增 memories upsert 幂等 / 会话查询 / listChats 回填用例，全量 **599/599**。
