# v4.1 交互层增强：从「接最后一句」到「知道自己在一段对话里的哪一步」

> 2026-11-30。版本：并进 **v4.1**（不另开 v5）。v4 解决了「读得到」（PC 本地库代替截图 OCR），这份解决「读到了怎么用」。
> 状态：**P0–P3 已落地并部署到笔记本**（引擎 + 插件都重启过），V3 内容不变、只是位置跟着挪。记忆是规则抽取（不调模型），主动只给「机会」、不自动发。`package.json` 已到 4.1.0。
> 结论先放：**现在接不上话，不是消息给得少，是这一拍没有「局面」**——没有时间、没有谁在回谁、
> 没有人物、没有上次说到哪、也没有「我上一句有没有人接」。四样东西补上，12 条消息就够用。

---

## 1. 先看现在的拍子缺什么

`#tickPc` 一拍做的事：读会话尾 30 条 → 世界去重 → 策略 → 挂待办（取这一批最后 **12 条**）→
叫醒 DSH 会话 → 主模型写一句 → 手机发。问题不在链路，在**每一拍都是无状态的**：

| 缺的东西 | 代码位置 | 后果 |
|---|---|---|
| 12 条之外的历史 | `plugin/lib/format.js` 的 `summarizePending` 取 `slice(-8)`；prompt 取 `slice(-12)` | 接不到「刚才说的那个」；群聊 12 条常常只有 2 轮对话 |
| 消息时间 | `PcMessage.at` 读出来了，但没进 prompt | 不知道隔了 3 小时还是 3 天；深夜和早上一个腔调 |
| 谁在回谁 | `parseMessageContent` 已经把 `[引用 张三：…]` 解出来了，prompt 只当普通文本 | 群里接错人、接错话头 |
| 我上一句 | 只有落在这 12 条里才看得见 | 我上一句掉地上没被接，下一拍完全不知道 |
| 人物 | `contact` 表有备注名，`people.ts` 只认头像不存画像 | 对谁都一个语气；不记得这个人是谁、忌讳什么 |
| 话题线 | 无 | 昨天说「明天告诉你」，今天不会主动补；话题永远从零开始 |
| 节奏 | `mergeWindowMs` 固定 6s / 18s 上限 | 对方连发三条时抢话或答一半 |

而材料其实都在了：`readChat` 返回的每条消息都有 `at`（毫秒）、`from`、`sender`、`type`，
引用回复的原文在 `text` 里，`Name2Id` + `contact` 能拿到真名/备注名，历史可以按 `local_id` 任意往前翻
（一条 SQL，limit 上限 2000）。**不是数据不够，是没人把数据组装成「局面」。**

---

## 2. 成熟项目到底怎么做的（只列能核实的）

字段与默认值都取自官方文档原文；两份调研原稿在 [`docs/research/2026-11-30-chat-interaction/`](research/2026-11-30-chat-interaction/)。

### 2.1 最值得抄的是 MaiBot（QQ，数字生命向）

- **消息防抖** `message_debounce_mode="natural"`：同一人续发等 2.5s、换人 1s、被 @/提及最多等 2s，
  整批上限 10s；"上一条有效消息距今 >30s 算安静，否则算活跃"（安静 2.5s / 活跃 6s）。
- **参与决策带衰减**：`talk_value=1.0` 是每批进入 Planner 的基础概率，**查看一次内部频率减 1/16**，
  归零前概率恒为 1，之后 16 次判定里恢复到基础值——效果是"连着说十几轮自己歇一会儿"。
- **人格三段分离**：`personality`（是谁）/ `behavior_style`（什么时候不说话）/ `reply_style`（说话习惯），
  `behavior_style` 的默认文案就是"不会没话题硬找话题……冷场时安静旁观，不刷屏"。
- **回复形态**：`max_split_num=3`、`max_sentence_num=8`；`typing_speed` 0–2；错别字 `error_rate=0.01`；
  `steal_emoji` 最多 64 张；上下文 `max_context_size=50`（群）/ 75（私）。
- 文档：<https://docs.maibot.chat/manual/configuration/bot-config>、<https://docs.maibot.chat/manual/chat-scenes>

