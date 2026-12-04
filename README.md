# mimicd · 拟真控制终端

用一台真手机、一根 USB，让 DeepSeek **像人一样**看微信、决定要不要开口、然后用自己的手把它发出去。

这个仓库是引擎。不是 DSH 插件。

## 当前版本：v5.0.0（2026-12-04）

v5 的核心变化：**不再靠提示词写禁令，改为把群里真实发生过的「接话」检索出来给模型看**。

- **风格模仿**：每群从 PC 历史抽「前几句 → 群友怎么接」的实录，配群画像（长度分布、问句比例、口头禅），按当前对话检索注入提示词；
- **人设 + 群常用语**：`data/style/人设.md`、群内高频梗作为确定事实喂给模型；
- **注意力三档**：must（@/引用/叫名字/私聊）/ may（交模型）/ skip（预算用完），1/16 衰减；
- **计划发送**：`wechat_plan` 一次给 1–3 条（可带停顿/表情），像真人分几条发；
- **PC 本地读消息**：SQLCipher 解密，零 OCR；缩略图按 `localId` 直接读明文 jpg 做识图；
- **图片硬链接映射**：`hardlink.db` 把消息 `md5` 映射到 `msg/attach/.../Img/*.dat`，为整图解密铺路；
- **共用账号区分**：引擎自己发的话标「我」，账号本人打的标「主人」，不会把主人做过的事算到机器人头上。

完整变更见 [`CHANGELOG.md`](CHANGELOG.md)，v5 设计见 [`docs/architecture-v5.md`](docs/architecture-v5.md)。



## 形态：三个部件，两个进程

```
┌─────────────────────────── DSH ────────────────────────────┐
│  dsh-wechat-usb（瘦适配层，旧仓库）                          │
│    wechat_* 12 个工具 → 转发给引擎；设置页；守卫的最后一层    │
└───────────────┬────────────────────────────────────────────┘
                │ HTTP 127.0.0.1 + token（只读状态 / 提交 Intent）
┌───────────────▼────────────────────────────────────────────┐
│  mimicd（本仓库，独立进程，可单独回放/测试）                  │
│    感知 → 世界模型 → 意图 → 节奏 → 编排 → 拟真 → 执行        │
└───────────────┬────────────────────────────────────────────┘
                │ adb（USB）
┌───────────────▼────────────────────────────────────────────┐
│  真机微信 1080×2160  +  /data/local/tmp/injector.dex        │
│    （android/injector：自建触摸注入器，唯一需要构建的部件）    │
└─────────────────────────────────────────────────────────────┘
```

- **引擎（mimicd）**：唯一能改设备状态的地方。事件流、回放、Humanizer、稳定帧判据都在这里。
- **适配层（旧仓库）**：只做「DSH 工具面 + 设置页 + 人话错误」，不含动作逻辑。M3 之后基本不再改。
- **注入器（android/injector）**：`app_process` 起 dex，可控 deviceId 之外的所有事件参数（压力/面积/时间戳/history/toolType），免 root。它和引擎的版本必须一起动。

## 为什么单独开仓库

见 [`DECISIONS.md`](DECISIONS.md) 的 D5/D6。一句话：引擎不是发布物，插件是；引擎需要离线回放，插件不能拖 DSH 起来；旧仓库是每天在跑的产线版本，不该为重构冒断线风险。

## 现在有什么（M0 地基 + 能力层骨架）

- `src/events.ts`：事件信封 schema v1（双时间戳、schema 版本、只增不删）
- `src/eventlog.ts`：JSONL 追加写 + 严格回读（拒绝未来版本）
- `src/artifacts.ts`：内容寻址的图片仓（路径 + sha256，**事件里不存 base64**）
- `src/skills/`：技能结构 + 校验器 + 注册表；`skills/wechat/` 已有发表情 / 收藏表情 / 读链接三个技能
- `docs/behavior-layer.md`：**「用法像人」怎么做**（多路感知 / 页面图 / 能力 / 注意力 / 记忆）
- `docs/research/`：设计前调研原稿（四份分册的合成稿 + 目标分层图）

```bash
node --test             # 149 个离线用例：事件流、技能、策略、批处理、回放，不需要手机
```

## M2：自动监测 + 自动聊天（2026-11-17）

