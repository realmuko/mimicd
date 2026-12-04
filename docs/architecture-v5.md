# v5 · 风格模仿（从群友的聊天素材里学）

> 2026-12-01。结论：不再靠提示词写禁令，改为**把群里真实发生过的「接话」检索出来给模型看**。

## 做法

1. **建语料**：每个群从 PC 历史里抽「前 1–3 句 → 某个群友怎么回」的对照（`buildPairs`）。
   - 只用别人的话当范本（用她自己的旧话只会强化现有毛病）；
   - 回复长度 1–30 字、排除链接/图片/纯数字。
2. **群画像**：回复长度中位数、≤6 字比例、问句比例、句号收尾比例、带笑/草比例、最常出现的短句（`buildProfile`）。
3. **检索**：按当前对话做中文二元组词面检索，挑 4 条最像的实录（`retrieveExamples`）。
4. **注入**：提示词里加一段「这个群真实的接话（学口气、长度、用词，别照抄内容）」——画像 + 实录。
5. **缓存**：每个群 10 分钟重建一次，多读 300 条历史，不增加每拍成本。

## 代码

| 位置 | 作用 |
|---|---|
| `src/context/style-learn.ts` | 抽对照、画像、检索、渲染（纯函数） |
| `src/daemon/autochat.ts` | `#styleLibrary` 缓存 + 每拍检索并挂到 `BrainContext.styleLearn` |
| `src/brain/brain.ts` / `src/daemon/pending.ts` | 透传 |
| `plugin/lib/bridge.js` | 渲染「这个群真实的接话」段 |
| `test/style-learn.test.mjs` | 抽取/检索/画像/渲染 4 个用例 |

## 实测（笔记本真实 prompt）

```
这个群真实的接话（学口气、长度、用词，别照抄内容）
  这个群说话的样子：回复长度中位 9 字，32% 是 6 字以内，问句 8%，句号收尾 8%，带笑/草 2%。
  常听到：那就不奇怪了

  群友是这么接话的（实录，学口气和长度，别照抄内容）：
    「苏打：人防不是有战争… / 我：那更该产权…」→「7000 多买个便宜的，一个租出去四五百两年应该能回本」
    …
```

## PC 本地识图（2026-12-02 加）

微信 4.x 的图片 .dat 是加密的（不是消息 XML 里的 aeskey，AES-ECB/CBC 都解不开），
但**缩略图是明文 jpg**，放在：

```
<xwechat_files>/<账号>/cache/<YYYY-MM>/Message/<md5(会话 id)>/Thumb/<local_id>_<时间>_thumb.jpg
```

文件名里的 local_id 和消息库 Msg_<同 md5> 表的 local_id 一一对应 —— 这就是「缓存 ↔ 聊天内容」的映射。

- `src/pc/image.ts`：`findLocalImage(hash, localId, {at})` 找那张 jpg；
- `tools/daemon.ts` `readImage(chat, which, opts)`：有 `hash+localId` 时先读 PC 缩略图交给本机 qwen3-vl，
  找不到再退回手机链路；
- 引擎 `/observe/image` 接收 `localId/hash/at`；autochat 把批次消息的 localId 带进待办，bridge 自动预读；
- 实测：测试群乙一张截图，PC 路径 **15.2s** 返回（手机要走会话+截图，通常 40–60s）。

限制：只有 PC 已经渲染/缓存过缩略图的图才能走这条路；刚收到还没缓存的会退回手机。

## 下一步

- 用 `tools/eval/reply-eval.mjs` 加一个「v5 实录」变体，和现规则版/角色卡版做两两对比，量化收益；
- 观察一天：`hedge` / `comment-like` 标记比例、回复长度分布、群味。
- 已知限制：词面检索对「同一个意思的不同比喻」召回有限；后面可换 embedding 或让模型挑示例。
## 计划发送（wechat_plan）

模型可以一次给 1–3 条消息（可带 `afterMs` 停顿和 `stickerMood`），由引擎按顺序发出：

```json
{"id":"<待办 id>","messages":[{"text":"先说一句"},{"text":"再补一句","afterMs":1800},{"stickerMood":"无语","afterMs":900}]}
```

- `plugin/index.js`：工具 schema 与注册；
- `plugin/lib/engine.js`：`plan()` → `POST /pending/plan`；
- 只回一句仍用 `wechat_reply_pending`，不想回用 `wechat_skip_pending`。

## 共用账号：我 vs 主人

这个微信号同时被账号本人和引擎使用，PC 库里两者都是 `from=me`。
v5 起引擎把自己发过的文本（`ownReplies`）和 `me` 消息比对：

- 对得上 → 提示词里标「我」；
- 对不上 → 标「主人」。

提示词明确要求：**别把主人做过的事算到自己头上，也别评价自己没做过的事。**

## 积压与防刷屏

- 桥接叫醒前检查待办年龄，超过 10 分钟的直接 skip，不补发停机期间攒下的旧账；
- 回复成功后清空该会话整条欠账队列，避免同一批旧消息被反复叫醒；
- 自己上一条发出后 4 分钟内，非点名消息先不接（`policy.quietAfterOwnMs`）。

## 图片整图解密：现状

- 对应关系已确认：`hardlink.db` 的 `image_hardlink_info_v4`（`md5`/`file_name`/`dir1`/`dir2`）+ `dir2id` → `msg/attach/<dir1>/<dir2>/Img/<file_name>`；
- 文件本身是 V2 `.dat`：15 字节头 + AES-128-ECB + 尾部 XOR(0x50)；
- AES key 在 `Weixin.exe` 内存里、随启动刷新；按现有社区方案（扫描内存 + 图片头 oracle）在微信 4.2 上未命中，识图暂走明文缩略图。

## 视觉识图

`src/brain/vision.ts` 支持本机 ollama（qwen3-vl）、DeepSeek、百炼三种 OpenAI 兼容后端；
PC 缩略图优先（`src/pc/image.ts`），读不到再退回手机截图链路。
