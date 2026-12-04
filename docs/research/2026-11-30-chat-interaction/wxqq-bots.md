# 聊天机器人「交互逻辑」调研：给 mimicd 的参考

调研时间：2026-11-30。目标：为 mimicd（PC 端只读微信库、手机端真机发送、每拍只喂最近 12 条消息）寻找可借鉴的交互设计。

**可信度标记**：【查证】= 官方文档或仓库原文明确给出（含字段名与默认值）；【推断】= 我根据读到的机制做的推理，原文没有直接确认；【查不到】= 明确没找到，不编。

> 采集限制说明：调研期间 GitHub 主站返回 503，`raw.githubusercontent.com` 连接被重置。因此源码类证据改从官方文档站（astrbot.app / langbot.app / cowagent.ai / maibot.chat）与 jsDelivr、GitCode 镜像取得。这导致少数"旧版本源码里的默认值"无法核实，下文均已标注。

---

## 1. LangBot（原 QChatGPT）

仓库 <https://github.com/langbot-app/LangBot>，文档 <https://langbot.app/docs/zh/insight/features>

【查证】v4 的架构是：**机器人（Bot）负责"收消息 + 要不要处理"，聊天（Chat，原「流水线」）负责"怎么回复"**。这是最关键的一条设计——触发判断与内容生成被彻底拆开。

- **群聊上下文划分**（Chat 的「运行方式」）：`每个成员独立`（默认）/ `整个群共享`。会话 ID 的拼法是明确的：私聊 `person_<id>`；群共享 `group_<群ID>`；群内独立 `groupmember_<群ID长度>_<群ID>_<发送者ID>`。
- **消息策略**（在 Bot 上，不在 Chat 上）三类，原文列举：
  - 触发条件：群响应规则（**@、前缀、正则、随机**）、访问控制（黑名单/白名单）、忽略规则、**消息聚合**、**合并引用消息**
  - 安全：内容过滤、限速
  - 通用输出：**长文本处理**、**强制延迟**、@发送者、引用原消息、异常处理
- 策略只作用于 `message.received`；Agent 流式回复只继承「延迟 / @ / 引用」，长文本处理不适用；插件主动 `send_message` 不受策略约束。
- 提示词走「提示词库」，可从 LangBot Space 拉社区审核过的提示词，替换或追加。

**注意**：「随机」响应是 LangBot 群响应规则里明文存在的一档【查证】，但具体概率字段名与默认值只在 WebUI 表单里，文档没写——【查不到】。

**上下文条数/token 上限**：LangBot v4 文档通篇没有给出"保留几轮"的字段，因为它把这层交给了所选运行器（内置 Agent / Dify / n8n 各自管）——【查不到】具体数值，这点和 AstrBot、CowAgent 差异很大。

---

## 2. AstrBot

仓库 <https://github.com/AstrBotDevs/AstrBot>，配置字段全文在 <https://docs.astrbot.app/dev/astrbot-config.html>

AstrBot 是这次调研里**字段最透明**的一个，`data/cmd_config.json` 的默认值整份公开。以下全部【查证】：

**上下文**
- `provider_settings.max_context_length = -1`（不按轮数限制）、`dequeue_context_length = 1`（触发后每次丢 1 轮）
- 真正的闸门是 token：请求前检查，**超过模型窗口约 82%** 触发压缩。`压缩时保留最近上下文比例 = 0.15`（范围 0–0.3，按完整轮次保留，>0 时至少保 1 轮）、`压缩前最多保留对话轮数 = -1`、`轮次超限时一次丢弃轮数 = 1`
- `max_context_tokens = 0` 时会去 models.dev 查窗口；查不到用兜底 `128000`
- 两种策略：按轮数截断 / 由 LLM 压缩（新配置默认后者）

