# Antigravity CLI（agy）一等公民接入计划

> 状态：经 `agy 1.6.4` 真机实测确认后修订完成（暂未修改源码）。架构取舍见 `docs/adr/0001-antigravity-cli-adapter.md`，对应主需求 `#19`，Phase 2 延伸项见 `#28`。

## Context

`lark-coding-agent-bridge` 当前在 `src/` 与 `web/` 中以 `'claude' | 'codex'` 二元建模，且已在 ADR 0002 中将 Codex 全量切换为 per-run stdio JSON-RPC（`codex app-server`）。经 `agy 1.6.4` 真机实测验证，Antigravity CLI 的原生 ACP 服务（`agy acp`，stdio JSON-RPC 2.0）与现有桥接架构高度契合：

- **统一 stdio JSON-RPC 协议**：`agy acp` 通过 `initialize` → `session/new|resume` → `session/set_mode` / `session/set_config_option` → `session/prompt` 驱动单轮对话；原生支持运行中再次 `session/prompt` 实时插话（steer）与 `session/cancel` 停止；关闭 stdin 后约 600ms 干净退出（`code=0`）。
- **原生系统提示与思考原文**：`initialize` 宣告 `agentCapabilities._meta.antigravity.systemPrompt.append === true`，首轮 `session/new` 与跨进程 `session/resume` 均生效；流式通知原生推送 `agent_thought_chunk`（thinking 原文）、`agent_message_chunk`、`tool_call` / `tool_call_update` 与 `usage_update`（`used`、`size`、`turnUsage`）。
- **原生双下拉模型与思考程度**：`agy models`（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）返回账号实际可用的全部 `<id>\t<label>` 条目，按模型族折叠后与 ACP `configOptions` 的 `model`（如 `gemini-4-neon`、`gemini-pro-orchestrator-neon`、`claude-opus-5-5`）和 `thought_level`（`low`/`medium`/`high`/`xhigh`，Orchestrator 无独立思考程度）100% 一一对应。
- **原生多模态与权限映射**：`promptCapabilities` 原生支持 `image`、`audio`、`embeddedContext`；权限三档对应 `full`（`--dangerously-skip-permissions`）、`workspace`（`--sandbox` + `mode: "accept-edits"`）、`read-only`（`mode: "plan"`）。

借鉴 `yetone/alma` 生产实践并经实测确认的关键避坑点：
1. **二进制探测防撞 IDE shim**：排除 `PATH` 上 Antigravity IDE 同名 `agy` bash 启动脚本（含 `ELECTRON_RUN_AS_NODE` 或 `\bcli\.js\b`），仅接受原生可执行文件（Mach-O / ELF / PE `MZ`）或 `exec <abs-native-binary>` 的 Homebrew cask wrapper。
2. **探针禁自动更新**：`agy --version`、`agy login --status`、`agy models` 等探针调用一律注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，避免 Windows 弹出自动更新控制台窗口。
3. **多数据目录发现**：`hasSession(sessionId)` 依次检查 `ANTIGRAVITY_APP_DATA_DIR`、`JETSKI_APP_DATA_DIR`、`${ANTIGRAVITY_GEMINI_DIR:-~/.gemini}/antigravity-cli` 下的 `conversations/<sessionId>.db`。
4. **失效会话错误识别**：实测 `agy 1.6.4` 对不存在的会话执行 `session/resume` 返回 `-32603`（`Failed to read session <id>...`），需同时兼容 `-32002`（`Session not found`）与 `-32603` + `Failed to read session`，并严格排除 `-32000`（未登录）和网络/传输异常。
5. **系统提示防重复堆叠**：`agy` 在会话内保留每次 append 的系统提示，首轮 `session/new` 写入完整系统提示，`session/resume` 仅在提示内容变更（记录指纹/状态）时再次携带 `_meta.antigravity.systemPrompt.append`。
6. **子代理派发语义**：`invoke_subagent` 约 10ms 即报告 launch 完成，**CoT 过程消息**将其展示为派发事件而非子代理已完成（子代理磁盘 transcript 增量追踪留在 `#28`）。

## Approach

### 1. 新增 Antigravity ACP 适配器与协议翻译 — `src/agent/antigravity/`、`src/agent/index.ts`