### 2.2 AstrBot：字段最透明，可直接对照

- 上下文真正的闸门是 token：**窗口约 82%** 触发压缩，保留最近 **0.15**（按完整轮）；`max_context_length=-1` 不按轮截断。
- `segmented_reply.interval="1.5,3.5"` 秒随机、`words_count_threshold=150`（**超过 150 字反而不拆**）。
- `active_reply.possibility_reply=0.1` —— 纯概率、无衰减，**这是反面教材**（随机插一句）。
- `empty_mention_waiting=true`：只发一个 @ 时等 60s 合并下一条——承认"人会先 @ 再补一句"。
- 文档：<https://docs.astrbot.app/dev/astrbot-config.html>、<https://docs.astrbot.app/use/context-compress.html>

### 2.3 chatgpt-on-wechat 已重写为 CowAgent：三层文件记忆

`MEMORY.md`（核心）/ `memory/YYYY-MM-DD.md`（每日）/ `memory/dreams/`（梦境日记）+ `AGENT.md`/`USER.md`/`RULE.md`；
上下文有 `turns=30` 与 `tokens=200000` 双闸，超限时砍最旧一半、LLM 摘要**异步注入保留上下文的第一条 user 消息**；
检索 FTS5+BM25 与向量混合（0.7 向量 + 0.3 关键词），日记忆 30 天半衰期。
文档：<https://docs.cowagent.ai/memory/index>

### 2.4 LangBot：把「要不要处理」和「怎么回复」拆开

Bot 侧只做触发（@ / 前缀 / 正则 / 随机 / 黑白名单 / 消息聚合 / 强制延迟），Chat 侧才做回复；
群聊上下文可选「每个成员独立 / 整群共享」，会话 id 拼法明确。**这层拆分比它的上下文参数更值得学。**
文档：<https://langbot.app/docs/zh/insight/features>

### 2.5 SillyTavern：不是"记得多"，是"塞得巧"

- 世界书条目有 **Key / 正则 Key / Optional Filter(AND ANY…)**、**Strategy(常量/关键词/向量)**、
  **Probability**、**Inclusion Group**、**Timed Effects（Sticky/Cooldown/Delay）**、**Insertion Order / Position / @Depth**。
- **Budget** 是硬顶：预算耗尽后，关键词命中也插不进去；顺序是 常量 → Order 大 → 直接命中优先于递归。
- **位置比数量重要**：`@Depth 0` 是记录末尾，`Depth 4` 是插在最近 3 条之前，**越靠底部影响越大**；
  Author's Note 有 `Insertion Frequency`（0/1/4）。
- **中文必须关 `Match whole words`**，否则关键词几乎匹配不上。
- Chat Vectorization 可抄参数：每条消息向量化、长消息 400 字符切块、最近 2 条做 query、阈值 25%、插 3 条、
  **最近 5 条不参与洗牌**；代价是与 prompt cache 互斥。
- 文档：<https://docs.sillytavern.app/usage/core-concepts/worldinfo/>、<https://docs.sillytavern.app/extensions/summarize/>

### 2.6 记忆工程：抄机制，不抄分数

- **Zep/Graphiti**：事实存边上、带关系类型；四个时间戳 `created_at / valid_at / invalid_at / expired_at`；
  **新事实让旧事实失效，不删除**；注入成带日期区间的 Context Block。文档：<https://help.getzep.com/facts>
- **mem0**：新版 **ADD-only**（新旧并存，不覆盖），承认 knowledge update 只有 93.6；检索是语义 + BM25 + 实体 + 时间意图。
- **Letta/MemGPT**：memory blocks（label/description/value/limit）每拍前置、不做检索；写入放主链路之外
  （sleep-time compute / "dreaming"），记忆可 diff 回滚。<https://docs.letta.com/v1-sdk/memory/memory-blocks>
- **LongMemEval**（ICLR'25）：有效的三件事是 **session 分解（按事实而非按会话）**、**fact-augmented 索引键**、
  **时间感知查询**；"拒答/不记得"单列一类——**编造记忆和忘记一样伤**。<https://arxiv.org/abs/2410.10813>
