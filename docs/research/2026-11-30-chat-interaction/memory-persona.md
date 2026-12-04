# mimicd 记忆 / 人物档案 / 话题线：角色陪伴类项目的成熟设计

> 2026-11-30。标注：**【查】**有一手文档/论文可核；**【二手】**第三方实测或中文二手报道（未拿到官方文档）；**【推】**我的推断/设计建议。

## 0. 结论

【查+推】"长期记忆"在产品里不是更大的上下文，而是三件工程事：①把历史压成**带来源和时间的小条目**；②每拍只注入**一撮**，注入**位置**比数量更影响行为；③写入有门槛，**冲突不删除只失效**。对"12 条 + 8 秒轮询"，最划算的是抄 SillyTavern 的注入位置 + Zep 的失效机制 + Replika 的审批式写入。

## 1. SillyTavern：把记忆拆成可注入的槽位

ST 本身不生成记忆，它是一套"何时把哪段字塞到哪个位置"的机制——这部分最值得抄。

### 1.1 世界书条目字段【查】

[World Info](https://docs.sillytavern.app/usage/core-concepts/worldinfo/)：**Key/正则 Key**（每条消息加 `角色名:` 前缀 + `\x01` 分隔，可只匹配某人说的话）；**Optional Filter**（AND ANY/AND ALL/NOT ANY/NOT ALL）；**Strategy**（🔵常量 / 🟢关键词 / 🔗向量）；**Probability**（命中后仍有 N% 概率不插）；**Inclusion Group + Group Weight(默认 100) + Use Group Scoring**（同组只留一条，按 Order 或命中键数决胜）；**Timed Effects**（`Sticky=N` 命中后保持 N 条、`Cooldown=N` N 条内不再触发、`Delay=N` 至少 N 条后才可出现——"话题别一直挂嘴上"的原生实现）；**Insertion Order / Position / Role / Outlet**。

### 1.2 激活与预算

**Scan Depth**（扫最近几条）；**Budget**（一次最多吃多少 token，可写死或用 Context %）；预算耗尽后**关键词命中也不再插**；顺序是"常量 → Order 大 → 直接命中优先于递归带出"；**Min Activations**（无视 scan depth 往前翻到凑够 N 条，与 Max Recursion Steps 互斥）；**Max Recursion Steps**（1=关递归）；**Match whole words 默认开，文档明确说中日文要关**——否则中文关键词几乎匹配不上。

### 1.3 位置与深度（最便宜的高收益项）

位置七选一：Before/After Char Defs、Before/After Example Messages、Top/Bottom of AN、**@D 指定深度**（可选 system/user/assistant 角色）、Outlet（用 `{{outlet::Name}}` 手动放）。深度语义：**Depth 0 = 记录末尾，Depth 4 = 插在最近 3 条之前；越靠底部影响越大**。[Author's Note](https://docs.sillytavern.app/usage/core-concepts/authors-note/) 另有两个参数：Placement（After Scenario / In-chat @ Depth）+ **Insertion Frequency**（0 永不、1 每条、4 每 4 条用户输入一次）。

【推】mimicd 现在大概把人设塞在开头，12 条一长就被稀释；改成"@Depth 3–4、system 角色"只改一行。

### 1.4 角色卡 v2/v3【查】

[CCv2](https://github.com/malfoyslastname/character-card-spec-v2/blob/main/spec_v2.md)：`name/description/personality/scenario/first_mes/mes_example` + `creator_notes/system_prompt/post_history_instructions/alternate_greetings/character_book/tags/extensions`；`system_prompt` **默认替换**全局 system，`post_history_instructions` 替换越狱位，都支持 `{{original}}`。[ST 文档](https://docs.sillytavern.app/usage/core-concepts/characterdesign/)区分：**永久 token = Name+Description+Personality+Scenario**；`first_mes` 只发一次；`mes_example` **只在有空位时插，不够就一块块被挤出去**；另有 **Character's Note**（固定 depth 的人设补丁）。

[CCv3](https://github.com/kwaroran/character-card-spec-v3/blob/main/SPEC_V3.md) 是超集：加 `nickname/assets/group_only_greetings/creation_date/source`；书侧固化 `scan_depth/token_budget/recursive_scanning`，并有**装饰器** `@@depth / @@role / @@position / @@scan_depth / @@activate_only_after / @@keep_activate_after_match`——把深度、角色、一次性写进条目正文。

### 1.5 摘要与向量：官方自己怎么说

[Summarize](https://docs.sillytavern.app/extensions/summarize/)：触发 `every X messages` 或 `every X words`（取先到）；摘要挂在**聊天 metadata** 上（绑"生成时上下文最后一条消息"），删改那条会自动回滚到上一版；注入用 `{{summary}}` + 模板 + 位置（同 AN）；Raw 省 token 但伤缓存 / Classic 缓存友好；官方原话：可当长期记忆，**"take that statement with a grain of salt"**（会丢细节、会幻觉）。

[Chat Vectorization](https://docs.sillytavern.app/extensions/chat-vectorization/) 参数可直接抄：每条消息单独向量化、长消息按 **400 字符**切块；查询用**最近 2 条**；**阈值 25%**；插 **3 条**；**最近 5 条不参与洗牌**；位置三选一（默认聊天顶部 / 顶部且在 main prompt 前 / **in-chat @ Depth 2**），用模板包成 "past events"；文档警告**动态注入必然打断前缀缓存，向量化与 prompt caching 只能二选一**。

### 1.6 群聊怎么选人【查】

[Group Chats](https://docs.sillytavern.app/usage/core-concepts/groupchats/)：**Natural Order** = 从最后一条抽 `@名字`（只认完整单词、默认不认自己消息里的自称）→ 命中者必答；未命中按 **Talkativeness**（0–100%，默认 50%）掷骰 → 都没中随机选。另有 Manual/List/**Pooled**（本轮没说过话的人里随机）。生成时 `Swap cards`（只带当前发言者）vs `Join cards`（全员卡拼接，缓存友好但文档警告**人格融合、角色混淆**）。Auto-mode 间隔 **5 秒**，群聊历史全员共享。

### 1.7 预算分配

[Context Template](https://docs.sillytavern.app/usage/prompts/context-template/) 用 Handlebars，占位符 `{{description}} {{scenario}} {{personality}} {{system}} {{persona}} {{wiBefore}} {{wiAfter}} {{mesExamples}}`，**模板里没写的字段完全不发**；`{{anchorBefore/After}}` 是给 AN/摘要/向量留的锚点。实际优先级：**永久卡字段 → 常量世界书 → 命中世界书（Budget 硬顶）→ 历史（先挤掉示例、再挤最早消息）**。

## 2. MemGPT / Letta：把上下文当内存管

【查】[MemGPT](https://arxiv.org/abs/2310.08560)：主上下文（system instructions + working context + FIFO 队列）+ 外部上下文（recall=可检索全量消息、archival=向量库），靠函数调用/interrupt 在两层间搬数据。

【查】Letta 把 working context 落成 **memory blocks**（`label/description/value/limit(字符)`），以 XML **每拍前置**、"always visible, no retrieval"；文档强调 `description` 是模型决定怎么读写的唯一依据。[blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks)

量化边界（[context hierarchy](https://docs.letta.com/v1-sdk/memory/context-hierarchy)）：blocks 单块 <50k 字符、每 agent <20 块；files 5MB/<100 个；**archival 单条 300 token、条数无限**，且分"archival（我决定记住的）vs conversation search（原始历史）"。

【查】[Sleep-time compute](https://arxiv.org/abs/2504.13171)：同等精度**省约 5× 推理算力**，加算力再涨 **+13%/+18%**，多查询摊薄后单 query **-2.5×**；**收益取决于用户 query 的可预测性**。Letta 的产品化叫 **dreaming**：后台子代理在"每 N 步"或"上下文压缩时"审阅对话、合并经验、更新记忆，可勾"agent 复审后再写入"，记忆是 **git 化的 MemFS**，带 `/doctor` 查漂移与重复。[dreaming](https://docs.letta.com/configuration/memory)

【推】可拆走三件：带 description 的块约束写法；写入放主链路之外；**记忆必须能 diff/回滚**。

## 3. mem0 / Zep：两种哲学

**mem0**【查】[管线六步](https://docs.mem0.ai/core-concepts/how-it-works)：异步存消息 → 查旧记忆 → LLM 蒸馏事实 → 哈希去重+向量化 → 实体链接 → 时间推理（单独一遍，抽"何时发生/是否进行中/类型"）。当前版本 **ADD-only**（新旧并存、不覆盖），理由是避免过早合并丢信息；代价自己承认：LongMemEval **knowledge update 仅 93.6**。检索四路融合：语义 + **BM25**（词形还原）+ 实体 + 时间意图（分类器判定、**加性**微调、不淘汰候选）。

数字分两代：[论文](https://arxiv.org/abs/2504.19413) LOCOMO 相对 OpenAI memory **+26%**、p95 **-91%**、token **-90%**、图记忆 +2%；[2026 文档](https://docs.mem0.ai/core-concepts/memory-evaluation) LoCoMo **92.5**、LongMemEval **94.4**、**BEAM 1M 64.1 / 10M 48.6**，平均 **~6.9k token/query**（top-200）。但 BEAM 10M 分项很诚实：temporal **16.3**、event_ordering **20.2**、multi-session **26.1**——超长跨度的时序推理仍未解。

**Zep/Graphiti**【查】[论文](https://arxiv.org/abs/2501.13956) DMR **94.8 vs MemGPT 93.4**，LongMemEval 最高 **+18.5%** 精度、**-90%** 延迟。[Facts](https://help.getzep.com/facts) 的机制值得整套抄：事实存在**边上**、边有 `name`（`WORKS_AT` 这类关系类型）；**四个时间戳** `created_at/valid_at/invalid_at/expired_at`；新事实进来**把旧事实标 invalid** 而非删除（例：Kendra 爱 Adidas→鞋坏→改爱 Puma）；注入成 **Context Block**，每条带日期区间 `(2024-11-14 - present)`；另有 episodes（带 provenance）/thread summary/user summary/observations 可按类型检索。

【查】评测有争议：Zep 公开指 mem0 的复现设定有误、称自己在对方选的基准上高约 10%，并称 LoCoMo 数据集本身有缺陷。[Zep 文章](https://www.getzep.com/blog/lies-damn-lies-statistics-is-mem0-really-sota-in-agent-memory/)

【推】这些分数只能当方向（top-k、judge、预算一变名次就变）。真正可抄的是机制：**ADD-only + 失效时间戳 + 关系类型 + provenance**，加起来不到 200 行。

## 4. 产品侧：记忆面板已是标配

**Character.AI**【二手】2026-05 起把 400 字符记忆框换成三层：**Story Memory**（用户自写 + 长按消息 **Pin** 保留原文）、**Facts**（c.ai+ 自动抽外貌/口头禅/关系，可编辑删除）、**Memory Usage**（占用可视化）。关键：三者与最近对话**共享同一预算**，不够时**先裁旧对话、保住手写与 pin**；免费 pin 15 / 订阅 30（第三方数字）。[实测](https://www.roborhythms.com/character-ai-adds-chat-memories/)｜[官方公告（抓取失败）](https://blog.character.ai/memory/)

**Replika**【二手】Memory 按类分桶：Family & Friends / **Temporary** / Background / Favorites / Appearance / Hopes & Goals / Opinions / Personality / Other；检测到新事实弹 **"3 new memories — choose which ones to keep"** 逐条批准，可编辑、可 **pin**；另有 **Diary**（它自己写日记）、**Relationship status**（Friend/Girlfriend/Wife/Mentor，Pro）与等级/XP 做关系外显。[9 个月实测](https://aipartnerguides.com/reviews/replika/)｜[官方帮助页（403）](https://help.replika.com/hc/en-us/articles/37208679176077-How-does-Replika-s-memory-work)

【推】`Temporary` 是精髓："这周很累"和"我想转行"不该同抽屉——事实表至少要有 `kind=state|trait|event` 或 `ttl`。

**星野 / 猫箱**【二手，数字未核】星野"7 天全量对话 + 永久关键记忆（用户标记或 AI 识别）"，记忆容量做成订阅权益；猫箱更轻，"当前会话 + 近 3 次会话核心"，会话结束清非核心数据。[对比](https://www.10100.com/article/107015914)｜[记忆包付费](https://www.zgeo.com.cn/news/ai-companion-monetization-memory-ugc)

**共同模式**：①可见可编辑的记忆面板；②自动抽取必须可审批；③与对话共享预算、手写优先；④关系等级/情绪驱动主动消息，而不是靠"记得更多"。

## 5. Benchmark 证明了什么

【查】[LoCoMo](https://arxiv.org/abs/2402.17753)：平均 **300 轮 / 9K token / 最多 35 个 session**；长上下文与 RAG 都有提升但**远低于人类**，长程时间因果最差。

【查】[LongMemEval](https://arxiv.org/abs/2410.10813)（ICLR'25）：**500 题**考 5 能力（抽取、多 session 推理、时间、知识更新、**拒答**）；商用助手与长上下文模型**掉约 30 点**；拆成 **indexing→retrieval→reading** 三段，验证三个有效优化：**session 分解（value granularity）**、**fact-augmented key expansion**、**time-aware query expansion**。

【推】对应 mimicd 三个缺陷：现在按"会话"取、没有事实层索引、没有时间轴。闲聊场景最有效的不是更大检索，而是**更细粒度 + 时间戳 + 允许说"不记得"**（abstention 单列一类，说明编造记忆和忘记一样伤）。

## 6. 给定条件怎么搭（12 条 + 全库 + 8 秒轮询）

前提【推】：8 秒一拍 → 主链路**不能等 LLM**；同一会话**同时只允许一个在飞的写入任务**；每拍注入 **≤1200 token**（人设 300 + 事实 300 + 话题 150 + 摘要 250 + 余量），保证 12 条对话仍占大头；所有事实必须带 `evidence_msg_ids`。

### A｜静态档案 + 规则抽取（半天，零额外调用）

- 存：`persona.md`（只读）+ `facts(subject,key,value,kind,valid_from,confidence,evidence_ids)` + `threads(topic,last_seen,status)`；离线回填全库（SQLite+FTS5）。
- 写：8 秒 tick 里纯正则（生日/称呼/"我在…"/地名/时间词），只写高置信模式。
- 注入：常量人设 + FTS 命中 top-3 事实 + 最近一条滚动摘要 + 未闭环话题 1–2 条；位置 **@Depth 3–4、system 角色**。
- 失败模式：中文召回弱（必须关 whole-word、用 FTS）；覆盖不了"她换工作了"这类状态变更→两套并存；摘要无人校对会漂移（ST 官方也承认）。

### B｜异步抽取 + 双时间戳 + 守卫式注入（1–3 天，推荐起点）

- 写：每 20–40 条（或会话结束）跑便宜档模型，输出严格 JSON `{subject,predicate,object,kind,valid_from,confidence,evidence_quote}`；冲突**不删，写 `invalid_at`**；`confidence<0.6` 或 quote 不在原文 → 丢弃。
- 读（每拍纯 CPU）：最近 12 条做 query，BM25+实体取 top-8，按"关系/禁忌 > 进行中话题 > 其他"重排，截 3–5 条、硬顶 300 token；出现"上次/之前"就按 `valid_from` 排序。
- 话题线单独维护，注入成一句"上次说到 X，你还没问她结果"——比一堆事实更能接上。
- **hot buffer**：本轮新事实先写内存，别等落库，否则"刚说完就忘"。
- 失败模式：抽取幻觉（靠 evidence_quote + 阈值挡，仍会漏）；异步与主链路并发写同一会话（单飞锁 + 版本号）；事实"太对"导致说话像查档案（≤5 条 + 自然语言模板缓解）。

### C｜core blocks + dreaming（1–2 周，仿 Letta）

- 四块 `persona/human/relationship/threads`，各设字符上限，模型用 `memory_replace/insert` 自改；recall 走全库 FTS（+可选本地 embedding）。
- dreaming：每天定时（或每 N 条）起后台 agent 读当天对话 → 重写 blocks、合并重复、给过期事实打 `invalid_at`、写一条"日记"；**改动存 diff+版本**，人设漂移可回滚。
- 主动消息：话题到期 + 时间窗（避免 8 秒抖动连发），关系等级定频率上限。
- 失败模式：自我编辑漂移/人格崩（必须 diff 审核）；成本不可控（"每 N 步"会烧）；过度主动惹人烦；**把推断写成事实**（"她好像不开心"→"她不开心"）。

**三方案共用三条硬约束**：写入门槛（evidence+confidence）、注入预算硬顶、**冲突只失效不删除**。

## 7. 我的推断：抄什么、别抄什么

**值得抄**：①注入位置语义（改一行的事）；②常量+命中+预算硬顶三段式；③双时间戳只失效（比任何"记忆合并"都稳）；④审批式写入（没 UI 也能每天把 5 条新事实给自己过目）；⑤**保留最近 5 条不洗牌**；⑥按事实/事件存，不按会话存。

**降级**：重型图数据库（单人闲聊用 `facts` 表加 `entity` 列足够）；向量当唯一入口（中文短句指代多，BM25+实体更稳）；每拍跑 LLM 抽取（成本+延迟+覆盖写必炸）；sleep-time 做复杂推理（收益取决于 query 可预测性，只适合整理/合并/写日记）。

**三个翻车点**：记忆越攒越多但注入只增不减→上下文被档案吃满、人设反而变淡（必须硬顶）；没有 `invalid_at`→两周后在"她是老师"和"她辞职了"之间摇摆；把模型推断当事实入库→自我强化越聊越偏（只允许原文摘引）。

## 8. 参考

ST：docs.sillytavern.app（World Info / Author's Note / Summarize / Chat Vectorization / Group Chats / Context Template / Character Design，链接见正文）｜CCv2 与 CCv3 规范见正文｜MemGPT arxiv 2310.08560｜Letta docs.letta.com｜Sleep-time arxiv 2504.13171｜mem0 arxiv 2504.19413 + docs.mem0.ai｜Zep arxiv 2501.13956 + help.getzep.com/facts + getzep.com 评测争议文｜Character.AI blog.character.ai/memory（失败）/ roborhythms 实测｜Replika aipartnerguides 实测 + help.replika.com（403）｜星野猫箱 10100.com / zgeo.com.cn｜LoCoMo arxiv 2402.17753｜LongMemEval arxiv 2410.10813