- 新增 `src/agent/antigravity/binary.ts`：
  - 实现 `resolveAntigravityBinary()`：按 `LARK_CHANNEL_ANTIGRAVITY_BIN` / `AGY_BIN` → 配置的 `binaryPath` → 官方默认路径 → `PATH` 扫描（魔数检查 + 排除含 `ELECTRON_RUN_AS_NODE|\bcli\.js\b` 的 IDE shim + 解析 Homebrew `exec` wrapper）。
  - 实现 `resolveAntigravityDataDirs()`：支持 `ANTIGRAVITY_APP_DATA_DIR`、`JETSKI_APP_DATA_DIR`、`ANTIGRAVITY_GEMINI_DIR` 与 `~/.gemini/antigravity-cli`。
- 新增 `src/agent/antigravity/acp-protocol.ts`：
  - 将 ACP `session/update` 翻译为 `AgentEvent`：
    - `agent_message_chunk` → `text`
    - `agent_thought_chunk` → `thinking`
    - `tool_call` / `tool_call_update` → `tool_use` / `tool_result`（在适配器内归一化提取**写入文件清单**并写入 `tool_result.writtenFiles`：优先 ACP `kind === 'edit'` + `locations[].path`，兜底兼容 `write_file`、`edit_file`、`write_to_file`、`replace_file_content`、`multi_replace_file_content`、`sed_file`、`notebook_edit`；识别 `invoke_subagent` 派发语义）
    - `usage_update` / `session/prompt` 返回 `usage` → `usage`（`inputTokens`、`outputTokens`、`cachedReadTokens` → `cachedInputTokens`、`thoughtTokens` → `reasoningOutputTokens`）
  - 识别缺失会话错误（`-32002` / `Session not found` / `-32603` + `/Failed to read session/i`）与未登录错误（`-32000` / `Authentication required`）。
- 新增 `src/agent/antigravity/acp-run.ts`：
  - 参照 `src/agent/codex/app-server.ts` 实现 per-run `AntigravityAcpRun`（实现 `AgentRun`，含 `steer()`、`stop()`、`destroy()`、`waitForExit()`）：
    - 按 `AccessMode` 构造 `agy acp` 启动参数（`full` 加 `--dangerously-skip-permissions`、`workspace` 加 `--sandbox`、`read-only` 不加跳过标志）。
    - 握手序列：`initialize` → `session/new` 或 `session/resume`（携带 `_meta.antigravity.systemPrompt.append`）→ 按需 `session/set_mode`（`workspace` → `accept-edits`，`read-only` → `plan`）→ 校验目标模型与思考程度在 `configOptions` 中可用后再调用 `session/set_config_option("model", ...)` 与 `session/set_config_option("thought_level", ...)`（若目标模型不在账号 `configOptions.model` 内，记录告警并跳过下发、回退本机默认）→ `session/prompt`（优先发送 ACP 原生 `image` content block base64，单图受大小阈值与 MIME 校验保护，超限或不支持格式自动回退 `<user_input>.attachments` 本地路径）。
    - 处理服务端回调 `session/request_permission`：非 `full` 模式下返回结构化拒绝/取消响应，不返回 `-32601`。
    - `steer(prompt, opts)`：在活跃 turn 上再次发送 `session/prompt` **实时插话（steer）**（图片同样遵循原生优先 + 阈值回退策略）；`stop()`：先发 `session/cancel` 通知，宽限期后关闭 stdin / 强杀兜底。
- 新增 `src/agent/antigravity/adapter.ts`：
  - 实现 `AgentAdapter`（`id = 'antigravity'`，`displayName = 'Antigravity CLI'`）。
  - `checkAvailability()`：探针注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，校验 `agy --version` 与 `agy login --status`。
  - `hasSession(sessionId)`：跨 `resolveAntigravityDataDirs()` 检查 `conversations/${sessionId}.db`。
- 在 `src/agent/index.ts` 导出 `AntigravityAdapter`。

### 2. 动态模型目录与思考程度折叠 — `src/agent/antigravity-catalog.ts`、`src/agent/models.ts`、`src/agent/claude-models.ts`