- **产品侧**（二手）：Character.AI 的 Story Memory/Facts/Pin 与对话**共享同一预算**，不够时先裁旧对话保手写；
  Replika 新记忆**逐条批准**、分 `Temporary` 桶、有 Diary 和关系等级。

---

## 3. 借鉴后的五层设计

一句话：**引擎负责"局面"，模型负责"那句话"**。引擎产出可回放、可解释的结构化上下文；
主模型只做语言，不再靠猜。

```
            ┌─ L1 情景包（这一拍的局面：时间轴/断点/引用/我上一句/谁在等）─┐
PC 库 ─────►│─ L2 会话状态（说过几轮/那次问句还在等/衰减计数）            │─► 唤醒 prompt
            │─ L3 人物档案（fact: 关系/称呼/偏好/雷区，带 evidence）      │
            └─ L4 话题线（open loop：上次说到 X，你还没问她结果）        ┘
                    │
                    ▼
              L5 节奏与形态（防抖 / 分段 / 延迟 / 复读闸 / 人格三段）
                    │
                    ▼
              发出去 → L6 写回（异步抽取 / 夜间巩固 / 可 diff）
```

### 3.0 这些改动落在流水线的哪一层

L1–L6 是**功能块**，不是新的流水线层。把功能块摊回引擎原有的层（感知 → 世界模型 → 策略 → 意图 → 节奏 → 编排 → 拟真 → 执行）：

| 流水线层 | 代码 | 4.1 动什么 |
|---|---|---|
| 感知 | `src/pc/*`（V4）、`src/perception/*`（V3） | **不动**。PC 只读库只是输入源，OCR 兜底原样 |
| 世界模型 | `src/world/state.ts` | **只加判断字段**：`talkBudget` / `awaiting` / `lastSpokeAt`；不存聊天史 |
| 策略 / 注意力 | `src/policy/*` + 新 `attention.ts` | P1 三档 + 1/16 衰减；P1.5 防抖（合并窗口） |
| 上下文装配 | 新 `src/context/pack.ts`、`pending` 可选字段、插件渲染 | P0 情景包 —— 本质是**世界模型的表现层**，不是新状态 |
| 意图（写那句） | DSH 会话 + `plugin/lib/bridge.js` | P0.5 人格三段、记忆/话题注入顺序 |
| 节奏 | `policy` 的计时 + 发送间隔 | 分条间隔、打字延迟 |
| 编排 | `daemon/autochat`、`pending`、`sendReply` | 接包、分条、复读闸、写回触发 |
| 拟真 | `src/act/humanizer.ts` | **不动** |
| 执行 | `actuator` / `device` / `skills` | **不动** |
| 记忆（横切） | 新 `src/memory/*` | P2 事实 + 话题线；P3 夜间巩固 |

一句话：**「世界模型往后」的改动只落在策略 → 上下文装配 → 意图输入 → 节奏/编排这四段，再加一个记忆横切层；感知、拟真、执行一行不动。**

### L1 情景包（已实现原型）

`src/context/pack.ts`，纯函数：给定一串消息 + `now`，切出「这一次对话」（超过 45 分钟空档或条数上限就断），
补上：时间轴、空档（"（隔了 2 天 3 小时）"）、引用关系（`〔回 张三「…」〕`，卡片引用降级成"一张卡片"）、
"我最后说的是…（之后没人接）"、"他最后连发 N 条，里面有问题"、群发言人统计、断点是"空档"还是"条数上限"。

它解决的是"模型不知道自己在哪"——这是最便宜、收益最直接的一层。

**2026-12-01 加的连续性**：窗口从 30 条提到 **60 条**（PC 读 80），并显式写出
「你最后说的是…」+「再往前你说过…（3 条）」；prompt 顶部加一句"回之前先对齐：这段在聊什么、你刚才说过什么、最新这句在接谁"。
起因：只给 12 条 + 提示词写死"接最新那句"，实际表现就是"别人说一句接一句、前面说什么全不记得"。
**注意**：切段会把更早的"我：…"切掉，所以调用方必须同时把世界模型里的 `ownReplies` 传进来兜底。
窗口大小建议：私聊 40 条 / 群聊 30 条（MaiBot 是 50，但它有防抖和衰减压着；我们没有，先别贪多）。

