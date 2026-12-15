# Antigravity CLI（agy）一等公民接入计划

> 状态：设计共识与实施计划已落盘（暂未修改源码）。架构取舍见 `docs/adr/0001-antigravity-cli-adapter.md`。

## Context

`lark-coding-agent-bridge` 当前在 `src/` 与 `web/` 中以 `'claude' | 'codex'` 二元建模。经实测验证，Antigravity CLI（`agy`）已原生具备与现有桥接架构高度契合的 headless 能力：

- **双向流式 NDJSON**：`agy --input-format stream-json --output-format stream-json` 从 stdin 读取 `{"event":"user","message":{"content":"..."}}` 并在关闭 stdin 后完成单轮输出，规避命令行参数转义与长度上限；stdout 按行输出 `init`、`step_update`（`agent_response` 增量 `text_delta`、`tool` 的 `ACTIVE`/`DONE` 及 `tool_info`、`subagent_info`）与终态 `result`（`status`、`response`、`error`、`usage`）。
- **会话恢复与预检**：续聊传 `--conversation <id>`，本地会话数据库位于 `~/.gemini/antigravity-cli/conversations/<id>.db`；登录态可通过 `agy login --status` 校验。
- **权限与模型**：支持 `--mode (plan|accept-edits|auto)`、`--sandbox`、`--dangerously-skip-permissions` 与不落盘的 `--settings '{...}'`；`--model gemini-pro-orchestrator-neon` 搭配 `--settings '{"orchestrator":{"planner":"gemini-4-neon-high","executor":"gemini-4-neon-low"}}'` 可在单次运行中精确覆写 Orchestrator 规划/执行模型而不修改本机 `settings.json`。

与 Claude / Codex 相比需显式适配的差异：
1. 无原生 `--append-system-prompt` 参数，需走 `stdin-prefix`。
2. `stream-json` 不返回 thinking 原文，仅返回 `usage.thinking_tokens`。
3. `--input-format stream-json` 仅允许 `text` block，图片需以本地路径交给 `view_file`。
4. 工具名体系不同于 Claude（如 `write_to_file`、`replace_file_content`、`multi_replace_file_content`、`sed_file`、`notebook_edit`、`view_file`、`run_command`），需兼容工具渲染与**结果卡片**的**写入文件清单**。

## Approach

### 1. 新增 Antigravity 适配器与流式协议翻译 — `src/agent/antigravity/`、`src/agent/index.ts`

- 新增 `src/agent/antigravity/argv.ts`：
  - 构造 `agy` 启动参数：`--input-format stream-json --output-format stream-json`，按 `AccessMode` 映射权限（`read-only` → `--mode plan`；`workspace` → `--mode accept-edits --sandbox`；`full` → `--dangerously-skip-permissions`），按需附加 `--conversation <sessionId>`、`--model <slug>`、`--settings <json>`。
- 新增 `src/agent/antigravity/stream-json.ts`：
  - 将 `init` 翻译为 `system`（携带 `sessionId = conversation_id`、`cwd`、`model`）。
  - 将 `step_update(agent_response)` 的 `text_delta` 翻译为 `text`。
  - 将 `step_update(tool)` 的 `ACTIVE` 翻译为 `tool_use`、`DONE` 翻译为 `tool_result`（读取 `tool_info.parameters` / `output` / `error`），并透传 `subagent_info` 摘要。
  - 将 `result` 翻译为 `final_text`、`usage`（`thinking_tokens` → `reasoningOutputTokens`、`cache_read_tokens` → `cachedInputTokens`）以及 `done` / `error`。
- 新增 `src/agent/antigravity/adapter.ts`：
  - 实现 `AgentAdapter`（`id = 'antigravity'`，`displayName = 'Antigravity CLI'`）。
  - `checkAvailability()`：先校验 `agy --version`，再执行 `agy login --status` 检查登录态，未登录时返回明确诊断。
  - `hasSession(sessionId)`：检查 `~/.gemini/antigravity-cli/conversations/${sessionId}.db` 是否存在。
  - `run(opts)`：注入 `buildLarkChannelEnv(...)`，向 stdin 写入 `{"event":"user","message":{"content": prefixBridgeSystemPrompt(opts.prompt, this.botIdentity)}}\n` 后关闭 stdin；实现与 Claude/Codex 一致的 `stop()` / `destroy()` / `waitForExit()`。
