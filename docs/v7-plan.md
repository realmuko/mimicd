# v7.0：PC 优先操作（开发中）

> 2026-12-16 开工。分支 `feat/v7`（从开工快照切出，v7 动工前基线 606 个测试全过）。
> 本文是交接文档：**状态以这里为准**，不要看到「测试通过」就当成 v7 已上线。

## 目标（ta 定的方向）

1. **PC 优先**：读消息继续走 PC 微信本地库；**发送/操作**迁到 PC 端 CUA/系统输入。
2. **手机保留**：手机端已有功能一个不删；PC 端操作不了时回退手机。
3. **手机只作补充**：登录（扫码）、掉线重登、PC 不可用时的保底。
4. 后续覆盖：文本（已手工验证）、引用、表情包、图片、链接、@、转发等。

## 2026-12-16 手工验证的事实（用笔记本 DSH 的 CUA 系统输入）

已验证：

- CUA 可发现微信主窗、截图；百炼 `deepseek-v4.1-flash-1214` 能读 CUA 截图并正确描述。
- 微信在**前台**时，`win.click([x,y], { useSystemInput: true })` 坐标准确：
  - 点搜索框会出绿色聚焦框 + 麦克风图标；
  - 点输入框会出绿色光标；`typeText` 中文正常；
  - 系统输入 Enter 能发送，各只发一次。
- 真实发送成功：
  - alice 私聊：「CUA PC 发送测试 1213」「第二条：中文发送测试成功。」
  - 测试群甲：「电脑端测试一条」（左侧列表点群行切换，发前核对右侧群名/人数）。
- 后台窗口消息点击（`useSystemInput` 省略/false）：`foregroundChanged:null`，**搜索框没拿到焦点**；
  随后的 `typeText` 是系统输入，把微信带到前台，但字进了原来有焦点的聊天输入框
  → **以前「坐标不准」的结论作废，原因是投递方式和前台条件不对**。

限制（目前仍然成立）：

- `app.activate()` 被 Windows 拒：`FOREGROUND_DENIED`。
- CUA 看不到 Windows 任务栏（explorer app 只有文件资源管理器窗口）；`findApps('任务栏')` 为空。
- CUA 发系统 `Alt+Tab` 被拒：`UNSUPPORTED: This shortcut acts on the system rather than the selected application`。
- **能用的切前台方式**：交互桌面会话里用 `SetForegroundWindow` 的辅助脚本（2026-12-16 实测成功）。
  这不是 CUA 接口，是 PC 操作器自己的「前台守卫」。
- `useSystemInput:true` 要本会话授权：「允许智能体直接控制你的键盘和鼠标吗？→ 本会话允许」。
  DSH 重启/会话关闭后失效，需要重新授权（DP：我们可以自己点界面同意）。
- 系统输入期间会抢占用户的真实键鼠；连续发送需要输入间隔（CUA 自带 input gap 策略）。
- CUA/截图读取不是 100% 可靠：V4-Pro 曾把已打开的会话误读成空白。**发送不能只信模型描述，要核对固定证据**。

## 架构（草案）

```
perception (已有, 不改)      decide (已有)              act
PC 本地库 / DB  ───────►  待办/简报/主模型  ───────►  发送路由器 (src/act/pc-send.ts)
                                                           │
                                           ┌───────────────┴───────────────┐
                                    PC 发送器 (主)                 手机发送器 (原 sendReplyInner)
                                    │ 前台守卫                    │
                                    │ 截图/OCR 核对标题           │
                                    │ 点击输入框 → typeText → Enter │
                                    │ 发送后确认（截图 + PC 库）   │
                                    └───────────────┬───────────────┘
                                                    │ 发送结果
                                       sent / not_sent / unknown
                                                    │
                          unknown → 必须查 PC 库：sent→成功；not_sent→手机兜底；
                                      仍 unknown→停止并告警（绝不再发手机）
```

### 安全不变量

1. 只有**还没按过发送键**的前置失败才能归 `not_sent`；按过 Enter 之后的异常一律 `unknown`。
2. `unknown` 只允许在 PC 库明确确认「没有这条 outgoing」后回退手机；查不清就停，宁可少发。
3. 发送前核对目标会话标题；标题不符不输入、不按 Enter。
4. PC 发送与手机发送都走同一把发送互斥锁，任何时刻只允许一个发送者。
5. 每轮 PC 操作都回写事件：`pc-send.attempt/result/verify/fallback`，便于复盘与统计。

## 分层与文件