### L2 会话状态与参与决策（把"每拍都问主模型"换成"引擎先筛"）

每个会话维护一个很小的状态（`data/memory/chats/<hash>.json`）：

```ts
{ lastSpokeAt, lastOtherAt, engagedUntil, talkBudget: 1.0,
  awaiting: { kind: "my_question" | "their_question" | "none", since, text },
  unansweredBurst, recentReplies: string[] }
```

决策从二元（回/不回）变成三档：

- **must**：@我 / 引用我的话 / 名字被提 / 我上一句是问句且他回了 / 私聊——不筛，直接叫醒。
- **may**：没 @ 但话题命中我的话题线、或群里聊得正热且我有可接的梗——叫醒时带 `needsJudgment`（现有行为）。
- **skip**：纯闲聊且与我无关 / 刚说过话 / 这个群里我这两小时已经说了 6 句——**不叫醒**，省一次模型调用，
  并记 `intent.skipped(reason)`，这样"她为什么不理"仍然可解释。

衰减直接抄 MaiBot：`talkBudget` 每"查看一次"减 1/16，归零前必看，归零后 16 次判定内恢复到 1.0。
**不要抄 AstrBot 的 `possibility_reply=0.1` 纯概率**——没有衰减和上下文，就是随机插一句。

### L3 人物档案（事实层，不是聊天记录）

存 `data/memory/people/<wxid>.json`：

```ts
Fact = { subject, key, value, kind: "trait"|"state"|"event"|"relation",
         validFrom, invalidAt?, confidence, evidence: { chat, at, quote } }
```

- 写入门槛：`confidence ≥ 0.6` **且** `evidence.quote` 必须能在原文里找到（防止"我觉得她好像不开心"入库）。
- 冲突不删：换工作/分手/搬家这类，写新事实并把旧事实 `invalidAt = now`（Zep 式），保留可追溯。
- 注入：按"关系/禁忌 > 状态 > 其他"排，**硬顶 5 条 / 300 token**。宁少勿多——档案吃满上下文，人设会变淡。
- 群聊只注入"这一段在说话的人"，一人一行，不要全员卡。

### L4 话题线（open loop，最像"记得住事"的一层）

```ts
Thread = { id, topic, startedAt, lastAt, status: "open"|"parked"|"closed",
           pendingQuestion?: { by, text, at }, promises?: string[], stance?: string }
```

注入就一句人话，比十条事实管用：

> 上次说到「换显卡」，你问了他预算多少，他还没回（昨天 22:14）。

写入时机：每次发送成功后异步更新（不阻塞主链路）；抽取用便宜档模型（本地 qwen 或 deepseek-chat），
输出严格 JSON，单飞锁保护同一会话。**hot buffer**：本轮新抽取先写内存，别等落盘，否则"刚说完就忘"。

### L5 节奏与形态（观感的一半在这里）

- **防抖升级**：现在只有固定 6s / 18s 上限。改成 MaiBot 档位：同人续发 2.5s、换人 1s、@ 或提及最多 2s、
  整批上限 10s；"上一条距今 >30s 算安静，否则活跃"（安静 2.5 / 活跃 6）。这一条能直接消掉"抢话/答一半"。
- **分段**：主模型用换行拆句已经有了；引擎再兜一层：单条 >150 字不拆（AstrBot 的反直觉设计），
  最多 3 条，条间 1.5–3.5s 随机——真机点击天然带延迟，把间隔做出来就够像。
- **复读闸**：和 `ownReplies` 最近 3 条做相似度（字面 + 编辑距离），太像就重生成或干脆不发。
- **人格三段**：把现在一段 system prompt 拆成 身份（1–2 句）/ 行为准则（什么时候不说）/ 说话习惯（长短、标点、口癖）。
- **注入位置**：记忆与话题线放在"最近对话"**之前紧挨着**（SillyTavern 的 @Depth 语义），不要放最顶上。
- **反应优先于点评**（2026-12-01 加）：提示词新增「反应，不是点评」一节：笑死/啊？/真的假的/自嘲/追问，
  不评价、不总结、不下结论；不确定就别说（禁可能/应该/好像/感觉/大概/听说）；多说自己的事。