- 在 `src/agent/index.ts` 导出 `AntigravityAdapter`。

### 2. 模型目录、权限、能力声明与系统提示 — `src/agent/`、`src/config/permissions.ts`

- `src/agent/models.ts`：
  - 新增 6 项精简静态清单 `ANTIGRAVITY_MODELS`：
    1. `default` → `跟随默认（沿用本机 agy settings.json）`
    2. `orchestrator-neon-high-low` → `Orchestrator（规划 Neon High + 执行 Neon Low）`
    3. `gemini-4-neon-high` → `Gemini 4 Neon (High)`
    4. `gemini-4-neon-medium` → `Gemini 4 Neon (Medium)`
    5. `gemini-4-carbon-high` → `Gemini 4 Carbon (High)`
    6. `gemini-4-hydrogen-high` → `Gemini 4 Hydrogen (High)`
  - 新增解析辅助函数，将 `orchestrator-neon-high-low` 解析为 `{ model: 'gemini-pro-orchestrator-neon', settings: { orchestrator: { planner: 'gemini-4-neon-high', executor: 'gemini-4-neon-low' } } }`，其余非默认项直接传 `--model <slug>`。
  - `normalizeReasoningEffort` / `resolveReasoningEffort` 对 `'antigravity'` 保持返回默认/`undefined`。
- `src/agent/capability.ts`：新增 `antigravityCapability`（`agentId: 'antigravity'`、`sessionKind: 'antigravity-conversation'`、`promptInjection: 'stdin-prefix'`、`supportsNativeHistory: false`）。
- `src/agent/preflight.ts`：扩展 `LocalAgentId` 支持 `'antigravity'` 及登录态诊断码。
- `src/agent/bridge-system-prompt.ts`：更新「命令和技能」文案，使非 Claude 通道说明覆盖 Codex 与 Antigravity。

### 3. Profile Schema、会话目录与运行时接线 — `src/config/`、`src/session/`、`src/bot/`、`src/runtime/`

- `src/config/profile-schema.ts`、`src/config/profile-store.ts`：
  - 扩展 `AgentKind = 'claude' | 'codex' | 'antigravity'`。
  - 新增可选配置块 `antigravity?: { binaryPath?: string }`。
  - 新建 `antigravity` profile 且未显式指定 `preferences.model` 时，默认设为 `'orchestrator-neon-high-low'`。
- `src/session/catalog.ts`、`src/bot/session-catalog-identity.ts`、`src/bot/run-flow.ts`：
  - 支持 `agentId: 'antigravity'` 的会话存取（复用 `sessionId` 字段承载 `conversation_id`），在续聊前调用 `hasSession` 预检。
- `src/bot/channel.ts`、`src/runtime/agent-runtime.ts`、`src/runtime/profile-discovery.ts`、`src/runtime/profile-runtime.ts`、`src/runtime/run-executor.ts`、`src/runtime/supervisor.ts`：
  - 在 `createRuntimeAgent` 创建 `AntigravityAdapter`。
  - 保持斜杠命令直通仅限 `agentKind === 'claude'`；图片附件走 `<user_input>.attachments` 路径模式。

### 4. 卡片渲染、工具识别与 `/config` 表单 — `src/card/`、`src/commands/`

- `src/card/run-renderer.ts`、`src/card/tool-render.ts`：
  - 识别 `agy` 工具名（`write_to_file`、`replace_file_content`、`multi_replace_file_content`、`sed_file`、`notebook_edit`、`view_file`、`run_command`、`grep_search`、`find_by_name`、`list_dir`），确保**CoT 过程消息**的工具摘要与**结果卡片**的**写入文件清单**正常显示。
- `src/card/config-card.ts`、`src/commands/index.ts`：
  - 为 `antigravity` 展示单「模型」下拉框并隐藏独立的「思考程度」下拉框。