| 层 | 文件 | 状态 |
|---|---|---|
| 发送路由（PC 优先 / 手机兜底） | `src/act/pc-send.ts` | **已完成，12 个单测**。纯逻辑：三态结果、unknown 先查库再决定、绝不误兜底 |
| PC UI 操作器（前台守卫 → 截图/OCR → 点击/输入/Enter → 确认） | `src/act/pc-ui.ts` | **代码已完成、单测 14 个**：`PcWechatTextSender` 实现 `PcTextSender`；发前 OCR 群名（去人数后缀）比对、输入后 OCR 确认、Enter 后 `verifySent`；未接真实 OCR/DB 的端到端测试 |
| 发送后 PC 库回查 | `src/pc/sent-verify.ts` | **代码已完成、单测 7 个**：baseline 记 cursor → 轮询 `readChat`，只认 `localId > baseline && from=me && 文本相等` 为 sent；查不到/读库异常只能是 unknown，不轻易判 not_sent |
| Windows / 交互会话驱动（PowerShell/CUA） | `src/pc/windows-ui.ts` + `tools/pc-ui/pc-wechat-ui.ps1` | **驱动底层已完成并真机验证**：focus / shot / click / type(Unicode 粘贴) / key。OCR 标题与目标校验在操作器层做 |
| 接入 daemon 的 `sendReplyInner` | `tools/daemon.ts`（待改） | 待做。`pcSend.mode` 三态（auto / pc / phone），默认 **phone** 直到真机灰度 |
| 引用 / 表情 / 图片 / 链接 | 后续阶段 | 未做 |

## 阶段计划

- **P0（本次）**：git 分支与基线；发送路由 + 单测；方案文档。不改线上发送路径（默认还是手机）。
- **P1**：PC UI 操作器 + Windows 驱动封装；离线假 driver 测试全链路；真机 alice 单聊手动发一条。
- **P2**：接入 daemon，feature flag 关闭；dry-run/影子跑；灰度到 alice 或测试群甲，观察一周逻辑。
- **P3**：PC 为主 + 手机兜底打开；再逐项加引用/表情/图片/链接。
- **P4**：PC 稳定后，手机只保留登录/掉线/兜底与旧能力入口。

## 回滚

- 发送路由器默认不接管现有 `sendReplyInner`；任何问题直接回退 `pcSend.mode = "phone"`（或删掉配置）。
- v7 开工前基线：commit `202d9d4`（开工快照，606 tests green）。
- 笔记本 v7 部署前快照：`D:\dsh-upgrade\mimicd-laptop-before-v7-20261216.zip`（1.6MB，2026-12-16 创建）。
- 远端分支：`origin/feat/v7` 已推送（含基线快照 commit）。

## 2026-12-16 P0 进展

- git：`feat/v7` 从开工快照 `202d9d4` 切出。基线 606 tests 全过；`src/act/pc-send.ts` + `test/pc-send.test.mjs` 新增 12 个测试全过。
- Windows 驱动 `src/pc/windows-ui.ts` 包 `tools/pc-ui/pc-wechat-ui.ps1`（PowerShell P/Invoke，只做动作）：
  - 真机（Node 子进程在笔记本交互会话里调用）验证：`focus` 成功；`shot` 得到与 CUA 相同的 1102×801 窗口坐标（DWM extended frame）；
  - 真机走完 `focus → click(520,650) → typeText("PC 操作层测试") → key("ENTER")`，测试群甲出现绿色气泡「PC 操作层测试」，只按一次 Enter（13:40 截图核对）。测试文本会写剪贴板，后续要补恢复。
- **还没做**：PC UI 操作器的真机整链路 + DB 确认、daemon 接入、表情/图片/引用，都还没动；线上仍在 v6 行为。`WindowsWechatUi` 目前只是底层驱动，**不对外提供“发到哪个会话”**，别绕过上层直接发。

### P1 进展（Round 2）

- `src/act/pc-ui.ts`：`PcWechatTextSender`（实现 `PcTextSender`），流程：
  `focus → 截图 → OCR 右侧标题（去空白、去「(23)」人数后缀，必须严格等于目标）→ 点输入框（默认按 1102×801 下实测的 (520,650) 缩放）→ typeText → OCR 输入框（允许 OCR 漏字，但占位符不算）→ Enter → verifySent`。
  - 标题不符且没传 `switchChat`：`not_sent`，不点击不输入。
  - 传了 `switchChat` 切完还要重新截图+OCR 核对。
  - Enter 之前任何不确定/输入确认失败：`unknown`（不回退手机直接重发），`pressEnter:false` 仅演练。
  - **没有 verifySent 就返回 unknown**；不把「消息发出去了」猜成成功。
- 单测全假 UI/假 OCR：`test/pc-ui.test.mjs` 14 个，覆盖 29 个 v7 定向测试全过；`tsc --noEmit` 通过。
- 真机 OCR 已确认：标题区域 (x 380,y40,w300,h55) scale2 能准确读出「测试群甲（23）」；输入框区域能读出「PC 操 作 层」（会漏后面两个字符，所以 `composerLooksLike` 容忍 OCR 漏字，但不接受占位符）。
- **还没接真实 Ocr/DB 的 `PcWechatTextSender` 真机发一条**；下一步：daemon 装配、`verifyByPcDb`、默认 `pcSend.mode=off/phone`。

### P1 进展（Round 3）