**群聊参与决策**
- `active_reply`：`enable=false`、`method="possibility_reply"`、`possibility_reply=0.1`、`whitelist=[]` —— 这是**纯概率**触发，没有冷却、没有时间段
- `group_icl_enable=false`（把群聊记录注入上下文）、`group_message_max_cnt=1000`、`image_caption=false`
- `unique_session=false`（隔离对话，开了按群成员分上下文）
- `empty_mention_waiting=true`：只发一个 @ 时，等 **60 秒**内下一条消息合并处理
- `rate_limit = {time:60, count:30, strategy:"stall"}`；`ignore_at_all=false`
- `identifier=false`（prompt 前加群成员名字）、`group_name_display=false`、`datetime_system_prompt=true`

**拟人化细节**（这块最有借鉴价值）
- `segmented_reply`：`enable=false`、`interval_method="random"`、`interval="1.5,3.5"`（秒）、`words_count_threshold=150`（超过 150 字就不分段直接发）、`regex=".*?[。？！~…]+|.+$"`
- `pre_ack_emoji`：请求 LLM 前先发一个表情表示"在处理"——飞书 `["Typing"]`、Telegram `["✍️"]`、Discord `["🤔"]`，默认全关。这是**"正在输入"的替代品**
- `forward_threshold=1500`：QQ 上超长回复折叠成合并转发，防刷屏
- 人格：`id / name / description / system_prompt` 四字段；配置里的 `persona` 数组在 v4.0.0 后废弃，改用 WebUI
- 事件模型：消息链 `[Plain, At, Image, Record, Video, File]`，OneBot 额外有 `Face`、`Node/Nodes`、`Poke`（戳一戳）；钩子 `on_waiting_llm_request` 可在等锁时先发"正在等待请求…"

**主动发言**：注意 AstrBot 现在的「主动型能力」（v4.14.0，实验性）已经不是插话，而是 `future_task` 定时任务（Cron），靠 Agent 自己调工具建计划。【推断】AstrBot 官方路径上其实**没有**"看气氛主动找话题"，只有 0.1 概率的机械触发 —— 这点和 MaiBot 差一个量级。

---

## 3. chatgpt-on-wechat → 已改名 CowAgent

仓库 <https://github.com/zhayujie/CowAgent>（旧名 chatgpt-on-wechat，README 有改名公告），文档 <https://docs.cowagent.ai/memory/index>

**这是本次调研最重要的一个发现**：COW 已经整体重写成 Agent 架构，你印象里的"max 轮数 + token 截断"属于旧版。现状【查证】：

**三层记忆**
- `MEMORY.md` 核心记忆（长期）→ `memory/YYYY-MM-DD.md` 每日记忆 → `memory/dreams/YYYY-MM-DD.md` 梦境日记
- 配套 `AGENT.md`（人格）、`USER.md`（用户画像）、`RULE.md`（规则）

**上下文管理（多级压缩，逐级降级）**
- `agent_max_context_tokens=200000`、`agent_max_context_turns=30`、`agent_max_steps=100`
- ① 工具结果超 **20000 字符**截断（留头尾）；② 轮数超限 → 砍掉**最旧的一半**，LLM 摘要写入当日记忆，摘要**异步注入保留上下文的"第一条 user 消息"**里保连贯；③ token 仍超 → 少于 5 轮则每轮只留首个 user 文本 + 末条回复，≥5 轮再砍前半；④ API 报溢出 → 激进截断（10K 字符、5 轮）→ 还不行就清空
- 重启恢复最近 `max(3, turns/6)` 轮；30 天清理
- 手动 `/compact` 走同一套逻辑

**记忆检索**：FTS5 + BM25 关键词 与 向量 混合，**默认 0.7 向量 + 0.3 关键词**；日记忆按 **30 天半衰期**衰减，核心记忆不衰减；可选 rerank（`BAAI/bge-reranker-base`，默认关）。

**群聊触发**：旧版 COW 的 `group_chat_prefix`/`group_chat_keyword`/`single_chat_prefix` 那套字段，因为 GitHub 503 我没能核实当前是否仍在【查不到】。但当前架构的重心已明显转向"记忆 + 人设文件"，而不是触发规则。

