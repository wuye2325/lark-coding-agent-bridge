# Antigravity CLI（agy）Phase 2 增强实施计划

> 状态：经 `/grill-with-docs #28` 对齐完成（暂未修改源码）。架构取舍见 `docs/adr/0001-antigravity-cli-adapter.md`，对应 Issue `#28`（承接 `#19`，已于 `90b1b6e` 完成本机上线与真机验收）。

## Context

`#19` 已完成 `AntigravityAdapter`（per-run `agy acp`）首期落地并在线上验证通过。本机 `agy 1.6.4` 真机探查确认了 Phase 2 三项能力的真实数据结构与约束：

1. **子代理派发与磁盘日志**：`invoke_subagent` 返回 JSON 回执，含 `conversationId` 与 `logAbsoluteUri`（指向 `brain/<conversationId>/.system_generated/logs/transcript.jsonl`）；子代理 `transcript.jsonl` 由 `SYSTEM_MESSAGE`、`PLANNER_RESPONSE`（含 `tool_calls` 或终态文本）、`GENERIC`（工具返回）构成，结束时常伴有 `send_message` 或无 `tool_calls` 的 `PLANNER_RESPONSE`。
2. **顶层会话摘要数据库**：`<app data>/conversation_summaries.db`（WAL 模式）含 `conversation_summaries` 表，关键字段为 `conversation_id`、`title`、`preview`、`step_count`、`last_modified_time`、`workspace_uris`（JSON 数组 `file://...`）、`parent_conversation_id`、`nesting_depth`、`non_top_level`、`killed`；本机 Node 26 内置 `node:sqlite`（`DatabaseSync`），系统同时存在 `/usr/sbin/sqlite3`，而仓库 `package.json` `engines.node >= 20.12.0` 且无原生 SQLite npm 依赖。
3. **账号配额接口**：`AGY_CLI_DISABLE_AUTO_UPDATE=true agy usage --json` 返回 `command.data.groups[].buckets[]`（含 `window`、`remaining_fraction`、`reset_time`）及制表符 `response` 文本，但单次调用耗时约 **7.2 秒**，不适合在 `/status` 中同步阻塞。

已锁定的关键产品与架构决策（Q1–Q7）：
- **范围**：三项能力在 `#28` 内一次全部落地，实施时按模块拆分清晰提交。
- **子代理展示**：带角色前缀的扁平工具事件进入 **CoT 过程消息**，不转发子代理 thinking 原文；子代理活动刷新**无进展超时**心跳，成功写盘路径汇总进结果卡片**写入文件清单**（去重）。
- **`/resume` 会话范围与读取**：列出当前工作区全部顶层有效 `agy` 会话（含本机终端会话），恢复外部会话时自动补注 `BRIDGE_SYSTEM_PROMPT`；只读查询优先 `node:sqlite`，旧版 Node 降级 `sqlite3 -readonly -json`，零新增原生依赖。
- **账号配额入口与权限**：`/usage` 列入 `ADMIN_COMMANDS`（仅 owner/管理员可用，群聊对齐 `/doctor` 改私信送达）；`/doctor` 异步附带配额摘要；`/status` 仅在私聊且命中 5 分钟内存缓存时附带一行摘要（绝不阻塞、群聊不透出）；运行遇限流/配额错误时附带 `/usage` 核查提示。

## Approach

### 模块 1：`invoke_subagent` 子代理日志增量追踪 — `src/agent/antigravity/`