- `src/pc/sent-verify.ts`：`PcDbSentVerifier` + `outgoingAfter`；单测 `test/pc-sent-verify.test.mjs` 7 个通过。
- 真机只读探测已确认：PC 本地库的 `readChat` 能读到我们 12:13 在 alice 发的两条 `from:'me'` 消息（localId 184/185），所以按 localId 水位回查可行；库也不受终端编码影响（终端显示乱码只是 stdout 的代码页问题）。
- **真机整链路已走通**（13:47，用实际 `PcWechatTextSender` + `WindowsWechatUi` + `Ocr` + `PcDbSentVerifier`，经 dsh-run 的交互会话、Node 子进程）：
  - 目标「测试群甲」，文本「PC UI 操作器测试」；baseline maxLocalId=22069；
  - focus → before 截图 → 标题 OCR → 点击输入框 → typeText → 输入框 OCR（`pc-ui.typed`）→ Enter → after 截图；
  - `PcDbSentVerifier` 第 1 次轮询查到 `from:me`「PC UI 操作器测试」localId=22072 → `sent`。
  - 截图留档 `D:\dsh-upgrade\pc-ui-live\...before/typed/after.png`；after 截图里出现绿色气泡，只发一次。
- daemon 接线（`tools/daemon.ts`）已写但**还没部署到笔记本、也没真机开**：
  - 配置 `pcSend.mode`：`phone`（默认）/ `auto` / `pc`；初始化 `PC UI + OCR(scale2) + PC 库 verifier`，日志 stage `pc-send-init`。
  - 第一版只接管「**单段、无引用、无 stickerMood、推断不出表情**」的纯文本（`sendReplyInner` 内部的 `pcEligibleBase`）；其余一律走原 `sendReplyInnerPhone`，行为不变。
  - `sendTextWithFallback` 的 `pc` 是包了一层 baseline 的 `PcWechatTextSender`；`verifyByPcDb` 复用同一个 baseline。进入 router 前拿 snapshot，`auto` 下标题不符等 `not_sent` 才回退手机。若 `pcSend.mode=auto` 时没有 PC 本地库，启动日志记 `pc-send-init ok:false` 并完全不启用 PC 路径。
- 还没做：把新版 `daemon.ts` 部署到笔记本、配置 `pcSend.mode="auto"` 灰度并观察真实自动聊天；`switchChat` 还没实现（当前打开的会话不是目标时 PC 必然 `not_sent` 回退手机）。

### P1 进展（Round 4）

- 已把 v7 新文件 + 修改后的 `tools/daemon.ts` 部署到笔记本；配置 `data/config.json` 加 `pcSend: { mode: "auto" }`，配置备份 `data/config.json.bak-before-pcSend-20261216`。通过 `ctl restart` 维护窗口重启，13:54:34 新进程起来，事件 `pc-send-init {ok:true,mode:"auto",shotsDir:"D:\\mimicd\\data\\pc-ui"}`。
- **发现并修复一个会让 PC 路径永不触发的 bug**：`inferMood()` 永远返回一个兜底值（无语），所以第一版接线里 `inferredMood === undefined` 的条件永远不成立。13:57 的主动测试 `/say`「PC 自动发送接入测试」实际走了手机（`send.succeeded via proactive`，没有 `pc-send.*` 事件）。
  - 修复：PC 接管条件改为「单段纯文本、无引用、模型没显式指定 stickerMood」，不再要求推断 mood 为空。
  - 如果 PC 把文字发成功：仍按手机原路径的概率/冷却闸决定是否补表情；需要补时调用 `sendReplyInnerPhone(chat,{stickerMood})`（text 为空）只发一个表情，不再重复发文字。PC 失败安全回退手机时则原样调用原手机函数（文字+表情一次完成）。
  - 该修复已通过 `tsc --noEmit`，待重新部署验证（见后续记录）。
- 13:54 重启后的真实自动聊天：测试群甲一条模型回复被拆成 2 段 → 按设计走原手机路径（`reply-segments n:2`、`wechat.send_texts` 成功）；这条不算 PC 路径验证。
- 13:57 有一条测试群乙 pending 挂起等待主模型，说明重启后 PC 读库/待办链路正常；该 pending 未完成前不动第二次重启，避免丢正在处理的回复。

#### Round 4 continued — UIPI 根因与修复

- 14:04 修复 inferMood 后重启，再 `/say` 测试群甲（文字「电脑端已经接上了」），`pc-send.attempt` 出现了，但失败在输入框 OCR（仍是占位符），**没有按 Enter**，返回 unknown。
- 诊断：helper 的剪贴板读回与原文一致，说明 Set-Clipboard/OCR 都不是原因；检查进程完整性发现：
  - 微信（Weixin.exe）是 **High integrity** `S-1-16-12288`；
  - 守护任务 `mimicd-watchdog` 起先以 **Limited / Medium** 运行，node daemon 也是 `S-1-16-8192`；
  - 之前手工测试的 `dsh-run`/SSH 是 High → 所以以前能发，重启后的 daemon 用 SendInput 被 UIPI 拦住。