---

## 4. NoneBot2 生态

以 <https://pypi.org/project/nonebot-plugin-chatgpt/> 0.7.5 为例，配置默认值【查证】：

- `CHATGPT_CD_TIME = 60`（冷却秒）、`CHATGPT_TO_ME = True`（需 @）、`CHATGPT_COMMAND = ""`（空 = 响应全部消息）
- `CHATGPT_SCOPE = "private"`：群内成员**各自独立**会话；`public` 则全群共用
- `CHATGPT_MAX_ROLLBACK = 5`（可回滚会话数）、`CHATGPT_PRIORITY = 999`、`CHATGPT_BLOCK = True`
- 指令集：刷新 / 导出 / 导入 / 保存 / 查看 / 切换 / **回滚**会话

这套设计的价值不在 AI（还绑 OpenAI 网页版），而在**"会话是可回滚的对象"**这个抽象——它把"聊到哪了"变成可存档、可切换的状态。

【查不到】`nonebot-plugin-llm` 等更新一代插件的 preset/人格字段，未能核实。

---

## 5. QQ 侧现代实现（OneBot 11 / NapCat）

【查证】AstrBot 的消息对象结构：`type, self_id, session_id, message_id, group_id, sender, message(消息链), message_str, raw_message, timestamp`。

可用的"是不是在跟我说话"信号，按可核实程度分：

1. **消息链里的 `At` 段**——最硬的结构化信号，不需要正则。
2. **`Poke`（戳一戳）段**——OneBot v11 下作为消息段存在，是"轻量搭话"信号。
3. **`Face`（表情）段**——能区分"发了个表情"和"说了句话"。
4. **`empty_mention_waiting`** 说明成熟框架承认一个现实：**用户经常先 @ 再补一句话**，所以要把两条合并。AstrBot 给了 60 秒窗口。
5. **`reply`（引用）**：AstrBot 有 `reply_with_quote` 发送侧开关【查证】，接收侧引用解析在 `raw_message` 里【推断】。

【查不到】OneBot 11 官方 spec 的 `notice` 事件完整字段表（`notify.poke` / `group_recall` / 表情回应）——`onebot.dev` 只有首页，规范页在 GitHub 上，503。

---

## 6. 最像真人的一个：MaiBot

文档 <https://docs.maibot.chat/manual/chat-scenes>、<https://docs.maibot.chat/manual/configuration/bot-config>。AstrBot README 里把它列为"数字生命"友链。**这一节的信息密度最高，建议优先读。**

**上下文**：`max_context_size = 50`（群聊参考最近 **50** 条，范围 30–300）、`max_private_context_size = 75`；可选 `use_token_limit` + `max_context_tokens = 128000` 改用 token 触发裁切。

> 注意：MaiBot 的 50 条，正好是 mimicd 的 12 条的**同一个量纲**——但它不是简单加大，而是配了防抖和查看概率，后面详述。

**消息防抖（这是我最想让你抄的一个）**：`message_debounce_mode = "natural"`（默认）
- 群聊：安静 2.5s / 活跃 6s；**同一人续发 2.5s**；**换人 1s**
- 上限：群聊最多等 10s，**被 @ 或提及时最多等 2s**
- 判安静/活跃的阈值：上一条有效消息距今 > 30s 算安静
- 裸图开新批次至少等 4s；纯表情包不延长等待但可提前结束

**群聊参与决策**：`talk_value = 1.0`（每批消息进 Planner 的基础概率）。衰减规则很精巧：查看一次后内部频率每次减 **1/16**，归零前概率恒为 1；归零后进入恢复期，16 次判定内回到基础概率。所以 `1` ≈ 能连续看 16 轮，`0.5` ≈ 8 轮，然后"自己歇一会儿"。另加 `inevitable_at_reply=true`（被 @ 尽量回）、`mentioned_bot_reply=true`（提到名字更容易回）、`talk_rule_groups`（按平台/群号/时段设不同 value）。