- **人设**：`data/style/人设.md`，只认 `- ` 开头的行，注入「你的人设（确定的，别猜）」；
  当前内容是小鱼（主人、爱吃鱼、打游戏、上班、口头禅、私事边界）。
- **表达学习**：`src/context/slang.ts` 从最近消息里数出群里反复出现的词/梗（≥2 条、短句要求 ≥2 个发送者），
  注入「这个群最近常这么说」；空的时候不注入。
- **别把它训成应答机**（2026-12-01 修）：原提示词写死「接话要接最新那句 + 有接话口就接」，实际效果就是"别人说什么就接什么"。
  现在改成：大部分消息不用回、可以接更早那句、可以接着自己上一条说、可以自己起话题、别当问答机；并加了 `autochat.proactive` 主动开口（严格限频）。
  人设放最前（不变），**记忆 → 话题 → 最近对话 → 规则/工具说明**，越靠后影响越大。

### L6 写回与巩固

- 每次发送后：更新 `lastMine/recentReplies/awaiting`，异步抽 1–3 条事实/话题。
- 每晚（或上下文压缩时）：按会话写一条 `diary`，合并重复事实、给过期事实打 `invalidAt`、关掉死话题。
  仿 Letta dreaming；**每次改动存版本 + diff**，人设/记忆漂移可回滚。
- 面板：`data/memory/<chat>.md` 人可读可改；再加一个 `wechat_memory` 工具（查看/固定/删除），
  对应 Replika 的"审批式写入"与 Character.AI 的 Pin——**用户手写的永远优先于自动抽取**。

### 另外：把"检索"做成工具，而不是全塞进 prompt

模型偶尔会问"他说的那个是啥来着"。给一个 `wechat_recall(chat, query|around, limit)`：
引擎在 PC 库 + 事实表上做 FTS，返回 ≤8 条带时间的原文。这是 MemGPT 的"按需换页"，
比每拍多塞 50 条便宜得多。

---

## 4. 排期（按性价比，不按字母）

| 阶段 | 内容 | 改动点 | 成本 | 验收 |
|---|---|---|---|---|
| **P0** ✅ | 情景包接进链路 | `src/context/pack.ts` + `autochat #tickPc` 组包、`pending` 带 `context`、`bridge` 渲染 | 已落地 | 498 个离线用例全过（新增 4 个 PC 情景包/prompt 用例）；真实群验证待笔记本真机 |
| **P0.5** ✅ | 人格三段 + 注入顺序 | `bridge.js` 的 `STYLE_HEAD` / `formatPendingPrompt` | 已落地 | 人格拆成 你是谁 / 什么时候说话 / 别把天聊死 / 怎么说话；局面与 12 条都挪到人格之后、工具说明之前（越靠后影响越大） |
| **P1** ✅ | 三档参与决策 + 1/16 衰减 | `src/policy/attention.ts`（新）、`policy.ts`、`world/state.ts`、`autochat.ts` | 已落地 | must（@/引用/名字/私聊）/ may（交模型）/ skip（预算用完）；开关 `policy.attention`，默认 off，笔记本已开 |
| **P1.5** ✅ | 防抖四档 | `src/policy/debounce.ts`（新）+ `policy.ts` | 已落地 | 同人续发 / 换人 / 安静开批 / 整批上限；`policy.debounce.mode = off/fast/natural/steady`，默认 off，笔记本用 natural |
| **P2** ✅ | 事实层 + 话题线 | `src/memory/{store,extract}.ts`（新）+ `wechat_note` + autochat 钩子 | 已落地 | 事实**必须带一字不差原话**（引擎核对，对不上丢）；话题摘要由主模型写「比喻背后的意思」；冲突只标 `invalidAt`；交接模式挂待办前也抽 |
| **P2.5** ✅ | `wechat_recall` / `wechat_memory` / `wechat_note` / `wechat_opportunities` | `plugin/index.js` + 引擎 `/recall`、`/memory`、`/memory/note`、`/opportunities` | 已落地 | 旧事能查；记忆可看；**话题摘要可写**；答应过/没答的旧话题能列出来 |
| **P3** ✅ | 夜间巩固 + 记忆面板 + 主动搭话 | `src/memory/dream.ts`、`/memory`、`/opportunities`、`autochat.proactive` | 已落地 | 每天第一次 tick 后去重/关死话题/写日记；群里静 45 分钟且有旧话题时挂 proactive 待办，模型用 `wechat_say` 决定说不说（2h/次、3 次/天、9–23 点） |