- 新增 `src/agent/antigravity-catalog.ts`（参照 `src/agent/codex-catalog.ts`）：
  - 执行 `agy models`（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`），解析 `id\tlabel` 行，按后缀 `-none/-low/-medium/-high/-xhigh/-max` 或标签 `(High)` 折叠为模型族 `{ slug: baseId, label, efforts }`（如 `gemini-4-neon` + `['low','medium','high','xhigh']`；`gemini-pro-orchestrator-neon` + `[]`）。
  - 维护内存 + 磁盘 stale-while-revalidate 缓存（5 分钟 TTL，失败保留上次成功结果，冷启动非阻塞预热，离线回退精简静态兜底清单）。
  - 提供 `resolveAntigravityModels()`、`resolveAntigravityReasoningLevels()`、`resolveAntigravityEffortForModel()`（模型无独立思考程度如 Orchestrator 时返回 `undefined`，运行时不下发 `thought_level`）。
- 更新 `src/agent/claude-models.ts` 与 `src/agent/models.ts`：
  - 将 `'antigravity'` 接入统一的 `resolveAvailableModels` / `resolveReasoningLevels` / `resolveEffortForModel` 分发链路，并保留已存 `selectedModel` / `selectedEffort`。
- `src/agent/capability.ts`：新增 `antigravityCapability`（`agentId: 'antigravity'`、`sessionKind: 'antigravity-conversation'`、`promptInjection: 'append-system-prompt'`、`supportsNativeHistory: false`）。
- `src/agent/preflight.ts`、`src/agent/bridge-system-prompt.ts`：扩展 `LocalAgentId` 支持 `'antigravity'` 及登录态诊断，更新系统提示中的三类 Agent 约定说明。

### 3. Profile Schema、会话目录与运行时接线 — `src/config/`、`src/session/`、`src/bot/`、`src/runtime/`

- `src/config/profile-schema.ts`、`src/config/profile-store.ts`：
  - 扩展 `AgentKind = 'claude' | 'codex' | 'antigravity'`，新增可选配置块 `antigravity?: { binaryPath?: string }`。
  - 新建 `antigravity` profile 且未显式指定 `preferences.model` 时，默认设为 `'gemini-pro-orchestrator-neon'`（`Orchestrator (Neon)`），`reasoningEffort` 默认为**跟随默认**（`default`）；账号目录不含该模型时在解析/运行侧自动回退**跟随默认**。
- `src/session/catalog.ts`、`src/bot/session-catalog-identity.ts`、`src/bot/run-flow.ts`：
  - 支持 `agentId: 'antigravity'` 会话存取与 `hasSession` 预检，并记录已应用系统提示指纹以支持 `session/resume` 仅变更重发。
- `src/bot/channel.ts`、`src/runtime/agent-runtime.ts`、`src/runtime/profile-discovery.ts`、`src/runtime/profile-runtime.ts`、`src/runtime/run-executor.ts`、`src/runtime/supervisor.ts`：
  - 在 `createRuntimeAgent` 创建 `AntigravityAdapter`，并将**实时插话（steer）**（含图片路径透传）与事件流接入。
  - 首期直接复用现有**无进展超时**（`noProgressTimeoutMs`，与 `claude` 一致，后续随 `#29` 统一演进）。
  - 斜杠命令直通保持仅限 `agentKind === 'claude'`。

### 4. 卡片渲染、工具识别与 `/config` 双下拉 — `src/card/`、`src/commands/`

- `src/card/run-renderer.ts`、`src/card/tool-render.ts`：
  - 泛化 `writtenFilesFromState`：任意已完成工具只要 `tool_result.writtenFiles` 非空即计入**写入文件清单**，不再在渲染层硬编码 `agy` 私有工具名。
  - `tool-render.ts` 兼容 `agy` 工具摘要展示（`read_file`/`view_file`、`write_file`/`write_to_file`、`edit_file`/`replace_file_content`/`multi_replace_file_content`、`sed_file`、`notebook_edit`、`run_command`、`grep_search`、`find_by_name`、`list_dir`、`invoke_subagent`）。
- `src/card/config-card.ts`、`src/commands/index.ts`：
  - 为 `antigravity` 复用 Codex 同款动态「模型 + **思考程度（reasoning effort）**」双下拉联动（选中不支持独立思考程度的模型如 Orchestrator 时，提示或忽略 effort 参数）。

### 5. CLI 与 Web 控制台 — `src/cli/`、`src/ui/`、`web/`

- `src/cli/agent-detection.ts`、`src/cli/profile-bootstrap.ts`、`src/cli/commands/`：
  - 复用 `resolveAntigravityBinary()` 探测真实 CLI 路径（过滤 IDE shim），`onboard` 将绝对路径写入 `antigravity.binaryPath` 以兼容 `launchd`/守护进程精简 `PATH`。
