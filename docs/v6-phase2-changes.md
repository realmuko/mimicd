# v6 Phase 2 变更清单与灰度方案

> 分支：`feat/v6`（台机 `D:\mimicd`）· 日期：2026-12-10
> 对应计划：`docs/v6-plan.md` 的 Phase 2「群体记忆」。
> 目标：每 15 分钟 / 话题切换时，用模型把群里这一段收成一张便签——当前话题、参与人、
> 答应过的事、还没答的问题、群里的梗、人物卡——注入简报当背景；**不改发言频率**（那是 Phase 1）。

## 1. 改动概要

| # | 改动 | 说明 |
|---|------|------|
| 1 | 新增 `src/memory/group.ts` | 群体记忆的数据结构、模型整理函数、紧凑渲染、按会话存取 |
| 2 | 触发 | `AutoChatConfig.groupMemory`：`refreshMs`（默认 15 分钟）或话题指纹变化时整理；同一会话单飞，fire-and-forget 不阻塞 tick |
| 3 | 整理内容 | 当前话题/一句话摘要、参与人、承诺（谁答应什么）、待答问题、梗（原文 + 意思）、人物卡（是谁/常聊/说话特点）；条数与长度都有硬顶 |
| 4 | 存储 | `data/memory/groups/<可读前缀>-<hash>.json`，一份会话一个文件；坏文件当没有 |
| 5 | 注入 | `BrainContext.groupMemory` → `PendingItem.groupMemory` → 桥接提示词新增「## 这个群的近况（引擎整理的记忆，参考用，别逐条复述）」 |
| 6 | 接口 | 兼容 OpenAI 的 `/chat/completions`；默认沿用 `memory.llm` 的配置，缺省百炼 qwen；想用**本机 qwen** 就配 Ollama 的 `http://127.0.0.1:11434/v1` + `qwen2.5:7b` |
| 7 | 开关 | **默认关**（`groupMemory.enabled=false`）；打开只影响提示词，不改叫醒频率；关掉后提示词里不会出现这一段 |

和现有 `memory/store.ts` 的分工：

- `store.ts`：长期事实（带原话校验）+ 话题线，逐条抽，只收明确自述/约定；
- `group.ts`：这个群**现在**的样子（便签），给简报当背景，不追求逐字准确，也不进事实层。

## 2. 怎么用（笔记本）

在 `data/config.json` 的 `autochat` 里：

```json
"groupMemory": {
  "enabled": true,
  "refreshMs": 900000,
  "onTopicSwitch": true,
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "qwen2.5:7b",
  "timeoutMs": 20000
}
```

- 用百炼/其他云模型：把 `baseUrl` 换成对应 OpenAI 兼容地址，`apiKey` 填 `sk-...`
  （或沿用 `memory.llm.apiKeyFile` / 环境变量 `DASHSCOPE_API_KEY`）；
- 不填 `dir` 时默认 `data/memory/groups`；
- 打开后，**下一次简报**会开始带「这个群的近况」；第一次整理成功前不会带。

## 3. 新增 / 修改文件

新增：

- `src/memory/group.ts` — 结构 + `summarizeGroup()` + `renderGroupMemory()` + `GroupMemoryStore` + `shouldRefreshGroupMemory()`
- `test/group-memory.test.mjs` — 6 例（解析/失败/渲染/刷新判断/存取/注入简报）
- 本文档

修改：

- `src/daemon/autochat.ts` — `groupMemory` 配置与缺省值；`#maybeGroupMemory()` / `#groupMemoryText()`；PC/OCR 两条 tick 路径接入；注入 `BrainContext`
- `src/brain/brain.ts` — `BrainContext.groupMemory`
- `src/daemon/pending.ts` — `PendingItem.groupMemory` 透传
- `plugin/lib/bridge.js` — 提示词增加「这个群的近况」段
- `config.example.json` — `autochat.groupMemory` 示例（默认关）

## 4. 验证

```bash
npx tsc --noEmit     # 通过
node --test          # 见下
```

- Phase 1 完成时基线：535/535。
- 本次新增 6 例，全量 **541/541**（以最终跑数为准）。
- 覆盖：模型 JSON 解析与上限、失败/坏 JSON/空消息降级、渲染长度、刷新判断、存取往返、PC tick 注入 + PendingQueue 透传。

### 实机试用（2026-12-10，按本机模型）

- 本机 Ollama 当前只有 `qwen3-vl:4b-instruct`（3.1GB，实际显存 3.3GB），就用它跑文本整理；
- `node tools/dev/group-memory-try.mjs --chat 测试群甲 --model qwen3-vl:4b-instruct`
  用 PC 库真实消息试跑：首次 18.6s（含加载），热 8.1s；输出主题「项目地狱」、4 条梗、4 张人物卡，
  参与人/人物卡已排除「我」；
- 打开后 20:03:33 生成第一份 `data/memory/groups/测试群甲-*.json`，
  事件 `note stage=group-memory`。
- 这个工具只读、不写群记忆、不发消息，换模型/调 prompt 时可先用它看效果。

## 5. 灰度方案（先测试群甲）

1. 台机 `npx tsc --noEmit` + `node --test` 全绿；
2. 同步到笔记本：`src/memory/group.ts`、`src/daemon/autochat.ts`、`src/brain/brain.ts`、
   `src/daemon/pending.ts`、`plugin/lib/bridge.js`（插件是 `D:\mimicd\plugin` 的 junction，
   写完文件后重启 DSH 才加载新提示词）；
3. 确认本机 qwen 可用：`curl http://127.0.0.1:11434/v1/models`（或换成云模型地址）；
4. 只给测试群甲开（白名单只留它），配置见上，`node tools/dev/ctl.mjs restart`；
5. 观察：
   - 事件流出现 `note stage=group-memory`（带 topic / cards / memes 计数）；
   - `data/memory/groups/` 下出现对应会话的 JSON，`updatedAt` 每 15 分钟或换话题时更新；
   - 下一份简报的提示词里出现「## 这个群的近况」；主模型不会逐条复述（不行再收紧这段提示；
   - 群里叫醒频率不变（Phase 1 的 `briefing-wait` 应照旧）。
6. 回滚：`"enabled": false` + `ctl restart`；文件留着，不影响聊天。

## 6. 没做的（后续）

- 梗库/人物卡目前只进简报，没有独立面板与「按人检索」；
- 人物卡还没有与 `people.json`（头像认人）打通；
- 承诺/待答问题还没有做「T+时间提醒」与 outcome 打分（依赖 Phase 0.5）；
- 评测（Phase 4）还没接。

## 7. 建议提交信息

```
feat(v6-p2): 群体记忆——每 15 分钟/换话题整理一次，注入简报

- src/memory/group.ts: 话题/参与人/承诺/待答/梗/人物卡，JSON 校验 + 硬顶 + 本地存取
- autochat: groupMemory 配置（默认关）；到点或话题指纹变化时异步整理，不阻塞 tick
- BrainContext/PendingItem/bridge: 简报新增「这个群的近况」段
- test: 6 例（解析/降级/渲染/刷新/存取/注入）
```