### 5. CLI 与 Web 控制台 — `src/cli/`、`src/ui/`、`web/`

- `src/cli/agent-detection.ts`、`src/cli/profile-bootstrap.ts`、`src/cli/commands/`：
  - 支持探测 `agy`（优先 `LARK_CHANNEL_ANTIGRAVITY_BIN`，其次 PATH 与 `~/.local/bin/agy`），`onboard` 时将解析后的绝对路径写入 `antigravity.binaryPath` 以兼容 `launchd`/守护进程精简 `PATH`。
- `src/ui/api.ts`、`src/ui/fleet.ts`、`src/ui/onboard.ts`、`web/src/lib/types.ts`、`web/src/views/OnboardWizard.tsx`、`web/src/views/ProfileDetail.tsx`、`web/src/views/ProfilesView.tsx`：
  - 全量支持 `antigravity` profile 创建、状态展示与模型选择。

### 6. 测试与文档 — `tests/`、`README.md`、`README.zh.md`

- 单元测试：`argv` 参数与权限映射、`stream-json` 事件翻译（文本/工具/子代理/错误/usage）、`models.ts` 预设解析、`profile-schema` 默认模型、`run-renderer` 识别 `agy` 写入工具。
- 进程测试：`tests/process/antigravity-adapter.test.ts`（mock `agy` 二进制验证 NDJSON stdin/stdout、续聊、停止宽限、`hasSession`、未登录诊断）。
- 更新 `README.md` / `README.zh.md` 补充 Antigravity CLI 接入说明。

## Key Files

| File | Change | Notes |
|------|--------|-------|
| `docs/adr/0001-antigravity-cli-adapter.md` | add | 已落盘：架构取舍 ADR |
| `src/agent/antigravity/adapter.ts` | add | `AntigravityAdapter` 主实现 |
| `src/agent/antigravity/argv.ts` | add | CLI 参数、权限与 `--settings` 构造 |
| `src/agent/antigravity/stream-json.ts` | add | NDJSON 事件翻译器 |
| `src/agent/models.ts` | modify | 6 项精简静态清单与 Orchestrator 预设解析 |
| `src/agent/capability.ts` | modify | 新增 `antigravityCapability` |
| `src/agent/preflight.ts` | modify | 扩展 `LocalAgentId` 与登录态检查 |
| `src/agent/bridge-system-prompt.ts` | modify | 补充 Antigravity 运行约定文案 |
| `src/config/profile-schema.ts` | modify | 扩展 `AgentKind`、`antigravity` 配置块与默认模型 |
| `src/runtime/agent-runtime.ts` | modify | `createRuntimeAgent` 接入 `AntigravityAdapter` |
| `src/bot/run-flow.ts` | modify | `antigravity` 会话恢复与 `hasSession` |
| `src/card/run-renderer.ts` | modify | **写入文件清单**兼容 `agy` 写入工具名 |
| `src/card/tool-render.ts` | modify | 工具展示兼容 `agy` 工具名 |
| `src/card/config-card.ts` | modify | `/config` 单模型下拉框、隐藏 effort |
| `src/cli/agent-detection.ts` | modify | 探测 `agy` 与 `LARK_CHANNEL_ANTIGRAVITY_BIN` |
| `web/src/views/OnboardWizard.tsx` | modify | Web 向导支持创建 `antigravity` profile |
| `web/src/views/ProfileDetail.tsx` | modify | Web 详情页支持展示与切换模型 |
| `tests/process/antigravity-adapter.test.ts` | add | 适配器进程级回归测试 |

## Verification

1. `pnpm typecheck`
2. `pnpm build`
3. `pnpm test`（覆盖 unit / process / integration）
4. 真实 `agy` CLI 冒烟验证：验证 `Orchestrator（规划 Neon High + 执行 Neon Low）`、`--conversation` 续聊、`agy login --status` 预检，以及工具调用与 `usage` 统计。
5. 飞书端真机验收：分别检查运行中的 **CoT 过程消息**、终态**结果卡片**（含**写入文件清单**与用量）、图片附件读取以及 `/config` 模型切换效果。
