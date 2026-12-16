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

## 进展（2026-12-10）

Phase 0 的数据层骨架已落地在 `feat/v6`（默认开关 `db.enabled=false`，不配时行为与 v5 完全一致）：

- `src/db/`：`openDb()` / `openDbReadOnly()` / `MimicdDb`，`PRAGMA user_version` 迁移 v1，WAL；
- 双写 `messages` / `replies` / `silences`；去重池、最近消息（`World.context`）、水位（`World.watermark`）改读 DB；
- 沉默日志覆盖 `engine_gate`（话题/冷场/占比/冷却/旧账/合并窗口）与 `model_skip`（`/pending/skip`、`/pending/plan`）；
- `/health` 增加 `db` 段；`tools/dev/db-check.mjs` 只读对账；每日 `VACUUM INTO` + 90 天原文清理。

变更清单、验证结果、灰度与回滚步骤见 `docs/v6-phase0-changes.md`。

Phase 0 尚未完成：0.4 的 outcome 自动回填、0.5 的 outcome mining、0.3 的额度改读 `replies`、FTS 接入回忆/风格检索（留到对应阶段）。

### Phase 1 进展（2026-12-10）

「低频简报」已落地（`feat/v6`）：

- 引擎：`autochat.briefing = { enabled(默认 true), minGapMs(默认 5 分钟), directedBypass(默认 true) }`；
  `ChatState.lastBriefingAt` 持久化；一次简报 = 一次唤醒，间隔内的消息进 `unsent` 欠账；
- 点名（@/叫名字）不等间隔；主动搭话也算一次简报；
- 交接上下文带 `briefing / lastOwn / newMessageCount`；插件提示词第一动作改成
  「不说话（默认，无需工具）/ 接一句」，简报模式不再劝她硬接；
- `briefing.enabled=false` 完整退回 v5 的「每批一个待办」。

变更清单与灰度/回滚见 `docs/v6-phase1-changes.md`。下一步：Phase 2（群体记忆）或 Phase 0.4/0.5 的沉默 outcome 回填。

### Phase 2 进展（2026-12-10）

「群体记忆」已落地（`feat/v6`，默认关）：

- `src/memory/group.ts`：当前话题/摘要、参与人、承诺、待答问题、梗、人物卡；模型整理 + JSON 校验 + 长度硬顶；
- 每 15 分钟或话题指纹变化时异步整理（同一会话单飞，不阻塞 tick），存 `data/memory/groups/`；
- 简报提示词新增「## 这个群的近况（引擎整理的记忆，参考用）」；
- 接口兼容 OpenAI，可用本机 Ollama qwen（`http://127.0.0.1:11434/v1`）或百炼；
- `groupMemory.enabled=false`（默认）时完全不参与，行为与 Phase 1 一致。

变更清单与灰度/回滚见 `docs/v6-phase2-changes.md`。下一步：Phase 3（身份契约 / fabricated 检查）或 Phase 0.4/0.5 的 outcome 回填。

### Phase 3 进展（2026-12-10）

「身份契约 + fabricated 检查」第一版已落地（`feat/v6`，插件层）：

- 提示词新增「身份契约（硬规则，优先于人设）」：普通个人状态/经历可以说；但不能声称自己真的能
  和群里人一起活动（联机/开黑/组队/上号/一起去），不能答应「算我一个 / 我也来 / 带我」；
- 发送前运行时检查（`plugin/lib/fabricated.js`）：和群友一起做过、联机/开黑、答应参加，
  命中且在待办证据里找不到出处就拦下，让模型改写；
- `wechat_reply_pending` / `wechat_plan` 都已接入；`MIMICD_FABRICATED_GUARD=off` 可临时停用。

变更与测试见 `docs/v6-phase3-changes.md`。

### 2026-12-12 调频

用户反馈「还是频繁接话」。两天日志：测试群甲 69 条、测试群乙 96 条，简报→6 分钟内回复 66%。
已把群聊简报改成 10 分钟一次、至少攒 3 条、每小时最多 4 次（被点名也算），
非点名闭麦 8 分钟；详见 `docs/v6-phase1-changes.md` 第 6 节。

### 2026-12-12 对话态（第二处修复）

发现 `plugin/lib/bridge.js` 一直没渲染引擎生成的 `item.context` 局面包，模型只看到最后 8 条消息；
已把「时间轴 / 谁在回谁 / 你上一句」渲染进提示词，原文从 8 条提到 12 条。
同时新增 `conversation: active | idle`：私聊 / 被 @ / 引用她 / 同一群友接话 / 回答她的问题 → active，
用 45 秒 + 1 条的对话节奏并跳过闭麦、冷场、话题门；群里闲聊仍按 10 分钟围观节奏。
详见 `docs/v6-phase1-changes.md` 第 7 节。

12-13 复盘：局面包已生效（模型能读懂具体话题），但 active 只占 2/204、回复仍是短反应。
已把对话态窗口放到 10 分钟、加「换人同话题」判定，并允许对话态 1–2 句 / 100 字、要求接住具体内容；
详见同文档 7.5。下一步：观察连续对话 2–3 个回合的表现。

