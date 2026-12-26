---
status: accepted
---

# Antigravity CLI 接入协议与运行时取舍

`lark-coding-agent-bridge` 将 Antigravity CLI（`agy`）作为一等公民 `AgentKind`（`'antigravity'`）接入。经 `agy 1.6.4` 真机实测确认，每次**单轮运行**启动一个短生命周期 `agy acp`（stdio JSON-RPC 2.0）子进程，与 Codex（见 ADR 0002）统一传输范式：通过 `initialize` → `session/new|resume` → `session/set_mode` / `session/set_config_option` → `session/prompt` 驱动对话，以原生 `_meta.antigravity.systemPrompt.append` 注入系统提示（不走 `stdin-prefix`），以运行中再次 `session/prompt` 支持实时插话（steer），以 `session/cancel` 支持停止，并接入 `agent_thought_chunk`（thinking 原文）与 `usage_update`（含 `thoughtTokens`、`used`、`size`）；权限三档固定映射为 `read-only` → `session/set_mode("plan")`、`workspace` → `--sandbox` + `session/set_mode("accept-edits")`、`full` → `--dangerously-skip-permissions`；**模型目录（model catalog）**通过 `agy models`（注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` + 磁盘 stale-while-revalidate 缓存）动态探测，并按模型族折叠为「模型（`base ID`，含**跟随默认**）+ **思考程度（reasoning effort）**」双下拉框，与 ACP `configOptions`（`model` + `thought_level`）一一对应；新建 `antigravity` profile 默认模型设为原生 `gemini-pro-orchestrator-neon`（`Orchestrator (Neon)`），思考程度为**跟随默认**，当账号目录不含该模型时自动回退**跟随默认**。

## Considered Options

- **采用 `agy --input-format stream-json --output-format stream-json` 短进程**：原首期方案虽可通过 `--settings` 覆写 Orchestrator 子模型，但不输出 thinking 原文、不支持运行中实时插话（steer）、仅接受 `text` block（图片只能走路径回退），且无原生系统提示通道，每轮需通过 `stdin-prefix` 重复拼接约 5 KB 系统提示（且实测存在被 `agy` 当作引用回答的风险）。经 `agy 1.6.4` 真机验证，`agy acp` 冷启动耗时与退出清理同量级，综合能力显著占优。
- **常驻 `agy acp` 进程池（单进程多会话复用）**：虽可省去每轮约 3.5 秒 language server 启动开销，但需引入与现有 `AgentAdapter` 正交的守护进程生命周期、断线重连、多会话通知路由及每轮 `callbackToken` 环境变量隔离状态机，首期复杂度与收益不成正比（同 ADR 0002 取舍）。
- **静态 6 项单下拉模型清单 + 写死 `--settings` Orchestrator 预设**：与 `GLOSSARY.md` 对**模型目录（model catalog）**的定义相悖，容易随新模型发布过时，且不同套餐（Free/Plus vs Pro/Ultra/Enterprise）可用模型不一致；按模型族折叠 `agy models` 既保持列表精简（约 8 项），又与 ACP `configOptions` 精确对齐。
- **`workspace` 权限档映射到 `mode: "auto"` + `--sandbox`**：官方文档明确 `auto` 模式受账号类型与本机沙箱可用性限制，跨账号行为不一致，继续选用 `accept-edits` + `--sandbox`。

## Consequences

- `agy acp` 不支持 `--settings` 启动参数，不再在 Bridge 侧写死覆写 Orchestrator 的 planner/executor 组合；新建 profile 默认选中原生 `gemini-pro-orchestrator-neon`（`Orchestrator (Neon)`），其 planner/executor 遵循用户本机 `agy` 配置，且因 Orchestrator 不支持独立思考程度，运行时不向其下发 `thought_level`；若当前账号动态目录不含该模型，则回退为**跟随默认**（不下发 `model` 覆写并记录告警），避免非付费账号开箱即报错。
- `agy` 会把每次 `_meta.antigravity.systemPrompt.append` 保留在会话历史中：首轮 `session/new` 注入 `BRIDGE_SYSTEM_PROMPT`，续聊 `session/resume` 仅在系统提示或动态附加指令有变更时再附带 `_meta.antigravity.systemPrompt.append`，避免多轮重复堆叠。
- 实测 `agy 1.6.4` 对不存在的 `sessionId` 执行 `session/resume` 时返回 `-32603`（`Failed to read session <id>...`）而非文档所述的 `-32002`（`Session not found`），适配器必须同时识别两类错误码/文案并结合磁盘 `<sessionId>.db` 预检触发 `missingSessionId` 自动恢复，同时将 `-32000`（未登录）与网络传输错误严格排除。
- 非 `full` 模式下若 `agy acp` 发出 `session/request_permission`，在尚未接入远程审批卡前由客户端按权限策略返回结构化拒绝/取消响应，不返回 `-32601` 导致异常中断。
- 二进制探测必须按文件头魔数/包装脚本识别过滤 Antigravity IDE 同名 `agy` bash shim（含 `ELECTRON_RUN_AS_NODE` 或 `cli.js`）；数据目录按 `ANTIGRAVITY_APP_DATA_DIR`、`JETSKI_APP_DATA_DIR`、`ANTIGRAVITY_GEMINI_DIR` 与 `~/.gemini/antigravity-cli` 顺序发现，不做 per-profile home 隔离。
- `agy 1.6.3+` 的 `invoke_subagent` 调用在派发后约 10ms 即报告 launch 完成，子代理内部工具流不实时回传主 ACP 通道；首期 **CoT 过程消息**按「已派发子代理」语义展示，不误判子代理已完成（子代理磁盘日志增量追踪留待 `#28` 跟进）。
- 图片附件在首轮 `session/prompt` 与运行中**实时插话（steer）**中均优先发送 ACP 原生 `image` content block（base64，单图受安全大小阈值与 MIME 校验保护）；超限、读取失败或格式不受支持时自动回退 `<user_input>.attachments` 本地路径，确保不丢图。
- **写入文件清单**采用适配器归一化方案：泛化 `run-renderer.ts` 读取任意已完成工具的 `tool_result.writtenFiles`，路径抽取统一收口在 `AntigravityAdapter` 内（优先 ACP `kind === 'edit'` + `locations[].path`，兜底兼容 `write_file`/`edit_file` 及旧工具名参数），渲染层不再硬编码 `agy` 私有工具名。
- `antigravity` 首期直接复用现有**无进展超时**（`noProgressTimeoutMs`，与 `claude` 一致），后续随 `#29` 统一演进为分层超时。
