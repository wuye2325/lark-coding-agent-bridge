---
status: accepted
---

# Antigravity CLI 接入协议与运行时取舍

`lark-coding-agent-bridge` 将 Antigravity CLI（`agy`）作为一等公民 `AgentKind`（`'antigravity'`）接入。每次**单轮运行**启动一个短生命周期 `agy --input-format stream-json --output-format stream-json` 子进程，通过 stdin 写入一条 NDJSON `user` 消息并关闭 stdin，续聊通过 `--conversation <id>` 恢复；系统提示对齐 Codex 采用每轮 `stdin-prefix` 注入 `BRIDGE_SYSTEM_PROMPT` 且不透传未识别的斜杠命令；权限三档固定映射为 `read-only` → `--mode plan`、`workspace` → `--mode accept-edits --sandbox`、`full` → `--dangerously-skip-permissions`；模型选择提供 6 项精简静态单下拉清单（隐藏独立 `reasoningEffort`），新建 profile 默认选中 `Orchestrator（规划 Neon High + 执行 Neon Low）`，通过不落盘的 `--settings '{"orchestrator":{"planner":"gemini-4-neon-high","executor":"gemini-4-neon-low"}}'` 与 `--model gemini-pro-orchestrator-neon` 组合下发。

## Considered Options

- **常驻会话进程池（复用 `--input-format stream-json` 长连接）**：虽可省去每轮约 2–3 秒进程冷启动，但需要引入与现有 `AgentAdapter` 正交的进程池生命周期、空闲回收及 `cwd`/模型/权限变更重建状态机，首期复杂度与收益不成正比。
- **使用 `agy acp`（JSON-RPC stdio server）**：协议栈复杂度显著高于 NDJSON，且当前 Claude / Codex 适配器均未采用 ACP，无法复用既有流式翻译与进程管理模式。
- **单条斜杠命令跳过 `BRIDGE_SYSTEM_PROMPT` 直通展开**：`agy` 无原生 `--append-system-prompt` 参数；若省略 `stdin-prefix` 以保住首字节 `/`，该轮将丢失 `bridge_context`、交互卡片回调与**终态快捷动作**约定，导致行为割裂。
- **`workspace` 权限档映射到 `--mode auto --sandbox`**：官方文档明确 `auto` 模式不支持 Business/Enterprise 账号且依赖本地沙箱可用，跨账号行为不一致。
- **动态拉取 `agy models`（20+ 项）或拆分为「模型 + 思考程度」双下拉框**：`agy` 在带档位 slug 与 `--effort` 同时传入时会直接报错冲突，不同模型支持的 effort 档位不统一，且全量列表会让 `/config` 卡片冗长。

## Consequences

- 每次**单轮运行**需承担一次 `agy` 进程启动开销，并在每轮 user message 前重复拼接约 5 KB 的 `BRIDGE_SYSTEM_PROMPT`，直到 `agy` 原生提供系统提示追加参数。
- `agy` 的 `stream-json` 不输出 thinking 原文（仅在 `usage` 中返回 `thinking_tokens`），因此 **CoT 过程消息**仅展示工具调用、子代理与阶段文本，不伪造推理文本。
- `--input-format stream-json` 仅接受 `text` block，图片附件沿用 Claude 模式通过 `<user_input>.attachments` 传递本地绝对路径，由 `agy` 调用 `view_file` 读取。
- 认证态与会话存储直接复用本机 `~/.gemini/antigravity-cli/`，不做类似 `CODEX_HOME` 的 per-profile home 隔离。
