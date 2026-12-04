# v4 架构：PC 读文本，手机只负责发

> 2026-11-28 · 对应 `src/pc/`、`src/daemon/autochat.ts`（`#tickPc` / `#tickOcr`）
> 一句话：**「谁说了什么」从 PC 微信的本地库直接读结构化文本；手机上的截图 OCR 退成兜底，只负责出事时顶上。**

---

## 1. 为什么换（v3 的账）

v3 的主感知是「手机截图 + Windows OCR」。它真的跑起来了，但天花板很清楚：

| v3 的痛 | 根因 | 真机表现 |
|---|---|---|
| 昵称小字读丢 | 群昵称字号小、和消息抢行 | 自己发的表情被安到别人头上，模型回了句「行 我闭嘴」 |
| 长气泡串行 | OCR 按行、不带气泡边界 | 「一句话被拆成两条」喂给模型 |
| 一条链接 30–55s | 要进会话、找卡片、点开、滚到顶、等摘要 | 期间设备被独占，新一轮只能让路 |
| 设备只有一把锁 | 单窗口物理约束 | 多群有消息时只能轮流，一小时 6 条上限 |

桌面版微信把同一份聊天记录落在自己的 WCDB（SQLCipher 4）库里：
一条消息就是一行，发送者、时间、类型、引用关系全是**字段**。
所以 v4.0 把「看」这件事整个搬过去 —— 不猜，直接读。

---

## 2. 三个部件（变了一个）

```
┌──────────────────── PC 微信（同一账号，登录着就行） ────────────────────┐
│  <数据根>\xwechat_files\<wxid>_xxxx\db_storage\             │
│    session\session.db     会话列表 / 未读 / 最后一条                  │
│    message\message_0.db   Msg_<md5(username)> 消息表（+WAL）         │
│    contact\contact.db     备注名 / 群名 / 昵称                        │
└───────────────────────────┬─────────────────────────────────────────┘
                            │ 只读：密钥 → 逐页解密 → 镜像 → SQL
┌───────────────────────────▼─────────────── 引擎 mimicd ─────────────┐
│  v4 主感知  src/pc/：发现目录 → 取密钥 → 解密+合 WAL → 读会话/消息    │
│  v3 兜底   截图 + Windows OCR（PC 不可用时整轮退回，不丢消息）        │
│  世界/策略 与 v3 同一套：World.ingest → policy.decide                 │
│  发送      仍然走手机：进会话 → 核对标题 → 打字 → 发送 → 校验         │
│  事件      data/events/<day>/run-*.jsonl（每条都记 source: pc|ocr）   │
└───────────────────────────┬─────────────────────────────────────────┘
                            │ HTTP 127.0.0.1:65480
┌───────────────────────────▼─────────── DSH 插件 dsh-mimicd-wechat ───┐
│  bridge 轮询 /pending → 叫醒会话；/health 里能看到 source=pc|ocr      │
└──────────────────────────────────────────────────────────────────────┘
```

为什么**发**不也搬去 PC：手机那条链（`send_text` / `send_sticker_mood`）已经把
「进错会话、发没发出去、表情面板没关」这些坑都趟平了，还带标题核对与发送校验。
v4.0 先只换「读」，把风险集中在数据源一处；发送等读稳定了再谈。

---

## 3. 一条入站消息（v4）

```
每拍（引擎 `--interval`，建议 15s；PC 读库本身是毫秒级，不用等稳定帧）
  ├─ pc.health()  ── 不 ok ──▶ 退回 v3 OCR 整轮（截图→扫列表→…），事件记 pc-unavailable
  │                             连续失败到阈值就冷却 30s 再试，避免每拍都卡在失败上
  └─ ok
      ├─ listChats(30)   SessionTable 按 sort_timestamp 倒序（未读、最后一条、时间都有了）
      ├─ 挑一个          白名单 + 未读优先；欠着的（unsent）优先补
      ├─ readChat(30)    Msg_<md5> 尾部 30 条，real_sender_id → Name2Id → 昵称
      │                  local_type 低 32 位判类型；WCDB_CT=4 走 zstd 解压
      ├─ World.ingest    y = local_id（稳定单调）→ 同一条消息跨轮 id 不变
      ├─ policy.decide   静默/冷却/限频/群聊 judge —— 与 v3 完全同一套硬规则
      ├─ 要回            handoff 挂待办 / brain 直接想一句
      └─ sendReply       手机发送（exclusive 设备锁）→ markReplied → cooldown → 落事件
```

