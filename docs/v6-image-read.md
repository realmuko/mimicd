# 读图（wechat_read_image）排障记录

> 2026-12-13。用户反馈「读图为什么还不生效」。

## 结论：识图后端没坏，是主模型没被提示去调

- 直接测视觉后端（`VisionDescriber`，用 `data/tmp/chat-shot.png`）：
  - 百炼 token-plan / `qwen4-max`：**3.9s，正确说出群名、聊天内容和对比图**；
  - 本机 Ollama / `qwen3-vl:4b-instruct`：**9.7s，也能说清楚**。
- 直接调引擎 `POST /observe/image`（带 PC 的 `hash`/`localId`/`at`）：
  - 返回 `HTTP 200`、`{ok:true,text:"微信群聊截图……"}`；
  - 这一张没找到 PC 缩略图，走了手机路径，耗时 24s。
- 但 12-12/12-13 的运行日志里 **没有任何 `read-image` 事件**，说明主模型从来没调用过
  `wechat_read_image`。

## 根因

`plugin/lib/bridge.js` 的提示词只做了**链接**提示（`wechat_read_link`），没有图片提示。
群友发图时，模型只看到消息文本 `[图片]`，没有“可以调 `wechat_read_image` 看一眼”的引导，
于是就凭 `[图片]` 两个字接话——看起来就是“读图没生效”。

## 改动

1. **提示词加图片引导**：`item.messages` 或 `item.context` 里出现 `[图片]` 时，明确写：

   > 这条里有图片/截图。如果回复要提到图里内容，必须先调用 `wechat_read_image`，别凭「[图片]」两个字猜。
   > `{"chat":"<群名>"}`（which 默认最后一张；想看她/更早那张传 which）

2. **插件自动补 PC 快路径参数**：`wechat_read_image` 执行前从 `/pending` 里找到这条待办的
   最后一张图，把 `localId`/`pcHash`/`at` 一起传给引擎。PC 有缓存缩略图时走本地 jpg（约 2 秒），
   找不到才退回手机截图（十几秒）。模型不需要知道这些内部 id。
3. 工具描述改成「PC 有缓存约 2 秒；找不到才走手机」，避免模型因为“十几秒”不敢调。

## 验证

- `node --test`：562/562（新增「有图片时提示调 wechat_read_image」）；
- `tsc` 通过；
- 引擎/DSH 已重启（12-13 23:42 / 23:44）。

## 还要观察

- 下一次群友发图，待办里应带图片提示，DSH 日志里应出现 `wechat_read_image` 工具调用；
- 如果模型仍不调（只靠提示词不够），下一步可以在 bridge 里做**自动预读**：唤醒前发现最后一条是图，
  先调一次引擎读图，把描述塞进提示词（代价是每次多 2–24 秒，且会占用手机）。

## 2026-12-14：从「按需调用」改成「唤醒前自动预读」

按需调用实测只发生过 1 次（模型经常想不起来），所以改成 bridge 在唤醒前自动做：

1. 待办里最后一条是 `[图片]` 时，bridge 调引擎 `/observe/image`（带 `localId`/`at`/`pcHash`，PC 有缩略图走快路径，找不到才走手机）；
2. 读出来的描述写进 `item.imageNote`，提示词里变成「## 图片内容（引擎已经先看了）」；
3. 读失败写 `item.imageError`，提示词明确说「别猜图里是什么」；
4. 结果按待办缓存，同一张图不重复读；
5. 配置：`bridge.autoReadImage`（默认 true）、`bridge.autoImageTimeoutMs`（默认 45000）。环境变量 `MIMICD_AUTO_IMAGE=off` 可整体关掉。

提示词不再要求模型「必须先调用 wechat_read_image」——图片描述已经直接摆在面前；只有想看她/更早那张时才需要工具。

测试：`plugin/test/auto-image.test.mjs` 两例（自动读 + 失败不猜），全量 **579/579**。