每阶段都先离线（事件流回放 + 真实库只读）跑，再开真机；引擎侧永远保留"关掉就回到 v4"的开关。

### 4.1 分支怎么落：V3 / V4 的影响面

先分清：V3（`fix/page-detection-watchdog`，OCR 兜底链）和 V4（`feat/pc-read`，PC 主链，本机改动还没提交）
是**同一仓库的两条分支**，不是两个产品。V4 分支里仍保留 OCR 路径（`pc.mode=auto` 时失败退回），V3 分支没有 PC 代码。
两支从 `world` 往后是**同一份代码**——所以「共用」是按文件算的：改了 `policy / pending / plugin`，两支合入后都会受影响。

![分支与改动面](diagrams/v4.1-branches.png)

| 改动 | 主要文件 | V3 | V4 | 落法 |
|---|---|---|---|---|
| ① 情景包（时间轴/断点/引用/我上一句） | `src/context/pack.ts`、`autochat #tickPc` | 不生效 | 生效 | 只放 feat/pc-read |
| ② 待办携带可选 `context` | `pending.ts`、`server.ts`、`format.js`、`bridge.js` | 读不到就用旧渲染 | 生效 | core；字段可选，V3 逐字不变 |
| ③ 三档决策 + 1/16 衰减 | `policy/attention.ts`、`world/state.ts` | 生效（默认 off） | 生效（默认 on） | core + 开关 |
| ④ 防抖四档 | `policy.ts` | 生效 | 生效 | core；两支默认值一致 |
| ⑤ 人格三段 + 注入顺序 | `bridge.js`（只改文本） | 只人格三段 | 再加记忆/话题段 | core；先加 prompt 快照 |
| ⑥ 分段/延迟/复读闸 | 发送链 + bridge polish | 生效 | 生效 | core |
| ⑦ 事实层 + 话题线 | `src/memory/*`（新） | 只写不读（可选） | 读写 | core + flag |
| ⑧ `wechat_recall` | `plugin/index.js` + `/recall` | 不生效 | 生效 | 先只挂 V4 |
| ⑨ OCR/页面图/贴纸 | `src/perception/*`、`src/stickers/*` | 不动 | 不动 | 本轮不改 |
| ⑩ ilink 渠道（`dsh-wechat` 包） | `~/.dsh/profiles/desktop/node_modules/dsh-wechat` | 范围外 | 范围外 | 不读、不改、不重启 |

![改动影响矩阵与落地方式](diagrams/v4.1-plan.png)

**落地顺序**：开工前先提交 `feat/pc-read` 工作区（否则切分支会把 V4 改动带走）→ 从 V3 切 `core/context-v4.1`，
只放共用改动 + 开关（默认 off）→ 先合回 V3，用回归快照证明行为逐字不变 → 再合进 V4 并打开。
**唯一会动的插件是 `dsh-mimicd-wechat`（mimicd 适配层），只加字段消费；ilink（`dsh-wechat`）完全不碰。**

---

## 5. 原型（已接进 PC 分支）

链路：`#tickPc` 读库 → `buildContextPack` + `renderContextPack` 渲染成文本 → `BrainContext.context` →
`PendingItem.context` → 插件 `formatPendingPrompt` 直接用这段文本，替换旧的「最近 12 条」。
V3（OCR）没有 `context` 字段，插件照旧拼 12 条，行为逐字不变；`context.pack=false` 可整体关掉。

