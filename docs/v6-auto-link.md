# v6.1 链接/文章自动预读

和图片自动预读同一套思路：不再等模型想起来调 `wechat_read_link`。

- 待办里最后一条是 `[链接]` / `[文章]` 时，bridge 唤醒前调引擎 `/observe/link`；
- 读回标题 + 正文，写进 `item.linkNote`，提示词变成「## 链接内容（引擎已经先读了）」；
- 失败写 `item.linkError`，提示词明确说「别猜文章内容」；
- 同一待办缓存，不重复打开；
- 如果这个待办已经自动读过图片，就不再读链接，避免一次唤醒拖太久；
- 配置：`bridge.autoReadLink`（默认 true）、`bridge.autoLinkTimeoutMs`（默认 60000）；
  环境变量 `MIMICD_AUTO_LINK=off` 可关。

测试：`plugin/test/auto-image.test.mjs` 增加链接成功/失败两例，全量 **584/584**。