**回复形态**：`response_splitter`：`enable=true`、`max_length=512`、`max_sentence_num=8`、`max_split_num=3`、`mode="rule"`（另有 `llm` 语义断句，多一次模型调用）。
`response_post_process.typing_speed = 1.0`（0 最快–2 更慢）——**模拟打字速度**。`chinese_typo` 插件 `error_rate=0.01` 主动造错别字，`dictionary_probability=0.1`。

**表情包**：`max_reg_num=64`、`steal_emoji=true`（自动收集群里别人发的表情）、`do_replace=true`、`check_interval=10`（分钟）。

**人格注入**（三字段分工，很值得学）：
- `personality`：她是谁、什么性格（1~2 句）
- `behavior_style`：行动准则——"不会没话题硬找话题：群里聊到感兴趣的内容再插话，冷场时安静旁观，不刷屏"
- `reply_style`：说话习惯——"平淡简短…视情况省略主语或者进行倒装"
- `multiple_reply_style[]` + `multiple_probability=0`：按概率临时换风格（"人格随机切换"）

群聊主提示词原文【查证】包含：「控制回复的频率，不要每个人的消息都回复，优先回复你感兴趣的或者主动提及你的，适当回复其他话题。」

**其他**：`group_quote_frequency="occasionally"`（引用频率 occasionally 是 often 概率的一半）、`group_attention_drift`（话题漂移，`drift_level="scattered"`）、`A_Memorix` 长期记忆子系统、`planner_message_steering`（思考中收到新消息立即打断重算）。

---

## 横向对比

| 维度 | LangBot | AstrBot | CowAgent(COW) | NoneBot-chatgpt | MaiBot |
|---|---|---|---|---|---|
| 上下文怎么定 | 交给运行器，**查不到条数** | `max_context_length=-1` 不限轮，**82% 窗口**触发压缩 | `turns=30` + `tokens=200000`，双闸 | 内置会话，`MAX_ROLLBACK=5` 可回滚 | **50 条**（30–300）+ 可选 token 128k |
| 记忆怎么存 | 外部 Agent 平台 / 知识库 | 不按轮数存；知识库独立 | **三层文件** MEMORY.md + 日记忆 + 梦境；FTS5+向量 0.7/0.3 | 会话存档/切换 | A_Memorix 子系统 |
| 群聊参与决策 | Bot 消息策略：@/前缀/正则/**随机**/黑白名单 | **纯概率 0.1** + `group_icl` 注入群聊 | 旧字段查不到；转向人设+记忆 | `TO_ME` + 命令前缀 + 60s 冷却 | **概率 1.0 + 1/16 衰减** + 时段/群规则组 |
| 主动发言 | ✅ 有（随机触发一档） | 仅 `future_task` 定时任务，**非插话** | 自进化/定时总结 | ❌ | ✅ `schedule` 单次日程 + `proactive_wake` |
| 回复分段 | ✅ 长文本处理 | ✅ `1.5,3.5`s 随机间隔，>150 字不分 | ✅ | ❌ | ✅ 最多拆 3 条、每句 ≤8 |
| 人格注入 | 提示词库 | persona 四字段（WebUI） | AGENT.md / USER.md | preset（未核实） | **personality + behavior_style + reply_style** 三分离 |
| 拟人细节 | 强制延迟 | pre_ack_emoji、空@等待 | — | — | **typing_speed、错别字 0.01、偷表情包** |

---

## 可直接借鉴到「每拍只有最近 12 条消息」的场景

按性价比排序。【落地成本】按"改 mimicd 的量"估：低 = 几十行 + 一张表；中 = 需要新状态/新存储；高 = 要接新模型调用。

**① 消息防抖（先收齐再拍）——成本低，收益最大**
现在是"来一条拍一次"还是"定时拍一次"决定了你会不会把同一人的三句话拆成三次回复。抄 MaiBot 的档位：同人续发 2.5s、换人 1s、被 @ 最多等 2s、整批上限 10s。**这一条能立刻消掉"抢话"和"答一半"**。