`node tools/daemon.ts --adb "<adb>" --interval 20` 起一个 daemon：
扫列表红点 → 进会话 → OCR 读尾部 → 去重 → 策略判定 → 脑子出稿 → 技能发送 → 回到列表，全程落事件，
同时提供 `127.0.0.1:65480` 的 HTTP（/health /state /events /intent /control /skills）。
架构与验证矩阵见 [`docs/architecture-m2.md`](docs/architecture-m2.md)。

## M3：交接模式 —— 引擎当手，会话当脑子（2026-11-17 下午）

引擎不再自己编话：它只决定「该不该回」，然后挂一条待办；插件每 8 秒轮询，
用 schedule 叫醒 syotenyuyu 工作区里的 DSH 会话，主模型带着人格与记忆写那一句。
真机验证过的链路：

- **读链接**：消息区认出「标题 + 来源」→ 标成 `[链接] …` → 会话调 `wechat_read_link` →
  引擎点开卡片 → 先吃微信自带 AI 摘要（31–53s），没有摘要再退回正文 OCR（~50s）→ 文本回给模型再回话
- **发表情**：模型只给情绪（开心/无语/敷衍/惊讶/亲昵/嘲讽/委屈），引擎从收藏面板挑图发（~19s）
- **群聊 judge**：没 @ 也挂给主模型判断；实测它会跳过纯闲聊（理由落进事件流）
- **进错会话**：点完核对标题，不对就退回列表重扫重点，最多 3 次
- **自动收藏表情**：起本机 qwen3-vl 打标（情绪/标签/好玩程度），funny ≥ 0.7 才入库，≤2 张/小时
- **主动搭话**：接现成的 dsh-speak-up 掷骰子，出口是 `POST /say` + 插件工具 `wechat_say`（五道限额在引擎侧）

架构图与更细的链路：[`docs/architecture-v3.md`](docs/architecture-v3.md) ·
[`docs/architecture-v3.png`](docs/architecture-v3.png)

## v4.0：PC 读文本，手机只负责发（2026-11-28）

v3 的感知是「手机截图 + OCR」：昵称小字读丢、长气泡串行、读一条链接 30–55s 还独占设备。
v4 把**「谁说了什么」直接搬到 PC 微信的本地库**（WCDB / SQLCipher 4，只读）：

- `src/pc/`：发现数据目录 → 只读内存扫描取密钥（22/22 库 HMAC 验证）→ Node 原生分页解密 + 合并 WAL
  → 读 `SessionTable` / `Msg_<md5>` / `Name2Id` / `contact`；880MB 首轮解密约 5s，没变化 4ms
- `#tickPc`：读会话尾部 30 条 → 世界去重 → 同一套策略 → 手机 `sendReply`（进会话/打字/校验不变）
- **OCR 整条 v3 路径原样保留**：PC 不可用（微信没登录 / 登错号 / 密钥失效 / 库读不到）时整轮退回 OCR，
  连续失败到阈值冷却 30s；`mode:"pc"` 才允许「只走 PC、失败就报错」
- 配置在 `data/config.json` 的 `pc` 段（`mode` / `expectAccount` / `staleMs` / `fallbackAfter`）；
  `/health` 的 `source` 段直接告诉你这一轮用的是 pc 还是 ocr

细节、实测数据与部署注意：[`docs/architecture-v4.md`](docs/architecture-v4.md)

## v4.1：交互层增强（进行中）

v4.0 解决了「读得到」，v4.1 解决「读到了怎么用」：每拍不再只给模型最后 12 条，而是由引擎把 PC 库里的
这一段整理成「局面」——真实时间轴、断点、谁在回谁、我最后说了什么、对方连发几条还没被回。

- `src/context/pack.ts`：纯函数切段 + 渲染；`#tickPc` 组包，`PendingItem.context` 交给插件
- 插件侧有 `context` 就用它；没有（V3 / OCR）照旧拼 12 条，行为逐字不变
- 开关：`autochat.context = { pack, maxMessages=60, breakMs=45min }`；局面里带「你最后说的/再往前你说过」
- 注意力：`policy.attention = { enabled, talkValue, decay }`（三档 + 1/16 衰减，默认 off）
- 防抖：`policy.debounce = { mode }`（off / fast / natural / steady，默认走老窗口）
- 记忆：`autochat.memory = { enabled }` → `data/memory/chats/*.json`；事实只失效不删，话题线只留活的
- 工具：`wechat_recall`（翻旧账）、`wechat_memory`（看记了啥）、`wechat_note`（记话题摘要/带原话的事实）、`wechat_opportunities`（答应过/没答的旧话题）
- 主动：`autochat.proactive`（群静 45min + 有旧话题 → proactive 待办，模型用 `wechat_plan`；2h/次、3 次/天、9–23 点）
- 人设：`data/style/人设.md`（只认 `- ` 行）；表达：`src/context/slang.ts` 自动数群里的高频词/梗
- 识图：PC 缓存缩略图按 `md5(会话)+local_id` 直读（`src/pc/image.ts`），找不到再走手机