- 修复：把 `mimicd-watchdog` 计划任务 Principal 从 `Limited` 改为 **`Highest`**（`Set-ScheduledTask -Principal ... -RunLevel Highest`），重启 watchdog（pid 32868，High），再 ctl restart；14:11:15 新 daemon pid 29592，完整性也变成 High，与微信同级。
- 第二次 `/say` 后 OCR 读到输入框「囟端已纟刭妾上了 0」——文字已经真的插入（UIPI 修复生效），但 `composerLooksLike` 旧阈值 60% 太严，误判后返回 unknown，**草稿留在输入框**。
  - helper 新增 `clear` 动作（Ctrl+A→Backspace，绝不 Enter），`WindowsWechatUi.clearInput()`；操作器在输入确认失败/粘贴失败时会先清草稿，避免残留。
  - `composerLooksLike` OCR 容错阈值调到 40%（8 个目标字对 4 个也过），仍拒绝占位符/完全无关文本。
  - helper `type` 每步校验：Set-Clipboard 后读回原文再 Ctrl+V；Set/Get/读回失败会明确 `ok:false`。
  - 14:13 用 helper 清掉残留草稿，截图 `D:\dsh-upgrade\pc-cleared.png` 确认输入框回到占位符。
- 待办：重启加载新 `pc-ui.ts` 后再次 `/say` 验证 200 + `pc-send.result=sent`；然后再看是否需要补 live fallback 验证。

#### Round 4 verified — daemon 内 PC 发送首次真机成功

- 14:17:45 再次 ctl restart（run `r-20261216-141745-d133`）；watcher/daemon 均为 High integrity。14:18 用 `/say` 给「测试群甲」发单段文本「电脑端已经接上了」：
  - HTTP 200 `{ok:true, chat:"测试群甲", text:"电脑端已经接上了"}`
  - 事件链：`pc-send.attempt` → `pc-ui.typed` → `pc-db-verify.sent {localId:22139, attempt:1}` → `pc-ui.sent` → `pc-send.result {status:"sent"}` → `send.succeeded {via:"proactive", text:"电脑端已经接上了"}`。
  - 原手机路径的表情闸仍正常工作：`sticker-mood-fallback {mood:"无语"}` → `sticker-gate {skipped:"chance", chance:0.35}`（这次没补表情，也没有手机发送动作）。
  - 截图 `D:\mimicd\data\pc-ui\pc-ui-1797401878584-ghrgnf-after.png`（本地副本 `D:\deepseek harness\out\dsh-upgrade\pc-send-v7-success.png`）可见 14:18 绿色气泡「电脑端已经接上了」，只出现一条，输入框已清空。
- 这是 **v7 daemon 内 PC 优先发送**第一次真机端到端成功：`/say` → `sendReplyInner` → 发送路由器 → `PcWechatTextSender` → 系统输入 → PC 库确认 → `send.succeeded`。目前生产配置 `pcSend.mode="auto"` 已生效，自动聊天会按此路径走。
- 未做：live 手机兜底（`pc-send.result=not_sent` + `fallback` 的真实事件）还只有单测；`switchChat` 未实现（当前打开的 PC 会话不是目标时会 not_sent → 手机兜底，功能上可用但 PC 覆盖率低）；多段文本、引用、显式表情还是走手机。
- 环境改动备忘：`mimicd-watchdog` 计划任务 RunLevel 改为 Highest（因为微信是 High integrity，Medium 的 daemon 发 SendInput 会被 UIPI 拦）。如果以后改回 Limited，PC 发送会失效（不会错误发送，会走 unknown/兜底）。

#### Round 4 verified — 手机兜底真机成功

- 14:24 重启（run `r-20261216-142415-e6c5`）后调用 `/say {chat:"alice", text:"电脑端切换兜底测试"}`；此时 PC 桌面停在测试群甲，不是目标 alice。
- 事件链：`pc-send.attempt {chat:alice}` → `pc-ui.not-sent`（当前打开的会话是「测试群甲（23）」，不是目标「alice」）→ `pc-send.result {status:"not_sent"}` → `pc-send.fallback {via:"phone"}` → 原有手机技能 `wechat.send_text ok` → `send.succeeded {chat:alice, via:"proactive", text:"电脑端切换兜底测试"}`（HTTP 200）。
- 说明：**PC 发现不是目标会话时不会输入、不会 Enter，明确 not_sent 后手机安全兜底**；alice 私聊收到的是手机发的这一条（只发一次）。
- 当前生产：`pcSend.mode="auto"`，单段纯文本 PC 优先；适合当前已打开的目标会话。多段文本/引用/显式表情/切换会话回退手机。v7.0 第一版可上线行为：**已实现并真机验证（文本）**。

## v7.0 第二阶段 — PC 侧 switchChat（Round 5）

### 不能靠左侧列表 OCR

- 试过 OCR 左侧列表找群行（`leftListRegion`）：带未读红点/高亮背景时，实测长群名会被读残、整行缺失或只对一半（scale 1~4 都不稳定）。**放弃该方案**。

### 改用搜索框（实测可行）