- `src/ui/api.ts`、`src/ui/fleet.ts`、`src/ui/onboard.ts`、`web/src/lib/types.ts`、`web/src/views/OnboardWizard.tsx`、`web/src/views/ProfileDetail.tsx`、`web/src/views/ProfilesView.tsx`：
  - 全量支持 `antigravity` profile 创建、状态展示与动态模型/思考程度切换。

### 6. 测试与文档 — `tests/`、`README.md`、`README.zh.md`

- 单元测试：IDE shim 过滤与 Homebrew wrapper 解析、`AgyDataDirs`、`agy models` 按模型族折叠与缓存降级、默认模型 `gemini-pro-orchestrator-neon` 不可用时的安全回退、ACP 协议翻译（`agent_thought_chunk` / `agent_message_chunk` / `tool_call` / `usage_update` / `-32002` & `-32603` 缺失会话 / `-32000` 未登录）、`run-renderer` 识别 `agy` 写入工具。
- 进程测试：`tests/process/antigravity-adapter.test.ts`（mock `agy acp` JSON-RPC 服务端验证 `initialize`、`_meta.antigravity.systemPrompt.append`、`session/new|resume`、`session/set_mode`、`session/set_config_option`、`steer`、`session/cancel`、失效会话自动恢复、`session/request_permission` 非 `full` 拒绝、探针 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）。
- 更新 `README.md` / `README.zh.md` 补充 Antigravity CLI 接入说明。

## Key Files

| File | Change | Notes |
| --- | --- | --- |
| `docs/adr/0001-antigravity-cli-adapter.md` | update | 已修订：per-run `agy acp` + 动态模型族双下拉 |
| `src/agent/antigravity/binary.ts` | add | 二进制探测（过滤 IDE shim）与多数据目录解析 |
| `src/agent/antigravity/acp-protocol.ts` | add | ACP `session/update` 事件与错误码翻译 |
| `src/agent/antigravity/acp-run.ts` | add | per-run `agy acp` JSON-RPC 客户端（含 `steer` / `cancel`） |
| `src/agent/antigravity/adapter.ts` | add | `AntigravityAdapter` 主实现 |
| `src/agent/antigravity-catalog.ts` | add | `agy models` 动态探测、模型族折叠与磁盘缓存 |
| `src/agent/models.ts`、`src/agent/claude-models.ts` | modify | 接入 `'antigravity'` 模型与思考程度分发 |
| `src/agent/capability.ts`、`src/agent/preflight.ts` | modify | `antigravityCapability` 与登录态检查 |
| `src/agent/bridge-system-prompt.ts` | modify | 补充 Antigravity 运行约定文案 |
| `src/config/profile-schema.ts` | modify | 扩展 `AgentKind`、`antigravity` 配置块与默认模型 `gemini-pro-orchestrator-neon` |
| `src/runtime/agent-runtime.ts`、`src/bot/run-flow.ts` | modify | 接入适配器、会话恢复与系统提示变更判定 |
| `src/card/run-renderer.ts`、`src/card/tool-render.ts`、`src/card/config-card.ts` | modify | 泛化 `writtenFiles` 读取、工具摘要渲染与双下拉联动 |
| `src/cli/agent-detection.ts` | modify | 探测真实 `agy` 二进制并跳过 IDE shim |
| `web/src/views/OnboardWizard.tsx`、`ProfileDetail.tsx` | modify | Web 向导与详情页支持 `antigravity` |
| `tests/process/antigravity-adapter.test.ts` | add | ACP 进程级回归测试 |

## Verification

1. `pnpm typecheck`
2. `pnpm build`
3. `pnpm test`（unit / process / integration 全量通过）
4. 真实 `agy 1.6.4+` 冒烟验证：验证 `agy models` 动态折叠、`agy acp` 首轮与跨进程 `session/resume`、`_meta.antigravity.systemPrompt.append`、`agent_thought_chunk`、`session/set_config_option`（含 `gemini-pro-orchestrator-neon`）、实时插话 steer、以及缺失会话自动恢复。
5. 飞书端真机验收：分别检查运行中的 **CoT 过程消息**（含思考过程与工具调用）、终态**结果卡片**（含**写入文件清单**与用量）、图片附件、以及 `/config` 动态模型 + 思考程度双下拉切换效果。