- **新增 `src/agent/antigravity/subagent-tracker.ts`**：
  - 从 `invoke_subagent` 的 `rawInput`（`Role` / `TypeName`）与 `rawOutput`（JSON `conversationId`、`logAbsoluteUri`，兼容缺少 `logAbsoluteUri` 时按 `resolveAntigravityDataDirs()` 推导路径）登记待追踪子代理。
  - **增量文件读取器（遵循 PM-463）**：维护 `(filePath -> { byteOffset, partialLine, lastAccessedAt })` 偏移状态，每次轮询仅读取 `byteOffset` 之后的新增字节（仅当文件截断 `stat.size < byteOffset` 时重置为 0）；超过缓存容量上限时按 **LRU 逐条淘汰**，并在文件已删除时立即移除条目，**严禁调用整表 `clear()`**。
  - **事件翻译**：
    - `PLANNER_RESPONSE.tool_calls` → 产出带角色前缀的 `tool_use`（如 `[子代理·<Role>] <toolName>`，ID 带子代理隔离前缀防冲突）。
    - 后续匹配的 `GENERIC` → 产出 `tool_result`（抽取 `write_file`/`edit_file` 等成功写盘路径写入 `writtenFiles`）。
    - 忽略子代理 `thinking` 字段，防止并行子代理刷爆主 **CoT 过程消息**。
    - 遇到无 `tool_calls` 的 `PLANNER_RESPONSE` 终态或向父会话调用 `send_message` 后标记该子代理已完成并停止继续追踪（最终 drain 后回收）。
- **更新 `src/agent/antigravity/acp-protocol.ts` 与 `src/agent/antigravity/acp-run.ts`**：
  - 接线 `SubagentTracker`：仅在本轮实际派发了子代理后按需启动轮询定时器（如每 1000ms 轮询一次）；主运行结束、停止或清理时立即 `clearInterval` 并做最后一次 drain。
  - 子代理产出的 `tool_use` / `tool_result` 走与主代理相同的事件流，自动复用 `RunExecutor` 的 `isProgressEvent`（刷新**无进展超时**）、`cot.ts`（兼容 `showToolCalls` 与 CoT 简略/详细模式）以及 `run-renderer.ts` 的 `writtenFilesFromState`（自动去重）。

### 模块 2：基于 `conversation_summaries.db` 补齐 `agy` 原生 `/resume` — `src/session/`、`src/agent/capability.ts`、`src/commands/index.ts`

- **新增 `src/session/antigravity-history.ts`**：
  - 导出 `listAntigravitySessionHistory(opts)`：扫描 `resolveAntigravityDataDirs()` 下的 `conversation_summaries.db`。
  - SQLite 只读访问策略：
    1. 优先动态 `import('node:sqlite')` 并以 `{ readOnly: true }` 打开数据库执行参数化只读查询；
    2. 当前 Node 版本不支持 `node:sqlite` 时自动降级 `sqlite3 -readonly -json <db> <sql>`；
    3. 两者均不可用或 DB 文件缺失时记录 `warn` 日志并安全降级返回 `[]`。
  - 查询过滤条件：`parent_conversation_id = '' AND nesting_depth = 0 AND non_top_level = 0 AND killed = 0 AND step_count > 0`，按 `last_modified_time DESC` 排序。
  - 匹配逻辑：解析 `workspace_uris` JSON 数组，将 `file://` URI 转为本地路径并做 `realpath` 规范化匹配当前 `cwd`；仅保留对应 `conversations/<conversation_id>.db` 实际存在的记录。
  - 返回标准化条目：`{ sessionId, title, preview, stepCount, updatedAtMs }`（多数据目录按 `sessionId` 去重取较新 `updatedAtMs`）。
- **更新 `src/agent/capability.ts`**：
  - 将 `antigravityCapability.supportsNativeHistory` 改为 `true`。
- **更新 `src/commands/index.ts`**：
  - 移除 `handleResume` 与 `applyResume` 对 `antigravity` 的暂不支持拦截。
  - 新增 `listAntigravityResumeHistory(ctx, cwd, limit)`，复用 `issueResumeCandidate(identity, { sessionId })` 与 `resumeCard(cwd, entries)`（明细展示 `Antigravity · N 步` 与相对时间）。
  - `applyResume` 对 `agentId === 'antigravity'` 调用 `ctx.sessionCatalog.upsertActive({ scopeId, agentId: 'antigravity', cwdRealpath, policyFingerprint, sessionId })`，刻意不写入 `systemPromptHash`（确保恢复外部终端会话后首轮自动补注 `BRIDGE_SYSTEM_PROMPT`），也不写入 Claude 历史 `sessions.json`。