```bash
node tools/dev/render-pack.mjs            # 自动挑消息最多的会话
node tools/dev/render-pack.mjs --chat 某个群
node --test test/context-pack.test.mjs    # 10 个用例
node --test test/autochat-pc.test.mjs     # 12 个，含 2 个情景包用例
```

真实数据上的对比（同一个群，同一时刻）：

- 旧：12 行没有时间、没有"我上一句"、引用是一串 XML、最新那条和 3 小时前那条并排。
- 新：`现在是 11-30 10:56（周一，上午）` / `前面还有更早的消息，这里从 08:22 开始` /
  `〔回 张三「晚上吃啥」〕…` / `你最后说的是「…」，之后没人接` / `他最后连发了 2 条，你还没回，里面有问题`。

模块本身是纯函数，`pack` 只依赖 `at/from/sender/text`，OCR 路径没有时间时自动退化成"按条数"，
所以接进链路不会破坏 v3 的兜底。

---

## 6. 明确不做 / 风险

- **不追更大的窗口**：MaiBot 默认 50 条也被防抖和衰减压着用；盲目加到 200 条只会让人设被稀释。
- **不做每拍 LLM 抽取**：8 秒一拍跑抽取必炸（成本 + 延迟 + 覆盖写）。抽取只在"发送后/攒够 20–40 条/夜间"。
- **不做重图数据库**：单人闲聊用 `facts` 表加 `entity` 列够了；向量只当辅助入口（中文短句指代多，BM25+实体更稳）。
- **不把推断写成事实**：只接受原文摘引；"她好像不开心"不入库。
- **注入只增不减是头号翻车点**：所有层都要硬顶（记忆 300 token / 话题 150 / 摘要 250）。
- **隐私**：记忆文件默认只在 `data/memory/` 本地，不入库（沿用 `.gitignore` 的做法）。
- **范围外**：ilink（`dsh-wechat`）是当前对话通道，本次不读、不改、不重启；只动 mimicd 自己的引擎和 `dsh-mimicd-wechat` 适配层。

---

## 7. 附：另一条可能把复杂度归零的路

AstrBot v4.22.0 起了「个人微信」适配器，文档写的是**基于腾讯微信官方 `openclaw-weixin` 接口**
（扫码登录 + 长轮询），要求 iOS ≥ 8.0.70 / Android ≥ 8.0.69 且微信里有 ClawBot 插件。
如果这条官方通道在你这台机器上可用，那"读库 + 真机点击"整套复杂度可能直接不需要——
但这是**待验证**的线索，不是结论：独立起一个小项目验证登录、收发、封控风险，不要动现在在跑的链路。
文档：<https://docs.astrbot.app/platform/weixin_oc.html>

---

## 8. 参考

- MaiBot：<https://docs.maibot.chat/manual/configuration/bot-config>、<https://docs.maibot.chat/manual/chat-scenes>
- AstrBot：<https://docs.astrbot.app/dev/astrbot-config.html>、<https://docs.astrbot.app/use/context-compress.html>、<https://docs.astrbot.app/platform/weixin_oc.html>
- CowAgent（原 chatgpt-on-wechat）：<https://docs.cowagent.ai/memory/index>
- LangBot：<https://langbot.app/docs/zh/insight/features>
- SillyTavern：<https://docs.sillytavern.app/usage/core-concepts/worldinfo/>、<https://docs.sillytavern.app/extensions/summarize/>、<https://docs.sillytavern.app/usage/core-concepts/groupchats/>
- Letta：<https://docs.letta.com/v1-sdk/memory/memory-blocks>；MemGPT <https://arxiv.org/abs/2310.08560>；Sleep-time <https://arxiv.org/abs/2504.13171>
- Zep：<https://help.getzep.com/facts>、<https://arxiv.org/abs/2501.13956>
- mem0：<https://docs.mem0.ai/core-concepts/how-it-works>、<https://arxiv.org/abs/2504.19413>
- LongMemEval：<https://arxiv.org/abs/2410.10813>；LoCoMo：<https://arxiv.org/abs/2402.17753>