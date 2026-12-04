# 更新日志

## v5.0.0 — 2026-12-04

从「把规则写进提示词」转向「把群里真实接话给模型看」，并把识别、记忆、计划、发送链路补齐。

### 新增

- **风格模仿（v5）**：每个群从历史里抽「前几句 → 群友怎么接」的实录，做群画像（长度分布、问句比例、口头禅），按当前对话检索 4 条注入提示词（`src/context/style-learn.ts`）。
- **群常用语**：从真实消息统计群内高频词/梗，作为可选项注入（`src/context/slang.ts`）。
- **人设注入**：`data/style/人设.md`（支持 `人设.<群名>.md`）作为确定事实注入桥接提示词，不再靠猜。
- **注意力三档**：must（@ / 引用 / 叫名字 / 私聊）/ may（交模型判断）/ skip（预算用完），1/16 衰减 + 休息回合（`src/policy/attention.ts`）。
- **合并窗口与防抖**：群里一句话拆几条发的，先攒再答；PC 反复重读同一批不再无限等待（`src/policy/debounce.ts`）。
- **计划发送**：`wechat_plan` 工具，一次给 1–3 条（可带停顿/表情），引擎按计划发（`plugin/lib/engine.js`、`plugin/index.js`）。
- **视觉识图**：本机 qwen3-vl / 可选 ollama、deepseek、百炼后端（`src/brain/vision.ts`）。
- **PC 本地读消息**：SQLCipher 解密 + WAL 合并，零 OCR（`src/pc/`）。
- **PC 缩略图识图**：消息 `localId` ↔ 缓存缩略图文件名对应，直接读明文 jpg，比手机链路快一个量级（`src/pc/image.ts`）。
- **图片硬链接映射**：`hardlink.db` 的 `image_hardlink_info_v4` + `dir2id` 把消息 `md5` 映射到 `msg/attach/<dir1>/<dir2>/Img/<file_name>`，为整图解密做准备（`docs/architecture-v5.md`）。

### 改进

- 桥接提示词：只有引擎自己发过的消息标「我」，账号本人打的字标「主人」，避免把主人做过的事算到机器人头上。
- 桥接提示词：补回「反应不是点评」「不懂先搜」「别十句一个开头」「群友按昵称叫」。
- 群聊默认不再强制 @（`groupStrategy: judge`），有自然话头就接。
- 发送前先唤醒手机屏幕，避免息屏导致待办卡在「已认领」。
- 回复成功后清空整个会话欠账，避免旧消息被反复补发；积压超过 10 分钟的待办直接跳过。

### 修复

- 桥接缺少 `node:fs` / `node:path` 导入导致心跳、兜底静默失效。
- 入站消息去重、旧消息不翻账、PC 重读同一批时的无限等待。
- 表情：发完等几帧再校验，避免把刚发出的贴纸判成没发；同一张表情不重复刷。
- 敏感词导致模型 400 时不再无限重试。

### 文档

- `docs/architecture-v5.md`：v5 设计与 PC 识图链路。
- `docs/architecture-v4.md`、`docs/architecture-v4.2.md`、`docs/interaction-v4.1.md`：v4 至 v4.2 的架构与交互记录。
- `docs/pc-qr-login-runbook.md`：PC 微信掉登录后的重新扫码登录流程。

## v4.x

- v4.0：消息读取从手机截图 OCR 切到 PC 本地库（SQLCipher 解密），手机截图保留兜底。
- v4.1：注意力三档、主动搭话、知识边界。
- v4.2：持久化 `topic`/`wantToSay`，会话对齐，表情库哈希匹配。