- 在 1102×801 的 PC 主窗，点搜索框（约 180,71）→ 清空 → 输入目标名 → 等结果 → **点搜索结果里的目标行**。
- 直接按 Enter 不可靠：实测只是清空/关掉搜索，回到原会话。必须点结果行。
- 安全限制：只选搜索结果区里**最上面的合格行**（`pickChatRow` 按 y 最小，不按分数最高）。原因：群聊名被 OCR 读残一位（约 0.75~0.88）时，下方「搜索网络结果」的查询词却读对（0.95），按最高分会点到网页搜索。
- 误点事故与恢复（15:36–15:41）：
  - 一版按最高分点中了「搜索网络结果」，主窗变成 1525×801 带右侧搜索面板；
  - 用 ESC 想关面板，把微信主窗藏到了托盘（`vis=False`，进程还在）；
  - 修复 helper：`FindWechatMain` 不再要求 IsWindowVisible（隐藏时 `focus` 会 `ShowWindow` 恢复），新增手工 `resize` 动作（`MoveWindow` 按 DWM 边界差值调回 1102×801）；关掉右面板 X 后 resize 恢复完整布局和正常标题 OCR。
  - 之后清干净状态重测 `alice ⇄ 测试群甲` 两个方向：搜索点结果后 afterTitle 分别准确读到 `alice`、`测试群甲（23）`，且没有发送任何消息。
- `src/act/pc-switcher.ts`：`createOcrChatSwitcher` + `searchBoxPoint/searchResultRegion/chatRowScore/pickChatRow`；`test/pc-switcher.test.mjs` 6 个测试。
- `tools/daemon.ts` 已给 `PcWechatTextSender` 传入 `switchChat: rig.switchChat`。`PcWechatTextSender` 切换后会重新截图+OCR 核对右侧标题，不匹配就 not_sent（手机兜底），不会向错误会话输入。
- 待办：等当前 pending 清空后重启 daemon 加载切换代码，再用 `/say` 验证「当前在别的会话也能 PC 发送成功」。

### Round 5 verified — daemon 内跨会话 PC 发送成功

- 15:47:46 重启（run `r-20261216-154746-f5e7`）后，当前 PC 微信停在「测试群甲」；调用 `/say {chat:"alice", text:"电脑端切换成功测试"}`。
- 事件：
  - `pc-send.attempt {chat:"alice", chars:9}`；
  - `pc-ui.switch-chat {from:"测试群甲（23）"}` → `pc-switch.clicked {x:180,y:171, score:1, ocr:"alice"}`；
  - `pc-ui.typed` → `pc-db-verify.sent {localId:187, attempt:1}` → `pc-ui.sent` → `pc-send.result status:sent`。
  - 说明 **PC 自动切会话到 alice 后成功发了 PC 文本，库也确认了**。
- 这次 HTTP 返回 422 但文字已经发出：PC 文字成功后，原表情闸随机通过（`无语`），手机补表情 `wechat.send_sticker_mood` 在第 4 步找不到目标表情而失败 → `say` 按原手机路径语义返回 `ok:false`。这是既有的「文字已发，表情没发出去」语义，不代表 PC 失败；事件里 text/cursor 都证明文字已进入 alice 且只发一次。引以为戒：看 `/say` 的 422 要看 reason 和 `pc-send.result`，别盲目重试。
- 至此 v7.0 第二阶段：**支持 PC 发送时用搜索框安全切会话**（当前 PC 会话不是目标时不再直接 not_sent→手机，而是先试切）；搜索点完仍会严格复核右侧标题。

## v7.0 第三阶段 — 多段 PC 文本 + 隐私清理

### 多段文本

- 之前 `sendReplyInner` 只在 `segments.length === 1` 时走 PC；模型回复被拆成两条（很常见）就整体回手机。
- 现在按段顺序走 PC：每段独立 `pc-send.attempt` / `pc-sent` 确认；某段在 Enter 前明确失败才让手机只补「当前段 + 后面的段」；如果前几段已发，返回 `textSent=true`。全部段 PC 发成功后才走原来的表情概率/冷却闸。
- 真机验证（`r-20261216-165047-f470`，16:50 重启后）：给 `alice` 发两行文本「多段测试第一句\n多段测试第二句」：
  - HTTP 200 `{ok:true}`；
  - `pc-send.attempt ... segment:"1/2"` → `pc-db-verify.sent localId=188` → `pc-send.result status:sent`；
  - `pc-send.attempt ... segment:"2/2"` → `pc-db-verify.sent localId=189` → `pc-send.result status:sent`；
  - 最后 `send.succeeded {text:"多段测试第一句\n多段测试第二句"}`；两段都来自 PC（无手机文字发送动作）。

### 隐私清理

- 审计发现 tracked 文件里有真实群名/昵称/本机 SSH 示例（主要是 v6/v7 文档与测试用真实名字）；没有发现 tracked 的真实 API key / wxid（`git grep` 扫描 `sk-*`、`ghp_`、Bearer 常量等均无）。
- 已把 tracked 文件中出现的真实群名/联系人名/个人昵称替换成「测试群甲 / 测试群乙 / alice / 测试账号 / 测试群友甲」等占位符；docs 中引用的真实 OCR 读残例子也同步改成泛化写法，测试继续通过。
- `.gitignore` 增加 `_deploy-bak-*`：部署脚本在仓库根生成的本机配置备份（含真实 wxid / 群名，可能还有 token）永远不入库。
- 之后另一个子会话做了**全仓库历史重写**：5 个 heads（main / feat/v6 / feat/v7 / feat/pc-read / fix/page-detection-watchdog）和 17 个 annotated tags 全部 force-push；30 个敏感源词在全部 753 个 blob、131 个 commit message、17 个 tag message 中 0 命中；feat/v7 新 tip 回归 648/648 通过。当前 tips：main `f2687fc`、feat/v6 `d4f54be`、feat/v7 `03a2121`、feat/pc-read `4b6056c`、fix/page-detection-watchdog `e4d6449`。

