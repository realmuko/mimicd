# 群会话自动换新（2026-12-17）

## 症状

某个群的 PC 消息源、mimicd daemon 和桥接心跳都正常，`wake ok` 也一直成功，但群里连续很久没有回复。`/pending` 里该群的待办一直过期，然后新消息又生成下一条。

## 原因

桥接唤醒的 DSH 会话在模型请求阶段一直失败：`turn/end.reason.error.code = INVALID_REQUEST / CONTEXT_WINDOW_EXCEEDED`。模型从未产出回复，自然不会调用回话工具。DSH 会话日志里能直接读到这些 `turn/end`；之前桥接只看见 `wake ok`，没有检查会话是否真的在正常完成 turn，也没有自动换会话。

## 修复（plugin/lib/bridge.js + plugin/index.js）

- 桥接在每轮轮询前（最多每 15 秒一次）检查各群映射的会话日志尾部（只读 256KB 压缩帧，不解整个 18MB 文件）。
- `sessionErrorStreak()` 统计最近连续几个 `turn/end` 是 `INVALID_REQUEST` / `CONTEXT_WINDOW_EXCEEDED`；连续 **≥2** 才判定会话坏了。临时 5xx、限流、正常完成 turn 不触发，避免误换。
- 判定坏掉后，通过 DSH 宿主注入的 `ctx.sessionController.create({cwd, agentPreset})` **正式新建**一个干净会话（沿用旧会话的 cwd/preset；不是手工复制会话日志）。
- 把所有指向旧会话的 `chatSessions` 映射（以及默认 `sessionId`，如果旧会话就是默认会话）切到新 id，并写回插件配置和 `session-overrides.json`。
- 同一轮里对受影响的、还开着的待办清掉 seen 记录，立即用新会话再唤醒一次，不用等它过期。
- 日志：`会话自动换新：<old> → <new>`。插件加载时若 `sessionController` 尚未注入，第一次检查会失败，下一轮自动重试。

## 验证

- 2026-12-17 16:09 重启笔记本上的 DSH 宿主加载新插件；16:10:10 桥接检测到某测试群旧会话连续模型请求被拒，自动新建并切换到 `session-7abf2268-…`，重新唤醒当时开着的待办。
- 旧会话内容保留不动，便于事后排查；新会话正常调用回话。
- 16:10:59 mimicd 记录 `send.succeeded`（该群，via handoff）。首条发送时 PC 前台切换失败过一次，自动走手机兜底成功，消息没丢。
- 插件测试：`node --test plugin/test/*.test.mjs` 75/75 通过（含新增 `sessionErrorStreak` 单测）。