与 v3 的差别只有**看**这一段：不进会话、不截图、不 OCR、不滑屏补昵称。
读一屏从「5–15s + 一把设备锁」变成「毫秒级 + 不占设备」。

---

## 4. 数据源怎么做（`src/pc/`）

### 4.1 找目录（`discover.ts`）
- 读 `%APPDATA%\Tencent\xwechat\config\*.ini`（一行路径，UTF-8/GBK 都可能）；
- 枚举 `<根>\xwechat_files\*\db_storage`，按最近文件时间选活跃账号；
- 允许 `pc.dataDir` 手动覆盖。**微信 4.x 迁移过数据后，`Documents` 只是回退**，不能只认默认路径。

### 4.2 取密钥（`keys.ts`）
- 微信 4.1.10+ 不再把 `x'<key><salt>'` 明文放内存，改用 `com.Tencent.WCDB.Config.Cipher`
  配置对象（XOR 过）。按「锚点 → 节点 → config 对象 → blob」的偏移链把 blob 解出来，
  再拿每个库第 1 页的 HMAC 逐个验证 —— **只认验证通过的**。
- 本机已在微信 **4.2.0.53** 上验证：22/22 个库通过（扫描 1189MB，7.1s）。
- 密钥按 `db_storage` + 各库 salt 指纹缓存；salt 变了（换账号/升级）自动重抓。
- 抓取实现是只读内存扫描（外部 hunter，`MIMICD_PC_VENDOR` / `MIMICD_PYTHON` 可覆盖路径），
  不注入、不改微信文件。

### 4.2b 账号必须对得上（`expectAccount`）
PC 微信登着哪个号，读到的就是哪个号的聊天。**登错号 = 读别人的聊天记录**，
白名单里同名的群会把话回到自己手机里。所以 `pc.expectAccount` 填手机那个 wxid，
对不上时 `health().ok=false`、整轮退回 OCR，理由写进事件 —— 宁可不读，不读错人。

### 4.3 解密（`decrypt.ts`）
- SQLCipher 4：页 4096、AES-256-CBC、HMAC-SHA512；**reserve 80**（数据后 16 字节 IV + 尾部 64 字节 HMAC），
  第 1 页头部 16 字节是 salt，解密后换成标准 `SQLite format 3\0`。
- 必须合 `-wal`：只接受同代 salt、校验和连续、止于最后一个 commit 帧的页；否则最新消息永远缺失。
- 镜像到 `data/pc-cache/`，源 db 或 wal 的 mtime/size 变了才重解（先写 `.tmp` 再 rename）。

### 4.4 读（`read.ts`）
| 要什么 | 从哪读 |
|---|---|
| 会话列表 / 未读 / 最后一条 | `session.db` · `SessionTable`（`last_timestamp` 是秒，输出毫秒） |
| 显示名 | `contact.db`：私聊优先备注名，群聊取群名 |
| 群成员昵称 | `Name2Id`（rowid → wxid）+ `contact` |
| 消息 | `Msg_<md5(username)>`，按 `local_id` 取尾部 N 条 |
| 谁发的 | `real_sender_id` → Name2Id → wxid；等于自己 wxid 就是 `me` |
| 正文 | `message_content`；`WCDB_CT_message_content=4` 时先 zstd 解压；群聊剥 `wxid:\n` 前缀 |
| 引用回复 | `<refermsg><content>` 是被引原文、`<displayname>` 是引用人 → `[引用 谁：原文] 我的回复` |
| 类型 | `local_type` 低 32 位：1 文本 / 3 图片 / 34 语音 / 43 视频 / 47 表情 / 49 应用（高 32 位分子类型：链接/引用/小程序/转账…） |

非文本消息给模型看的是占位标签（`[图片]` / `[表情]` / `[链接] 标题`），和 v3 的
`[表情]`/`[图片]` 约定一致，提示词不用改。

---

## 5. 回退与一致性

- **回退**：`pc.health()` 不 ok（微信没登录 / 密钥失效 / 库读不到 / 解密超时）→ 这一轮退回 v3 OCR；
  `mode:"pc"` 时不许回退，直接报错（调试用）。连续失败到 `fallbackAfter` 后 PC 冷却 30s，期间直接走 OCR。