**② 上下文的"轮"而不是"条"——成本低**
12 条消息在群聊里可能只有 2 轮对话。CowAgent 的做法（一轮 = user + 回复，截断按轮）值得抄：截断单位错了，信息密度就差 5 倍。

**③ 摘要回注（把丢掉的 12 条之外压成一句）——成本中**
CowAgent 的招：砍掉最旧一半时，LLM 压成摘要，**注入到保留上下文的"第一条 user 消息"里**，且异步执行不阻塞回复。对 mimicd 这是"从 12 条变无限"的最短路径，不需要向量库。代价：每 N 拍多一次便宜的模型调用。

**④ 参与决策：从"被 @ 才回"升级为概率 + 衰减——成本低**
MaiBot 的 1/16 衰减是精髓：固定概率会让机器人要么太吵要么太死，带衰减的"说几句就闭嘴歇着"才像人。落地只要一个 per-session 的 float 状态位。

**⑤ 分段 + 打字延迟——成本低**
AstrBot 的 `1.5,3.5` 秒随机间隔，MaiBot 的 `typing_speed`。真机点击发送的天然优势是**延迟本来就是真的**，只要把"一次长回复"拆成 2–3 条、条间插 1.5–3.5 秒，观感就完全不同。注意 AstrBot 的 `words_count_threshold=150`：**超过 150 字反而不分段**，避免把一段正经解释拆碎。

**⑥ 人格三段分离——成本极低，改 prompt 即可**
把现在一段 system prompt 拆成 身份 / 行为准则（什么时候不说话）/ 说话风格。MaiBot 的 `behavior_style` 里那句"冷场时安静旁观，不刷屏"比任何参数都管用。

**⑦ 表情包库——成本中**
`steal_emoji` + `max_reg_num=64`：从库里已有的表情消息慢慢攒，按情绪挑。微信侧还能"发个表情不说话"，这是最省 token 的接话方式。

**⑧ 主动找话题——成本高，建议最后做**
只有 MaiBot 真做了（`schedule` + `proactive_wake_interval_minutes`）。需要"上次说到哪"的持久状态 + 冷场检测，做不好就是骚扰。建议先做 ⑤⑥，主动发言放最后。

**不建议抄的**：AstrBot 的 `possibility_reply=0.1` 纯概率——没有衰减和上下文判断，效果就是"随机插一句莫名其妙的"。

---

## 明确没查到 / 存疑

1. **LangBot 群响应规则的"随机"档具体概率与默认值**——只在 WebUI 表单里，文档未列。
2. **LangBot 内置 Agent 的上下文轮数/token 上限**——文档结构上交给运行器，没有统一字段。
3. **旧版 COW 的 `group_chat_prefix` / `max_tokens` 一类字段现状**——GitHub 503，未能核实是否仍在当前版本。
4. **OneBot 11 `notice` 事件完整字段表**（戳一戳、撤回、表情回应）——spec 在 GitHub 上，取不到。
5. **`nonebot-plugin-llm` 等新一代 NoneBot 插件的 preset 字段**。
6. **微信个人号侧的拟人化专门项目**：本次没能核实到公开的、以"像真人"为卖点的微信个人号项目参数（搜到的都是无关结果）。间接线索：【查证】AstrBot 的个人微信适配器（v4.22.0）走**腾讯官方 `openclaw-weixin` 接口**，要求 iOS ≥ 8.0.70 / Android ≥ 8.0.69 且微信内含 ClawBot 插件——如果这条官方通道可用，比读库+真机点击稳得多，值得单独立项验证。

---

## 一句话结论

你缺的不是"更多消息"，而是**拍之前的判断**（防抖 + 参与决策）和**拍之外的状态**（摘要回注 + 人格三段）。12 条消息本身够用——MaiBot 默认 50 条也被防抖和 1/16 衰减压着用。优先级：① 防抖 → ⑥ 人格三段 → ⑤ 分段延迟 → ③ 摘要回注。