### 模块 3：`agy usage` 账号配额诊断与 `/usage` 命令 — `src/agent/antigravity-usage.ts`、`src/commands/index.ts`、`src/card/templates.ts`

- **新增 `src/agent/antigravity-usage.ts`**：
  - 执行 `agy usage --json`（统一注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，超时上限 15 秒）；优先解析 `command.data.groups[].buckets[]`，字段缺失时兜底解析 `response` 或纯文本 TSV 行。
  - 维护进程内 **5 分钟 TTL** 缓存：
    - `getCachedAntigravityUsage()`：同步、零阻塞，供 `/status` 私聊读取；
    - `fetchAntigravityUsage(opts)`：异步刷新并更新缓存，供 `/usage` 与 `/doctor` 调用。
  - 提供中文摘要格式化函数，展示各模型组的 5 小时 / 周剩余百分比与重置时间（如相对/本地时间）。
- **更新 `src/commands/index.ts` 与 `src/card/templates.ts`**：
  - 新增 `/usage` 命令并加入 `ADMIN_COMMANDS`（仅 owner/管理员可用）：
    - Antigravity profile 实时查询并返回**账号配额（account quota）**摘要；群聊对齐 `/doctor` 就地回执「分析结果将私信发给你」并私信发送给操作者。
    - Claude / Codex profile 返回清晰说明（暂仅 Antigravity CLI 支持）。
  - `/doctor`：对 Antigravity profile 异步调用 `fetchAntigravityUsage` 并在诊断报告中附带配额摘要（失败时降级展示失败原因，不阻断 echo check）。
  - `/status`：对 Antigravity profile 且 `chatMode === 'p2p'`，仅在 `getCachedAntigravityUsage()` 命中 5 分钟缓存时于状态卡附带一行配额摘要（零阻塞；群聊不透出）。
  - `helpCard`：为 Antigravity 补充 `/usage` 与 `/resume` 说明。
- **更新 `src/agent/antigravity/acp-protocol.ts` / `acp-run.ts`**：
  - 识别限流/配额类错误（`429`、`RESOURCE_EXHAUSTED`、`quota`、`rate limit`）时，在用户可见错误提示末尾附加：`可发送 /usage 查看账号剩余配额与重置时间。`

## Verification

1. **单元与集成测试**：
   - `tests/unit/agent/antigravity-subagent-tracker.test.ts`：覆盖 `invoke_subagent` 回执解析、增量字节偏移读取、文件截断重置、**LRU 逐条淘汰不整表清空（PM-463）**、文件缺失清理、忽略子代理 `thinking`、`writtenFiles` 提取、以及终态停止追踪。
   - `tests/unit/session/antigravity-history.test.ts`：用临时 SQLite DB 验证顶层/子代理/`non_top_level`/`killed`/`step_count=0` 过滤、`workspace_uris` `realpath` 匹配、缺少 `.db` 文件过滤、`node:sqlite` 与 `sqlite3` CLI 降级路径。
   - `tests/unit/agent/antigravity-usage.test.ts`：覆盖 `agy usage --json` 结构化解析、TSV 兜底解析、5 分钟缓存 TTL 与过期行为、超时/非零退出码降级。
   - 命令集成测试：覆盖 `/resume` 原生候选与外部会话恢复（不写 `systemPromptHash` 与 `sessions.json`）、`/usage` `ADMIN_COMMANDS` 鉴权与群聊私信脱敏、`/status` 私聊命中缓存展示 / 群聊不展示且零阻塞、限流错误附带 `/usage` 提示。
2. **静态与构建校验**：
   - `git diff --check`、`pnpm typecheck`、`pnpm build` 及受影响测试集全部通过。
3. **本机 `agy 1.6.4` 真机冒烟（`deploy-bridge` 上线后）**：
   - 触发一次 `invoke_subagent` 任务，核验 CoT 过程消息出现 `[子代理·...]` 实时工具步骤；
   - 私聊发送 `/resume`，确认能列出当前工作区历史顶层会话（含本机终端会话）并成功切换续聊；
   - 发送 `/usage`、`/doctor`、`/status` 验证配额摘要与 5 分钟缓存表现（群聊确认不透出配额）。