- **去重跨来源**：World 的 `seen` 是同一份。PC 先读到、OCR 后读到同一句 → 多重集按
  `(from, sender, 文本)` 抵扣，不会当新消息再回一次；`y` 在 PC 侧用 `local_id`、OCR 侧用屏幕坐标，
  id 不同但文本匹配能兜住。
- **必须不漏**：`unsent` 队列、补发窗口、30 分钟过期策略原样保留 —— 换了数据源不等于可以丢消息。
- **节奏跟着源走**：这一拍用的是 PC → 下一拍等 `pc.pollMs`（默认 4s）；退回 OCR → 回到 `--interval`（20s）。
  PC 读库 25–80ms，没道理还等 20s；但 OCR 一次 tick 真要占设备 6–8s，节奏不能动。
- **同一会话只挂一条待办**：4s 一拍时，合并窗口到点会反复判「要回」；不判重的话同一批消息一分钟能挂四五条，
  主模型被反复叫醒问同一件事。handoff 现在先看 `pending.list()` 里有没有该会话的 open 待办，有就复用。

---

## 6. 配置与运行

`data/config.json`：

```json
{
  "pc": {
    "mode": "auto",
    "expectAccount": "wxid_xxxxxxxxxxxx",
    "pollMs": 4000,
    "staleMs": 5000,
    "fallbackAfter": 3
  }
}
```

| 字段 | 说明 |
|---|---|
| `mode` | `auto` = PC 优先、失败退回 OCR；`pc` = 只走 PC；`ocr` = 只走 v3 |
| `expectAccount` | 手机那个微信号；PC 登的不是它就整轮退回 OCR（**生产必填**） |
| `dataDir` | 可选，手动指定 `db_storage` |
| `keysFile` / `cacheDir` | 密钥缓存、解密镜像目录（默认都在 `data/` 下） |
| `fallbackAfter` | 连续失败几次切回 OCR |

```bash
node tools/daemon.ts --adb "<adb>" --interval 15   # 引擎
curl -s 127.0.0.1:65480/health                     # source: {active:"pc", pc:{ok:true,...}}
node --test                                        # 离线自测
```

---

## 7. 已知限制（诚实清单）

1. **只读不写**：v4.0 不往微信库里写、不注入进程；发送还是手机。PC 库只是感知。
2. **PC 微信必须登录同一账号**：手机和 PC 同时在线才能读到「手机上收到的消息」（微信会同步）。
   只登录一台时，另一台的库是旧的。
3. **密钥随版本变**：偏移链按 4.1.11+ profile 写，4.2.0.53 实测可用；再往后升级可能失效，
   失效时 health 会说不 ok 并自动退回 OCR（不会瞎回）。
4. **解密有成本**：首轮全量解密 message 库约 3–8s（1GB 级），之后按 mtime 复用。
5. **读不到的东西**：图片/视频/语音只有占位标签（媒体本体不解），引用/小程序只解出标题；
   朋友圈、视频号内容不在 message 库。
6. **发送仍是 v3 的节奏**：一次回复要进会话 + 打字 + 校验，和 OCR 路径一样慢；
   v4 省的是「读」，不是「发」。
7. **服务号/公众号会话没有消息表**：SessionTable 里有未读、message 库里没有它的 `Msg_` 表，
   v4 会标 `readable=false` 并让位（读空一次后 60s 内不再选它），不会卡住群聊。
8. **登录账号必须和手机一致**：台机开发时 PC 登的是 `wxid_xxxxxxxxxxxx`，手机是另一个号，
   `expectAccount` 一配就整轮退回 OCR —— 这是故意的，不能拿别人的聊天记录去回话。
9. **PC 分支不自动收藏表情**：收藏要进会话长按那条气泡，PC 分支没进过会话（OCR 路径照旧）。
10. **解密镜像占磁盘**：`data/pc-cache` 约为库大小（本机 846MB），可随时删，下一拍会重建。

---

## 8. 本机实测（2026-11-28，台机 DESKTOP-ATOEOHR）