设计稿与分支影响：[docs/interaction-v4.1.md](docs/interaction-v4.1.md)

## v5：风格模仿（2026-12-01）

不再靠提示词禁令，改为**从群友真实聊天素材里学**：每个群建一个小语料库（「前几句 → 群友怎么回」），
按当前对话检索 4 条实录 + 一份群画像（长度/问句/句号/笑声），注入提示词。缓存 10 分钟，多读 300 条历史。

代码：`src/context/style-learn.ts` · 说明：[docs/architecture-v5.md](docs/architecture-v5.md)

## v4.2：回合架构（2026-12-01）

4.1 是「引擎决定回不回、模型写一句」；4.2 让模型先出**计划**（说不说/接哪句/几条/延迟），引擎按计划执行，
并把 `topic`/`wantToSay` 存进会话状态供下一轮用。计划走 `wechat_plan` → `POST /pending/plan`。

设计：[docs/architecture-v4.2.md](docs/architecture-v4.2.md) · 图：[docs/diagrams/v4.2-architecture.png](docs/diagrams/v4.2-architecture.png)

## M1 进度（2026-11-17 夜）

已落地并在真机跑通：

- **device 层**：adb（异步）、注入器（TCP）、输入法（广播）三个端口，全部可替身测试
- **actuator**：单写者队列、动作即事件、dryRun
- **humanizer**：种子随机、按压 40–180ms、落点框内高斯、滑动缓出
- **perception**：页面判定（活动名 + 像素兜底）、区域稳定帧、深色浮层定位、Windows OCR
- **skills runner**：pre/steps/post、预算、未实现操作直接报错；已跑通 `wechat.send_text`（真发中文）与 `wechat.read_screen`（OCR）
- **零 OCR 读消息**：长按气泡 → 定位浮层 → 点复制 → 读剪贴板，逐字一致

## 路线

| 里程碑 | 内容 | 验收 |
|---|---|---|
| M0 | 事件流 + 回放地基 + 技能契约（本仓库现状） | 事件可回读、版本可拒、工件不内联、技能无坐标 |
| M1 | 感知多路（a11y / 通知 / 剪贴板往返 / dumpsys）+ 页面图 v1 + 稳定帧 + 功能地板 | 文本抽取零 OCR 误差；未知页面 100% 记事件并退回 |
| M2 | 三个技能真机跑通 + 贴纸库（哈希 + 标签）+ 记忆写入 | 每个技能连续 20 次成功 ≥18，失败全部可解释 |
| M3 | 注意力调度（三驱动 + 预算 + 让位）+ 探索技能 | 连续 6 小时无人干预，主动行为不重复、不越预算 |
| M4 | shadow 双跑 → 切换；旧插件退化为薄壳 | 新旧决策逐条对照零差异；L3 任务指标不降 |

原计划的「Humanizer 统计拟真」已降级为功能地板（DECISIONS D11）：按压 ≥40 ms、文本逐字、滑动留末速。不做运动学拟合。

## 纪律（写进代码，不只写进文档）

1. **坐标不出模型**。模型只出 Intent；落点由页面图 + Humanizer 从目标矩形里采样。
2. **技能闭集**。只能从注册表里挑技能 + 传参数；技能 JSON 里出现像素坐标会被校验器直接拒掉。
3. **不用 sleep 表达等待**。等稳定帧、等元素出现；只保留「最小间隔下限」。
4. **事件里不存 base64**，只存路径 + 哈希 + 尺寸；带 schema 版本，只增不删。
5. **单写者**。引擎是唯一执行者；适配层不许兜底自己发。
6. **读不到就不动**。低置信度不是「猜一下」，是不开口；未知页面记事件后退回。
7. **拟真参数全部可配、可一键关**。调试时要能回到「傻快」。

## 目录

```
src/           引擎（Node 24 原生 TypeScript，零构建）
android/       注入器（Java → dex，唯一需要 javac/d8 的部件）
tools/replay/  离线回放与评测（L1/L2）
docs/          调研原稿、架构、协议
test/          离线用例（不需要手机）
```