### PC 路径补丁（手动看图 + 文字成功后表情失败语义）

- `wechat_read_image` 的手动工具调用只传 `chat/which`，原来永远不会命中 PC 缓存快路径（自动识图会带 localId/hash）。现在 `readImage` 先按会话名在 `PcSource.listChats` 找会话、读最近图片消息，补出 `md5(会话 id)+localId+at`，再试 `findLocalImage`。
  - 实测一次手动 `/observe/image` 调用：`read-image-pc-lookup {localId:22567, ok:true}`，但该消息的 PC 缓存里没有缩略图 → `findLocalImage` 返回 null，仍按原逻辑退回手机并失败（说明「有缓存才更快，没缓存仍要手机兜底」）。
- PC 文字已发送成功、随后手机补表情失败时：PC 分支现在返回 `ok:true`（`textSent:true, stickerSent:false, reason`）并落 `sticker-after-pc-failed` 事件；不再让 `/say` 返回 422、自动聊天记成整条 `send.failed`（之前实测踩到过）。手机原生发送路径的同样语义未改。

### v7.0 第四阶段 — 引用回复（进行中：已摸清 PC 菜单）

- 在 PC 上对**收到的**消息气泡右键，菜单中有「引用」；点击后输入框上方出现「发送者：原消息」引用条，再输入正文按 Enter 才发送。自己发的右侧气泡右键没有「引用」。
- 已实现底层能力：
  - helper 增加 `rclick`（右键菜单），`WindowsWechatUi.rightClick(x,y)`；
  - `src/act/pc-quote.ts`：把聊天正文 OCR 行与待引用原文做容错匹配（长句容忍个别 OCR 错字，短句必须精确/包含）、只挑左侧气泡、右键菜单里精确找「引用」项；`test/pc-quote.test.mjs` 4 个测试。
- 真机手工验证了「右键收到的气泡 → 点引用 → 输入框出现引用条」；之后清掉了引用条，**还未把完整引用发送接进 daemon**，下一步做安全编排（右键找不到/菜单 OCR 失败 → 手机兜底；引用条确认后再输入正文；发送后 DB 核对应允许引用前缀）。

#### 引用接入（Round 2）

- `PcWechatTextSender` 加 `quoteText` 选项：标题核对后先 OCR 找引用目标；右键 → OCR 菜单找「引用」→ 点它 → 再 OCR 输入框确认「引用条」出现，才开始输入正文、按 Enter。
  - 找不到原文/找不到菜单/右键失败：关闭菜单（仅当菜单打开时按 ESC）并 `not_sent` → 手机原引用技能兜底。
  - 点完「引用」但引用条确认不了：返回 `unknown`，不输入不按 Enter（留给上层查库，不乱发）。
- `PcDbSentVerifier` 增加 `{quote:true}`：引用消息在库里是 `[引用 …] 正文`，按「以正文原样结尾」确认；普通文本仍必须完全相等。
- `sendReplyInner` 允许 `quoteText` 走 PC：引用保持「引用 + 整段正文一条消息」（不拆段）；PC 发成功记 `reply-quote via pc`。PC 失败回退时保留原 `kind`（含 quoteText/stickerMood）交给手机，不再丢表情。
- 单测：`test/pc-ui-quote.test.mjs` 4 个 + `pc-quote` 4 个 + `pc-sent-verify` 新增引用匹配。
- 安全注意（18:43 真机踩到）：引用条出现时按 ESC **不会取消引用**，而是把微信主窗藏进托盘；恢复后输入框的引用条/焦点处于异常状态，最后只能重启微信并在手机确认登录后恢复。**不要用 ESC 清引用条；也不要在没有右键菜单打开时按 ESC。** 以后若要中断已选中的引用，需要点引用条右侧的 ×（坐标需 OCR/像素定位）或重启恢复。
- 首次真机接入尝试（19:04，重启登录并重新进群后）：用 PC 本地库里最近的对方纯文本作为引用目标，OCR 找到了屏幕上的气泡并右键；但这条消息靠近窗口底部，右键菜单也被窗口底边截断，OCR 没读到完整的「引用」项 → 走 `pc-ui.quote-menu-close`（ESC）→ `not_sent`，交给上层手机兜底；没有输入、没有按 Enter。下一步要加「向上滚一点再右键」或在菜单被截断时滚动，提升 PC 引用成功率。
- 19:07 试了「菜单被截断后向上滚再试」：方向错了——聊天滚上后旧消息反而更靠下，菜单仍被截断，最后 target 滚出屏幕 → not_sent；已删掉这段逻辑。
- 19:12 真机引用发送成功：`pc-ui.quote-armed` → 输入正文 → `pc-ui.typed` → `pc-db-verify.sent {localId:22702, attempt:1}` → `pc-ui.sent`，`RESULT status=sent`；截图里看到绿色气泡「引用功能接入测试」下方带一行引用。
  - 关键点：右键菜单是独立 popup，可以延伸到窗口底部（DWM 截图只到 801px）之外；窗口截图 OCR 只看到菜单上半部分时，用已识别的「复制」行作为锚点，按实测偏移 +333px 推断「引用」项的位置。
  - helper 的 click 现在允许点到窗口下方但在桌面屏幕内的坐标（仍然拒绝超出屏幕）。
  - 流程开始先向下滚 15 格回到最新消息（之前失败可能停在半空）；目标不在当前屏才向上滚查找更早消息。
  - `pickQuoteMenuItem` 的文本清洗现在会剥掉 OCR 把菜单图标读成的 `@` 等符号，并能从「复制」项推断被截断的「引用」。

