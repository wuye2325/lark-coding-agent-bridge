---
status: accepted
---

# Codex 传输层全量切换为 per-run stdio app-server

`lark-coding-agent-bridge` 移除原有的 `codex exec` JSONL 一次性传输（`argv.ts` / `jsonl.ts`），将 Codex 运行时全量切换为每次**单轮运行**启动一个短生命周期 `codex app-server`（stdio JSON-RPC 2.0）子进程，通过 `initialize` → `initialized` → `thread/start|resume` → `turn/start` 驱动对话，以 `turn/steer` 实现运行中实时插话（文本与 `localImage`），以 `turn/interrupt` 实现停止；同时保留本机定制的 `reasoningEffort`（双写 `-c model_reasoning_effort=...` 与 `turn/start.effort`）、`callbackToken` 环境注入、`stdin-prefix` 系统提示、失效会话自动恢复与用户提示、`enrichCodexError` 错误诊断与无进展前自动重试，并接入 `fileChange`（**写入文件清单**，排除删除）与 `reasoning` 摘要展示。

## Considered Options

- **保留 `codex exec` 双栈，仅在开启实时插话时走 `app-server`**：虽然可实现飞书侧秒级切换回退，但需要长期维护两套传输、事件翻译与错误处理代码，且排队模式下无法统一享受 `fileChange` **写入文件清单**与 `reasoning` 摘要能力。
- **Profile 级常驻 `codex app-server` 进程复用（类似上游 `#295`）**：可省去每轮冷启动开销，但需引入守护进程生命周期、断线重连、多会话通知路由及每轮 `callbackToken` 隔离状态机，当前收益不足以抵消复杂度。
- **通过 `thread/resume.developerInstructions` 注入 `BRIDGE_SYSTEM_PROMPT`**：实测与上游已知问题（`openai/codex#19045`）表明冷 `thread/resume` 可能忽略覆盖后的 `developerInstructions`，因此继续沿用 `turn/start` 输入前缀注入。

## Consequences

- `codex app-server` 没有 `--ignore-user-config` 与 `--ignore-rules` 等价参数；profile 配置字段保留以兼容旧配置加载，但启用时仅记录告警日志、不再阻止运行或隔离 execpolicy `.rules`（不影响 `AGENTS.md` 加载）。
- 每次**单轮运行**仍承担一次 `codex app-server` 子进程冷启动开销，但隔离了每轮环境变量（含 `callbackToken`）、超时清理与崩溃半径。
- `thread/resume` 报会话/rollout 缺失错误时不再静默新建线程，而是显式返回 `missingSessionId` 交由 `RunExecutor` 触发 `onSessionInvalid` 归档清理并提示用户后在同一**单轮运行**内自动开新会话重试；传输层与鉴权错误不误清会话。
