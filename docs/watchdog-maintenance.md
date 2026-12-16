# watchdog 与手动重启协调（2026-12-14）

## 问题

watchdog 本来就有，不是缺失。真正的问题是：

- `node tools/dev/ctl.mjs restart` 让引擎退出后，watchdog 在端口空着的 30s 检查里判定“引擎崩溃”，可能抢先重启/和新进程打架；
- watchdog 日志里一串“健康检查失败”，很多发生在我们手动重启的窗口里，看起来像引擎一直崩；
- 原 `mimicd-watchdog` 任务 action 是 `wscript launch-watchdog.vbs`，这次重启 watchdog 时 VBS 没有拉起进程，任务状态卡在 Running；同时只剩一个过期的一次性触发器，开机不会自动跑。

## 改法

1. 新增 `scripts/maintenance.mjs`：
   - `ctl restart` 前写 `data/maintenance.json`：`{ at, until, reason }`，默认 60 秒；
   - watchdog 看到未过期就跳过健康检查/重启，日志写“维护窗口”；
2. watchdog 维护窗口结束时：
   - 立刻查一次健康；
   - 若引擎还没起来，**直接重启**，不再等 3 次失败；
3. 维护窗口 60 秒（不是 3 分钟），避免没有 supervisor 时停机太久；
4. 修 `mimicd-watchdog` 计划任务：
   - action 改为绝对路径 `D:\dafishy\node\node.exe D:\mimicd\scripts\watchdog.mjs`；
   - 触发器：登录时 + 每 5 分钟一次（单实例锁保证不会多只狗）；
   - `launch-watchdog.vbs` 保留（可从 `data/node-path.txt` 读 node 路径），任务不再依赖它。

## 验证

```
15:39:33 维护窗口（ctl restart，剩余 60s），跳过健康检查
15:40:33 维护窗口结束但引擎仍不可用（fetch failed）—— 立即重启
15:40:39 /health ok（run r-20261214-154039-b0cb）
```

手动重启不再被 watchdog 判成崩溃；watchdog 在维护结束后自己兜底拉起。

测试：`test/maintenance.test.mjs` 两例（active/过期自动清、clear），全量 **601/601**。

## DSH / 插件兜底（16:26）

watchdog 现在除了引擎，还会每 5 分钟看一次 `data/bridge-hb.log`：

- 心跳新鲜 → 什么都不做；
- 心跳停 >3 分钟：
  - `DeepSeek Harness.exe` 不在 → `schtasks /run /tn DSHLaunch`；
  - 进程在但插件没心跳 → 只记日志，不自动杀（避免误重启正在运行的会话）。

桥接唤醒待办后会写 `/pending/wake`；过期时没有 wake 记录就记 `engine_gate`（桥接离线），
不再把“没叫醒”算成模型 `model_skip`。