| 环节 | 结果 |
|---|---|
| 微信版本 | 4.2.0.53（Weixin.exe，数据目录 `<数据根>`，由 `%APPDATA%\Tencent\xwechat\config\*.ini` 指向） |
| 取密钥 | 只读扫描主进程 1189MB，`Config.Cipher` 22/22 库通过 HMAC，7.1s |
| 解密 | 4 个库 880MB 首轮 5.4s；无变化 4ms；只有 message_1 变时 1.5s |
| 读会话 | `listChats(30)` 约 96ms（首次解析分片），`readChat(12)` 约 12ms |
| 内容正确性 | 群昵称、`from=me/other`、zstd 压缩文本、`[图片]`/`[表情]`/`[引用]`/`[文章]` 占位、WAL 里刚到的那条都对 |
| 集成冒烟 | `node tools/dev/pc-e2e.mjs`：真实库 → AutoChat PC 分支 → decide → 干跑记账（`source:"pc"`） |
| 离线自测 | `node --test` 480 用例全绿；`npx tsc --noEmit` 通过 |

### 笔记本 本机（真正跑手机的那台，2026-11-28 12:00 上线）

| 环节 | 结果 |
|---|---|
| 环境 | 微信 4.2.0.53，数据目录 `D:\xwechat_files`（ini 指向 `D:\`），PC 登录账号 `wxid_xxxxxxxxxxxx`（与手机一致） |
| 取密钥 | 首次 hunter 自动找到 PATH 里的 python（也可用 `MIMICD_PYTHON` 指定），22/22 库通过 |
| 解密 | 首轮 `decryptMs=503`；之后无变化 1ms |
| 上线 | `/control restart` → supervisor 拉起新进程，日志 `[tick] source=pc` |
| 读 | `listChats` + `readChat(30)` 每轮 **21–84ms**（v3 同任务是 6–8s，差两个数量级） |
| 真发 | 群「某某群」8 条 → 合并窗口 → 挂待办 → 主模型回一句 → `send.succeeded via:handoff`，待办清空 |
| 稳定 | 连续 5 分钟 tick 全部 `source=pc`，无一次退回 OCR |
| 自测 | `node --test` 480 全绿（笔记本本机跑） |

### 分支 `feat/pc-read`（2026-11-28 下午）：把「快」和「准」落到链路上

PC 读库是毫秒级，v4.0 上线时却还按 OCR 的 20s 一拍跑；另外引用消息只留「[引用]」两个字。
这条分支只动 PC 侧，OCR 路径一行没改：

| 增强 | 之前 | 现在 |
|---|---|---|
| tick 节奏 | 固定 20s（跟 OCR 一样） | PC 可用 → 4s（`pc.pollMs`）；退回 OCR 仍 20s |
| 引用消息 | `[引用]` | `[引用 动力牛子：妈个鸡隔壁在抽烟] 一起抽`（谁 + 原文 + 我的回复） |
| 待办判重 | 4s 一拍会把同一批消息挂 4 条待办、反复叫醒主模型 | 同会话已有 open 待办就复用，一次只问一遍 |

实测（笔记本，12:19–12:24）：
- 日志一排 `[tick] source=pc ... (25–69ms)`，间隔 4.0s；
- 群里一条引用消息进来 → 4s 内进世界 → 主模型看到完整引用 → `send.succeeded`；
- 之前 5 分钟出现 4 条重复待办的问题消失（重启后观察 pending 队列只有一条、处理完即清空）。

---

## 9. 部署到「跑手机的那台机器」

1. **同一个微信账号在 PC 登录**。手机 + PC 同时在线，手机收到的消息才会同步进 PC 的本地库；
   只登一头时，另一头的库是旧的。
2. 微信「设置 → 文件管理」确认数据保存位置；引擎会从 ini + `xwechat_files\*\db_storage` 自己发现。
3. `pc.expectAccount` 填手机上那个 **wxid**（账号目录名去掉 `_xxxx` 后缀，例如
   `wxid_xxxxxxxxxxxx_abcd` → `wxid_xxxxxxxxxxxx`）。
4. 取密钥要外部 hunter（`vendor/wechat4-db-decrypt` 的只读内存扫描）：
   默认用本机 Python；路径不对时设 `MIMICD_PYTHON` / `MIMICD_PC_VENDOR`。
5. 首次启动会抓密钥 + 建解密镜像（几秒）；之后看 `curl 127.0.0.1:65480/health` 的
   `source.pc.ok / account / decryptMs`。
6. 换账号或微信升级后：salt 变会自动重抓；仍不 ok 就删 `data/pc-keys.json` 再启动。
7. 微信升级到「偏移链换了」的版本时：health 会如实报不 ok，整轮退回 OCR —— 不会瞎回。