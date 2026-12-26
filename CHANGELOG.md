# Changelog

本文件记录本分支相对上游 [`zarazhangrui/lark-coding-agent-bridge`](https://github.com/zarazhangrui/lark-coding-agent-bridge)（MIT License）持续维护所新增的功能、适配与修复。感谢上游作者及所有贡献者。

## [Unreleased] - 2026-12-26

### Antigravity CLI（`agy`）一等公民支持（#19, #28）

- 新增 `agy acp`（stdio JSON-RPC 2.0）per-run 适配器，支持原生 `_meta.antigravity.systemPrompt.append` 系统提示注入、`agent_thought_chunk` 思考原文、实时插话（steer）与 `session/cancel` 取消。
- 支持三档权限映射：`read-only`（`plan`）、`workspace`（`--sandbox` + `accept-edits`）、`full`（`--dangerously-skip-permissions`）。
- 接入 `agy models` 动态折叠目录（按模型族拆分模型与 `thought_level` 双下拉框，带磁盘 SWR 缓存与 `AGY_CLI_DISABLE_AUTO_UPDATE=true`），自动跳过 IDE 同名 bash shim。
- 增量追踪 `invoke_subagent` 子代理日志（兼容 `agy 1.6.4` 父会话 `transcript.jsonl` 发现），并接入 CoT 过程消息与写入文件清单。
- 基于只读 `conversation_summaries.db`（`node:sqlite` + `sqlite3` CLI 降级）支持原生 `/resume` 历史会话。
- 接入 `agy usage --json` 账号配额诊断、`/usage` 管理员命令（群聊 DM 投递）、`/status` 非阻塞缓存配额行、`/doctor` 配额体检与 429 限流提示。
- 修复 Antigravity 结果卡片底部代理名显示为 Codex 及交互卡片回调缺失 `agentSessionId` 绑定的问题。

### Codex CLI 升级（#20, #24）

- 全量切换为 per-run `codex app-server` 传输协议，支持运行中实时插话（steer，含文本与本地图片）、`fileChange` 与 reasoning summary 增量渲染。
- 动态读取本机 Codex 模型与思考档位目录，保存设置卡同步动态档位并保留已选偏好。
- 保留传输失败 `stderr` 根因、支持无进展前自动重试并优化失败卡片排查指引。

### Claude Code 增强（#20, #26, #29）

- 支持原生 `stream-json` 实时插话（steer）与 `Get` 表情确认反馈，`/config` 新增「运行中收到新消息」排队/插话开关（默认排队）。
- 支持 `--effort` 思考强度与从 `~/.claude/settings.json` / 环境变量读取映射模型。
- 新增 `src/agent/claude-catalog.ts`，通过安全隔离参数的 `claude -p initialize` 控制握手动态探测真实模型目录与 `supportedEffortLevels`（按 `value` 去重，区分官方版本名与第三方别名语义前缀），支持按 `CLAUDE_CONFIG_DIR` 共享的 SWR 磁盘缓存（30m TTL / 5m 失败退避 / 8s 超时）与 `settings.json` `mtime` 实时失效（适配 CC Switch 切供应商）。
- 兼容 Claude Code `modelPicker.options` 与 `replaceBuiltInOptions`（managed 覆盖 user，忽略项目级），保留「跟随默认」与已选模型/努力度偏好。
- 校准上下文口径：追踪末次 `assistant.message.usage`（`input + cache_creation + cache_read`）与 `result.modelUsage.contextWindow`，避免多工具调用累计值放大。

### 飞书交互与可靠性提升（#21–#25, #27, #29）

- 全面升级飞书 CardKit 2.0 卡片 UI（状态头、折行工具面板、诊断详情默认折叠与客户优先信息密度）。
- 结果卡片底部新增三家（Claude / Codex / Antigravity）终态上下文窗口占比展示：`上下文 X% (NK/MK)`，缺窗口上限时降级显示 `上下文 NK`。
- 流式卡片（`card` 模式）首字/首个工具前静默满 10 秒自动亮卡报时（`🧠 正在思考 · 10s`，每 10 秒刷新），收到内容或终态自动撤掉；CoT 与纯文本不刷屏。
- 无进展超时改为响应沉默期（默认 15 分钟）与工具执行期（默认 60 分钟）两层分段，Claude / Codex / Antigravity 三家统一兜底，终态卡片明确区分超时阶段。
- 新增 `src/bot/interrupted-runs.ts`，按 profile 原子持久化最小活跃运行句柄（`active-runs.json`），带 PM-466 停机守卫；重启上线后自动停止残留 CoT 动效、原地收尾假死卡片、清理 `Typing` 表情，2 小时内未原地更新的运行补发中断提示卡。
- 修复优雅停机时 `callbackRegistry.close()` 与 `activeRuns.stopAll()` 并发导致 `callback registry 已关闭` 噪声日志的问题。
- 群聊回复默认进话题（可通过 `replyInThreadInGroup` 配置），普通群首轮开话题隔离为 fresh 会话并完成 session / 回调 scope 交接；修复私聊话题内卡片回调 `chatId` 回退与策略指纹不一致。
- 支持飞书斜杠命令直通本地 CLI、多附件批次目录、超大 CoT 事件载荷截断重试与进度流超时兜底投递。