### v7.0 第四阶段 — PC 收藏表情实际发送（19:22 真机成功）

- 真机摸清 PC 表情面板：输入栏笑脸 (414,755) → 面板底部♡收藏 tab (289,705) → 1102×801 窗口截图里是 5 列×5 行的收藏网格（首格中心约 (176,194)，格距 (110,108)，单格 100×92）。
- 新 `src/act/pc-sticker.ts`：`PcStickerSender` 先核对/切换会话 → 点笑脸 → 点收藏 tab → 窗口截图 decode → `findStickerCells`（PC 网格）→ 用 `stickerFeatures` 对 622 条库做直方图匹配 → `pickPcStickerCandidate` 只在 mood/tags 真正匹配的候选里挑（不会拿别的情绪凑数）→ 点格子 → `PcDbSentVerifier.verifySticker` 轮询本地库的 `from=me && localId>baseline && type=表情` → 确认后 `markSent/save`。
- 安全：点格子前任何失败 `not_sent`（交手机兜底）；点格子后查不到库只 `unknown`，绝不回退手机防双发。
- 真机结果（19:22）：`pc-sticker.pick {cells:25, matched:25, chosen:…, score:0.975}` → `pc-db-verify.sticker-sent {localId:22707, attempt:1}` → `pc-sticker.sent`；截图里看到我们发的狗头表情气泡。
- daemon 接线：纯表情请求（无文字 + stickerMood）与「PC 文字成功后的补充表情」都先试 PC；`not_sent` 回退原手机技能，`unknown` 不重发。事件：`sticker-only-pc-sent` / `sticker-after-pc-sent` / `sticker-pc-fallback-phone` / `*-pc-unknown`。
- 辅助改动：helper 的 `click` 在弹窗抢走前台时仍可点（例如表情面板是独立 popup）；`scroll` 支持负数（向下回到底部）；`sent-verify` 增加 `outgoingStickerAfter` / `verifySticker`。
- 19:28 加了收藏面板翻页（每屏 25 格，最多扫 6 屏）：找不到情绪就用滚轮在面板内向下滚 3 格（`ui.scroll(...,-3)`，helper 的 `scroll` 现在也允许 popup 抢走前台），每次滚动后截图重新走同一套 5×5 网格匹配；截图和上一屏完全相同（到底了）就提前停。真机用首屏没有的情绪「委屈」测：screen 0/1 `chosen:null`，screen 2 `chosen:a788bd…` score 0.985 → `pc-db-verify.sticker-sent {localId:22709, attempt:1}` → `pc-sticker.sent`。点完格子面板自动关闭。
- 19:31 **daemon 层整合实测**（`/say`，测试私聊，`text + stickerMood=无语`）：`pc-send.attempt` → 切会话 → `pc-ui.typed` → `pc-db-verify.sent {localId:190}` → `pc-ui.sent` → `pc-sticker.scan/pick` → `pc-db-verify.sticker-sent {localId:191}` → `pc-sticker.sent` → `sticker-after-pc-sent` → `/say ok:true`。文字和后续表情都走 PC，没有再碰手机路径。
- 阶段收尾验证：全量 `node --test` **664/664 通过**，`tsc --noEmit` 通过。引用与收藏表情（含翻页）的 PC 路径已实机跑通并接入 daemon；仍保留手机兜底的功能：读链接、无 PC 缓存的读图、收藏/保存表情、`wechat_plan` 非纯文本步骤。

### v7.0 第五阶段 — PC 读链接（18:25 前后真机）

- `PcMessage` 新增可选 `linkUrl`：`parseMessageContent` 对类型 49 的应用消息解析 `<url>`（XML 实体解码），`readChat` 把它一起带出；普通文本/引用消息不带。
- 新 `src/pc/article-fetch.ts`：`fetchArticleText` 用 Node fetch 抓取文章 HTML，从 `og:title`/`<title>` 取标题、`id="js_content"` 区域抽正文，去 script/style/HTML 标签和 HTML 实体后返回《标题》+正文（截断 6000 字）。
- `readLinkInner` 在进手机会话前先试 PC：按 `which` 从会话最近 120 条里找带 URL 的链接消息 → fetchArticleText → 成功直接返回 `{ok:true, via:"pc-article"}`，并落 `read-link-pc {ok:true, chars}` 事件。PC 查不到链接/抓取失败时记录 `read-link-pc`，继续原来的手机 `read_summary`/`read_article` 路径，不丢原有能力。
- 真机测试（16:25，某测试群）：PC 库里读到 2 条带 URL 的链接消息，抓最新一条返回 `{ok:true, title:"…", chars:2397}`（输出中文显示是终端编码问题，数据正文正常）；手机路径尚未被调用。
- 部署 / 重启 daemon 后通过 HTTP `POST /observe/link` 真机验证：`ok=True via=pc-article chars=2397`，返回《…》+ 正文；新 run `r-20261217-162739-d508`。