### 2026-12-13 读图修复

识图后端（百炼 qwen4-max / 本机 qwen3-vl）和引擎 `/observe/image` 都正常，
问题在提示词没有图片引导，主模型从不调用 `wechat_read_image`。
已在有 `[图片]` 时明确要求先读图，并让插件自动把 `localId/pcHash/at` 传给引擎走 PC 快路径。
详见 `docs/v6-image-read.md`。

### 2026-12-14 数据库开启 + 饿死修复

DB 已开（`db.enabled=true`，WAL，启动时把 world.json 最近 40 条/会话补写进库，db-check 对账通过）。
另修了简报闸的饿死 bug：minNew 原来在间隔判断之前硬卡，零散 1–2 条消息永远凑不满 3 条、
几小时不叫醒；现在间隔到了哪怕 1 条也放行。08:46 已恢复一条贴合话题的回复。
详见 `docs/v6-phase1-changes.md` 7.6/7.7/7.8。

### 2026-12-14 多话题分析

不再只按最后几句接话：DB 新增 topics 多话题卡（migration v2），实时词面聚类 + 每 10 分钟 qwen4-max
归纳 2–4 条并行话题（标题/摘要/参与人/最近原文），提示词先给话题卡，要求模型选一个话题再回。
实测测试群乙得到「秋招校招与就业 / 上海财政自给率 / 雷达罩子伪装梗」三张卡。详见 `docs/v6-multitopic.md`。

### 2026-12-14 P0：话题模式被 policy 拦死

话题有进展时先被 `quietAfterOwnMs=8 分钟` / `minGapMs` / `maxPerHour=6` 拒掉，根本到不了话题 gate。
已加 `topicEngaged`：话题有进展时跳过闭麦/间隔/注意力/旧三道门，话题模式取消每小时上限；实测实时日志从「静默 8 分钟」变成 `reply=true` 并挂待办。
详见 `docs/v6-p0-topic-policy.md`。

### 2026-12-14 P1：图片自动预读

`bridge.autoReadImage` 默认开：唤醒前先读待办里最后一张图，描述直接进提示词；失败明确说「没读出，别猜」。
不再依赖模型想起来调 `wechat_read_image`。详见 `docs/v6-image-read.md`。

### 2026-12-14 P1：链接自动预读 + 话题质量

链接/文章也在唤醒前自动读，失败明确说「别猜正文」；话题命名空结果 2 分钟后重试、刷新缩短到 5 分钟、
高度重合的碎片话题自动合并。详见 `docs/v6-auto-link.md`、`docs/v6-topic-quality.md`。

### 2026-12-14 复述问题

最近几次发言像在复述：风格示例把同一人连发的下一条当成「接话」教给了模型，提示词也只要求「接住」没禁止复述。
已加反复述硬规则 + 反例/正例、过滤独白示例、链接只有标题的警告；详见 `docs/v6-echo-fix.md`。

### 2026-12-14 Phase 0.5：回复评分

`outcomes/feedback` 已接最小采集：发送后 10 分钟看有没有人接/引用/@，自动写 score；实测 45 条。
分数还没反馈到行为；沉默评分已接，并补了「待办过期自动记 model_skip」，解决模型不调 skip 时没有样本的问题。
`/health.db.stats` 已带 outcomes/feedback，score-report.mjs 可查分布；note/recall 0 调用不是记忆缺口（自动规则+语义抽取已在跑）。

### 2026-12-14 P1：memories DB 镜像

JSON 记忆自动镜像进 `memories` 表（当前 346 条），启动时回填历史；note/recall 转为手动查询。详见 `docs/v6-memory-db.md`。

### 2026-12-14 watchdog 与手动重启协调

watchdog 本来就有；补了 `data/maintenance.json` 维护窗口（60s），`ctl restart` 期间 watchdog 跳过，结束后直接兜底重启；
同时修正 `mimicd-watchdog` 任务 action/触发器（登录 + 每 5 分钟）。详见 `docs/watchdog-maintenance.md`。

### 2026-12-14 P0-P2 收尾

- bridge 唤醒回执 `/pending/wake`：过期时区分 model_skip / 桥接离线；
- watchdog 加 DSH 进程/心跳兜底；
- 历史 engine_gate 沉默 254 条统一改 unknown；
- 每日 22:00 评分日报（schedule-a84affd1）自动发微信；
- 群记忆覆盖扩到测试群乙；
- 隔 5 分钟以上接话自动用「引用」（`wechat.send_quote` + `act.quote_text`），旧账门不再直接拒。
引用目标选错已修：菜单 OCR 限定深色浮层，目标匹配改为精确/最长/最靠下。详见 `docs/quote-old-messages.md`。

### 2026-12-15 同话题冷却

话题模式出现「每句都接」：加 `topics.topicCooldownMs=180000`，同一话题 3 分钟内只叫一次；新话题、被 @、她开的话题补话不受限。详见 `docs/v6-multitopic.md` 第 8 节。详见 `docs/v6-reply-scoring.md`。
