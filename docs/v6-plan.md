# v6.0 开发计划（初版）

> 2026-12-10 定稿方向：不再在当前骨架上加限制，改为「持续在场 + 群体记忆 + 零人工反馈」。
> 本文是新会话的交接文档：按阶段做，每阶段可独立上线、可回滚。

## 目标

1. 说话自然：沉默是默认动作，不再「每批都接」；
2. 不编造：具体事实先查、具体经历必须出自记忆；
3. 可评估：每个决定（说/不说）都留痕，并用后续群聊结果自动打分。

## 非目标

- 不追求「每条消息都有人格化的回应」；
- 不做人工标注/审阅流程（主人不会点面板）；
- 不引入独立数据库服务（用嵌入式 SQLite）。

## Phase 0：数据层（先做，独立上线，不改发言行为）

### 0.1 嵌入 SQLite

- 引擎内新增 `src/db/`：`openDb()`, `migrate()`, 单文件 `data/mimicd.db`，WAL 模式；
- 单一写者：只有引擎进程写；工具/脚本只读；
- 双写期：JSON 仍是行为真源，DB 只镜像；稳定后再切读路径。

### 0.2 表结构（初版）

```sql
chats(id TEXT PRIMARY KEY, name TEXT, kind TEXT, updated_at INTEGER);
messages(
  id TEXT PRIMARY KEY,
  chat_id TEXT, server_id TEXT, local_id INTEGER,
  sender_wxid TEXT, from_me INTEGER, text TEXT,
  at INTEGER, source TEXT, hash TEXT, first_seen_at INTEGER,
  UNIQUE(chat_id, server_id)
);
people(wxid TEXT PRIMARY KEY, display_name TEXT, aliases TEXT, note TEXT);
topics(id TEXT PRIMARY KEY, chat_id TEXT, start_at INTEGER, end_at INTEGER, summary TEXT, keywords TEXT, status TEXT);
memories(id TEXT PRIMARY KEY, chat_id TEXT, kind TEXT, subject TEXT, key TEXT, value TEXT, quote TEXT, source_msg_id TEXT, confidence REAL, updated_at INTEGER);
decisions(id TEXT PRIMARY KEY, chat_id TEXT, batch_msgs TEXT, stage TEXT, score REAL, action TEXT, reason TEXT, created_at INTEGER);
replies(id TEXT PRIMARY KEY, chat_id TEXT, msg_id TEXT, text TEXT, sticker TEXT, sent_at INTEGER, result TEXT);
silences(
  id TEXT PRIMARY KEY, chat_id TEXT, stage TEXT,            -- engine_gate | model_skip
  rule_reason TEXT, thought TEXT,                          -- thought 仅 model_skip，<=30 字
  trigger_msg_ids TEXT, window_start INTEGER, window_end INTEGER,
  outcome TEXT, outcome_at INTEGER, created_at INTEGER
);
outcomes(reply_id TEXT PRIMARY KEY, features TEXT, score REAL, computed_at INTEGER, detail TEXT);
feedback(id TEXT PRIMARY KEY, reply_id TEXT, signal INTEGER, label TEXT, note TEXT, source TEXT, weight REAL, created_at INTEGER);
search_cache(query TEXT PRIMARY KEY, results_json TEXT, engine TEXT, at INTEGER);
messages_fts  -- FTS5(message text)，给回忆/风格检索
```

- 原文保留 90 天（定时清理），摘要/事实/人物卡长期保留；
- 每日 `VACUUM INTO data/backup/mimicd-YYYYMMDD.db`。

### 0.3 用 DB 修掉老 bug

- 去重：`INSERT OR IGNORE` 靠唯一约束，重启不丢；
- 水位：`messages.at` 最大值为准，替代手写 `watermarkAt`；
- 最近消息/@ 判定：直接查 `messages` 最近 N 条，不依赖待办批次；
- 额度：`replies` 查最近 1 小时。

### 0.4 沉默日志

- 引擎层拒绝（同一话题、冷场、发言占比、冷却）→ 写 `silences(stage=engine_gate, rule_reason=...)`；
- 模型 skip（`wechat_skip_pending` 带 reason）→ 写 `silences(stage=model_skip, thought=reason)`；
- T+5/10 分钟由引擎补 `outcome`：
  - 之后群里有新消息且没人提她 → `right`；
  - 有人叫她/话题断在她这里 → `wrong_missed`；
  - 群整体冷清（低于该群基线）→ `unknown`。

### 0.5 零人工反馈（outcome mining）

回复后 T+2/T+10 分钟采集：

- 有人接她的话/引用她 → +0.5/+0.8；主人账号接话 → +1.0；
- 有人回「尬/编/啥玩意/没这事/别」→ -1.0；
- 她说后 10 分钟零消息且该群基线活跃 → -0.3。

自审（生成即判，无需人）：

- `fabricated`：第一人称经历动词（开车/带娃/去了/吃过/见过…）不在 `memories`；
- `forced`：无点名、上一轮已结束、群未等她；
- `boring`：与最近 5 条回复结构/开头高度相似。

**不做概率性故意不接**（用户明确否决）。

### Phase 0 验收

- DB 与 JSON 双写 24h 无差异（抽 100 条对账）；
- 重启引擎后消息不重复、不漏（用审计脚本模拟）；
- `silences` 每日有记录，含 engine_gate 与 model_skip 两类；
- 现有 511 个测试全绿。

## Phase 1：持续在场（低频简报）

- 引擎按「有新消息 + 距上次简报 ≥2–5 分钟」生成一份简报（最近消息、话题、她上一条、可选工具提示）；
- 一次简报 = 一次唤醒；不再每条消息一个待办；
- prompt 第一动作是选择：`不说话`（无需工具）/ `接一句`；
- 旧 `/pending` 协议保留但默认不用，可配置回退。

## Phase 2：群体记忆

- 每 15 分钟或话题切换时，用**本机 qwen** 生成：当前话题、参与人、承诺/待答问题、群内梗；
- 生成人物卡（谁是谁、常聊什么）与梗库；
- 简报里给的是这份记忆 + 最近 10 条原文。

## Phase 3：身份契约

- 人设只允许：喜好、口气、观点、玩笑；
- 具体经历必须引用 `memories`，否则不说；
- 生成后跑 `fabricated` 检查，命中则重写一次或放弃。

## Phase 4：评测

- 从 DB 导出 50 条真实场景（含正负样本）作为评测集；
- 指标：接话率、硬接率、编造率、身份违规率、平均长度；
- v5 与 v6 离线对比后再上线。

## 开发与部署约定

- 仓库：台机 `D:\mimicd`（开发克隆），分支 `feat/v6`；
- 笔记本运行：`D:\mimicd`，SSH `<ssh-user>@<laptop-ip>`（密码在工具里，不入库）；
- 同步：`_tools/sshrun.py put`；
- 测试：`node --test`（当前 511 例）；类型：`npx tsc --noEmit`；
- 引擎重启：`node tools/dev/ctl.mjs restart`；
- DSH 重启：`schtasks /run /tn DSHLaunch`（session 1）；
- 上线前必须：测试全绿 + 单群灰度（先测试群甲）。

## 新会话开工提示

> 读 `docs/v6-plan.md`，在 `feat/v6` 分支上做 Phase 0：建 `src/db/`、加迁移、双写 messages/replies/silences、用 DB 重写去重与最近消息查询；每步跑 `node --test`，完成后给我一个变更清单和灰度方案。