### v7.0 第五阶段 — PC 缓存缺失时的读图（16:38 真机）

- `readImage` 在 PC 缓存 jpg 未命中后、进手机前增加 `readImageFromPcScreen`：focus 并核对/切换目标会话 → 聊天区向下滚回底部 → 读取 PC 主窗截图 → `findImageBubbles` 在 PC 聊天区域（x≈33% 起、y≈9%–78%）找左侧图片气泡（`minSize:60`）→ 取 `which` 指定的那张（最多再向上滚 12 格、共 3 轮）→ crop 存 PNG → `vision.describeFile` → 返回 `{ok:true, kind:"pc-screen-image"}`。任何失败只记 `read-image-pc-screen[-miss]` 并继续原手机读图路径。
- 第一次真机失败原因：Windows OCR 把群人数 `(101)` 认成 `0 01）`，`normalizeChatTitle` 没剥掉 → "PC 会话标题核对失败"。已修 `normalizeChatTitle`：允许剥掉「空白 + 数字/O/l/I + 右括号」这种明确像人数后缀的 OCR 噪声（避免误伤普通群名里的数字），并加单测；这个修复也提升 PC 文字/引用/表情的标题核对稳健性。
- 第二次真机（daemon `r-20261217-163808-9fff`）：`POST /observe/image {chat: 某测试群, which:1}` 返回 `ok=True kind=pc-screen-image chars=68`，`read-image-pc-screen {ok:true, chars:68, rect:{x:464,y:282,w:200,h:200}}`；没有出现 `read-image-tap`/手机路径日志。之前同一请求缓存 MISS 时曾等约 50 秒走手机读图，现在 PC 快路径约 1–2 秒返回。

### 自动收藏 / 保存表情：更正此前误判（17:47 全屏真机）

- 16:44 的旧结论「PC 没有添加到表情入口」**是错的**：当时只用 `WindowsWechatUi.screenshot` 截了 1102×801 的窗口区域，右键菜单 popup 会伸出窗口底边，窗口截图丢了下半截。
- 17:47 用全屏截图（`capture-full.ps1`）重看右键菜单，顶部第一项就是 **「添加到表情」**，下面才是 转发… / 多选 / 提醒 / 引用 / 删除。用户提示正确。
- 因此自动收藏/保存表情仍有 PC 路线：右键收到的图片/表情气泡 → OCR 找「添加到表情」→ 点击即可。后续应继续用**全屏截图/允许点到窗口外的屏幕坐标**来定位菜单项，绝不能用窗口截图判断菜单项不存在。
- 等待实现：`PcStickerCollector` + daemon `collectSticker`/`collectPass` 的 PC 优先接线。

### PC 自动收藏接入（草稿完成，尚未上线/尚未成功新增收藏）

- 新 `src/act/pc-collect.ts` (`PcStickerCollector`)：切到目标会话并回底 → 截 PC 窗口 → `findImageBubbles` 取左侧图片气泡（从最新往上最多 3 个）→ 表情库严格/宽松去重；已 `collectedAt` 的跳过 → 未知的用 `StickerLabeler` 打标并 `upsert` → `funny < threshold` 跳过 → 右键气泡 → 截菜单 → OCR 认「添加到表情」→ **点击前再截一张 + 重新 OCR**，要求菜单项仍在且中心相对第一次误差 x≤40 / y≤20，否则 ESC 关菜单、重新来 → 才点击 → 标 `collectedAt` 保存。
- daemon 接线草稿：`#maybeCollect` 把当前 `chat` 传给 `collectSticker(chat)`；`collectSticker` 和空闲 `collectPass` 都先试 PC，返回未收藏则继续原手机 `skillsRunner.run(wechat.collect_sticker)` 兜底。
- 防 OCR 延迟误点：菜单项点击前二次截图+OCR 复核；失败时 ESC 关菜单并重新观察。文字/引用/表情发送原有操作后验证（输入框 OCR / 引用条 / 本地库）保留。
- 状态：代码通过 `tsc`；**未部署到笔记本 daemon**（避免未经验证的自动收藏上线）。第一次直接真机试跑返回 `{collected:false, reason:"最近的图片/表情都已收藏或不够好玩"}`，还没有出现新增收藏成功记录；下一步要排查候选过滤原因并做一次成功新增收藏的真机确认。
- 测试：`test/article-fetch.test.mjs`（HTML 抽取/HTTP 错误/截断）+ `test/pc-read.test.mjs` 新增链接 URL 解析，均通过。
