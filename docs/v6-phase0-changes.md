# v6 Phase 0 变更清单与灰度方案

> 分支：`feat/v6`（台机 `D:\mimicd`）· 日期：2026-12-10
> 对应计划：`docs/v6-plan.md` 的 Phase 0（数据层），按用户指定的四步落地：
> 建 `src/db/`、加迁移、双写 `messages/replies/silences`、用 DB 重写去重与最近消息查询。

## 1. 做了什么

| # | 内容 | 说明 |
|---|------|------|
| 1 | 新增 `src/db/` | `openDb()` / `openDbReadOnly()` / `MimicdDb`；单文件 `data/mimicd.db`；WAL；`busy_timeout`；只读打开带 `query_only` |
| 2 | 迁移机制 | `src/db/migrations.ts`：`PRAGMA user_version` 线性升级，每版一段 SQL + 事务，失败回滚；当前 `version=1` |
| 3 | 表结构 | 按计划 0.2：`chats / messages / people / topics / memories / decisions / replies / silences / outcomes / feedback / search_cache` + `messages_fts`（FTS5 trigram，中文可搜）+ 同步触发器 |
| 4 | 双写 messages | `World.ingest` 里：新增消息、发言快照认回的老消息都写库；命中的只 `UPDATE last_seen_at`（续去重窗口）；写库失败静默降级，不打断 tick |
| 5 | 去重改读 DB | 去重池 `World.#dedupePool`：开库后查 `messages`（窗口内最近 `history=40` 条）；重启后内存 `seen` 为空也能认出历史消息；首次开库会把 JSON 里还在窗口内的 `seen` 补写进库 |
| 6 | 最近消息改读 DB | `World.context()` 直接查 `messages` 最近 N 条（消息时间升序）；`/pending/reply` 的 `latestOtherMessageId` 自动受益 |
| 7 | 水位改读 DB | `World.watermark()` = max(JSON `watermarkAt`, `MAX(messages.at)`）；`#tickPc` 改用它，重启不回退（计划 0.3） |
| 8 | 双写 replies | `World.markReplied()` 统一落 `replies`（`msg_id/text/sticker/sent_at/result`）；自动回、交接 `/pending/reply`、`/pending/plan` 三条发送路径都覆盖 |
| 9 | 双写 silences | `World.addSilence()`：引擎层拒绝写 `stage=engine_gate`（同一话题/冷场/发言占比/消息太旧/冷却/合并窗口/…），模型 skip 写 `stage=model_skip`（`/pending/skip`、`/pending/plan` 的 `speak:false`）。id 按「会话+阶段+原因+触发消息+5 分钟桶」哈希，4 秒一拍也不会刷爆 |
| 10 | 装配与运维 | `tools/daemon.ts`：`config.db.enabled` / `--db` / `--no-db` / `--db-file`；启动自动迁移；每小时清 90 天前原文、每天 `VACUUM INTO` 一份到 `data/backup/`；退出时 WAL checkpoint |
| 11 | 观测 | `/health` 新增 `db` 段（版本/行数；没开=`disabled`，打开失败=`error`）；`tools/dev/db-check.mjs` 只读对账工具 |
| 12 | 测试 | `test/db.test.mjs`（9 例）、`test/db-world.test.mjs`（7 例）、`test/server.test.mjs` +1 例交接双写 |

## 2. 新增 / 修改文件

新增：

- `src/db/index.ts` — 对外入口（引擎写 / 工具只读）
- `src/db/store.ts` — `MimicdDb`：messages/replies/silences/chats 读写、备份、保留期清理
- `src/db/migrations.ts` — 版本化 DDL（FTS5 + 触发器在这里）
- `tools/dev/db-check.mjs` — 只读对账（JSON `seen` 是否都能在 DB 找到、24h replies/silences 计数）
- `test/db.test.mjs`、`test/db-world.test.mjs`
- 本文档

修改：

- `src/world/state.ts` — 新增 `WorldDbPort`/`WorldOptions.db`；`ingest` 去重池与双写；`context()`、`watermark()`、`markReplied()`、`addSilence()`、`messageCount()`；`patch()` 镜像 `chats`
- `src/daemon/autochat.ts` — `#silence()`；OCR/PC 两条分支的拒绝点、旧账门、话题门、冷场门接沉默日志；PC 水位改用 `world.watermark()`
- `src/daemon/server.ts` — `/pending/skip` 与 `/pending/plan(speak:false)` 写 `model_skip`；交接 reply/plan 回写 replies 带 `sticker/result`；`/health` 报 `db`
- `tools/daemon.ts` — 开库/迁移/降级、维护任务、`/health` 注入、退出 checkpoint
- `config.example.json` — `db` 段（默认 `enabled:false`）
- `test/server.test.mjs` — 交接双写用例

## 3. 开关与兼容性

- **默认关**：不配 `db.enabled`、不加 `--db` 时，`World` 没有 DB 端口，行为与 v5 逐字一致（原有 511 例全绿）。
- 开库失败（磁盘/权限/SQLite 版本）只落一条 `db-open error` 事件并退回 JSON，引擎照常启动。
- 单一写者：引擎可写；`openDbReadOnly()` 给工具/脚本，DBeaver 之类请只读打开。
- JSON 仍是行为真源：冷却、欠账队列、话题、注意力预算、记忆都在 JSON；DB 只镜像消息/回复/沉默，并接管「去重池 / 最近消息 / 水位」三处读。
- `messages` 比计划多两列：`sender_name`（PC 库暂时拿不到 wxid）、`last_seen_at`（去重窗口续期）；其余与计划 0.2 一致。

## 4. 验证结果

```bash
npx tsc --noEmit        # 通过
node --test             # 见下（全绿）
```

- 基线：511 例全绿（改动前实测）。
- 本次：511 + 17 = **528 例**（DB 9 + World×DB 7 + 交接双写 1）。
- 覆盖点：迁移幂等、WAL、唯一约束去重、重启后去重、`context` 走 DB、`watermark` 不回退、`replies`/`silences` 双写与幂等、只读拒写、90 天清理、`VACUUM INTO` 备份。

## 5. 灰度方案（先测试群甲）

### 5.1 上线前（台机）

1. `npx tsc --noEmit` + `node --test` 全绿（已满足）。
2. 把改动同步到笔记本（`_tools/sshrun.py put`），**先不要改配置**，只更新代码；`node tools/dev/ctl.mjs restart` 后确认 `/health` 里 `db: {ok:false, disabled:true}` —— 默认关，行为与 v5 相同。
3. 确认 `data/config.json` 的 `policy.whitelist` 只有测试群甲（灰度期只让这一个群产生流量）。

### 5.2 第一天：测试群甲开双写

1. 笔记本 `data/config.json` 加：

   ```json
   "db": { "enabled": true, "retentionDays": 90 }
   ```

2. `node tools/dev/ctl.mjs restart`，看三处：
   - 启动日志：`[db] .../data/mimicd.db 已打开（user_version=1，journal=wal）`；
   - `/health`：`db.ok=true`，`stats.messages` 随聊天增长；
   - 事件流：没有 `db-open error` / `db-maintain error`。
3. 观察 24h：
   - 同一批消息不再被重复回（对比改前事件流里 `message.seen` 的重复率）；
   - 重启引擎一次（`ctl restart`），确认**没有**把整屏历史当新消息回一遍（这是本次最主要的行为修复）；
   - `/health` 的 `db.stats.silences` 每天有增长，且 `engine_gate` 与 `model_skip` 两类都能出现（验收项 3）。

### 5.3 24h 对账（验收项 1）

```bash
node tools/dev/db-check.mjs --limit 100
```

- 期望：`对账通过`；每个会话 `missingInDb=0`；
- 若有缺：先看 `db-open`/`db-maintain` 事件与磁盘空间，**不要**删库重来（先备份 `data/mimicd.db*` 再回滚开关）。

### 5.4 重启演练（验收项 2）

1. `node tools/dev/ctl.mjs restart`；
2. 等 2–3 拍，确认事件流里没有「刚回过的同一句话又被判成新消息」；
3. `db-check` 再跑一次，`missingInDb` 仍为 0；
4. 观察 48h 无重复回复、无漏消息后，再考虑把白名单扩到第二个群。

### 5.5 回滚

- **软回滚（首选）**：`"db": { "enabled": false }` → `ctl restart`。引擎立刻回到纯 JSON 行为；`data/mimicd.db` 留着，下次再开继续用（不丢已镜像数据）。
- **硬回滚**：软回滚后若仍异常，`git checkout` 回 `5777963`（Phase 0 前最后一个提交）并重启。
- 任何情况下先备份 `data/mimicd.db`、`data/mimicd.db-wal`、`data/mimicd.db-shm`；不要在引擎运行时直接拷这三个文件（WAL 下用 `db-check` 或停引擎后拷）。

## 6. 明确没做的（Phase 0 剩余）

- **0.4 的 outcome 回填**：`silences.outcome` 字段与 `setSilenceOutcome()` 已就绪，但 T+5/10 分钟的自动判定（`right / wrong_missed / unknown`）还没接调度。
- **0.5 零人工反馈**：`outcomes` / `feedback` 表已建，采集与自审（fabricated/forced/boring）未实现。
- **0.3 的额度**：限频仍读 JSON `chat.replies`，`recentReplies()` 已可用，等灰度稳定后再切。
- **FTS 检索**：`messages_fts` 已随写入同步，还没接到 `recall` / 风格检索（Phase 2 用）。
- 以上都不影响本次「双写 + 去重/最近消息读 DB」独立上线与回滚。

## 7. 建议提交信息

```
feat(v6-p0): SQLite 数据层 + messages/replies/silences 双写，去重/最近消息改读 DB

- src/db/: openDb/openDbReadOnly/MimicdDb + user_version 迁移（WAL，FTS5）
- World: 双写 messages；去重池、context、水位改读 DB；markReplied/addSilence 落库
- autochat/server: engine_gate 与 model_skip 沉默日志；交接路径 replies 带表情/结果
- daemon: db 开关默认关、启动迁移、每日备份与 90 天清理、/health db 段
- tools/dev/db-check.mjs: 只读对账
- test: db 9 例 + World×DB 7 例 + 交接双写 1 例
```