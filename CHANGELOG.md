# Changelog

本文件记录本分支相对上游 [`zarazhangrui/lark-coding-agent-bridge`](https://github.com/zarazhangrui/lark-coding-agent-bridge)（MIT License，基线提交 `5898681`，2026-08-31）持续维护所新增的功能、适配与修复。自 `2026-09-10` 首个分叉提交 `119aab3` 起，按四个里程碑倒序汇总。感谢上游作者及所有贡献者。

## 2026-12-21 – 2026-12-26｜多 Agent 深度适配、可观测性与重启收尾

### Antigravity CLI（`agy`）一等公民接入与 Phase 2（#19, #28）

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

### Claude Code 动态模型目录（#26）

- 新增 `src/agent/claude-catalog.ts`，通过安全隔离参数的 `claude -p initialize` 控制握手动态探测真实模型目录与 `supportedEffortLevels`（按 `value` 去重，区分官方版本名与第三方别名语义前缀）。
- 引入按 `CLAUDE_CONFIG_DIR` 共享的 SWR 磁盘缓存（30m TTL / 5m 失败退避 / 8s 超时）与 `settings.json` `mtime` 实时失效（适配 CC Switch 切供应商），启动与 `/config` 路径异步预热。
- 兼容 Claude Code `modelPicker.options` 与 `replaceBuiltInOptions`（managed 覆盖 user，忽略项目级），保留「跟随默认」与已选模型/努力度偏好。

### 可观测性、可靠性与开源整理（#27, #29）

- 校准 Claude 末次 `assistant.message.usage`（`input + cache_creation + cache_read`）与 `result.modelUsage.contextWindow`，并同步接入 Codex（`usage.last` + `modelContextWindow`）与 Antigravity（`usage_update` 的 `used` + `size`），在终态结果卡片底部展示 `上下文 X% (NK/MK)`（缺分母时降级展示 `上下文 NK`）。
- 流式卡片（`card` 模式）首字/首个工具前静默满 10 秒自动亮卡报时（`🧠 正在思考 · 10s`，每 10 秒刷新），收到内容或终态自动撤掉；CoT 与纯文本不刷屏。
- 无进展超时改为响应沉默期（默认 15 分钟）与工具执行期（默认 60 分钟）两层分段，Claude / Codex / Antigravity 三家统一兜底，终态卡片明确区分超时阶段。
- 新增 `src/bot/interrupted-runs.ts`，按 profile 原子持久化最小活跃运行句柄（`active-runs.json`），带 PM-466 停机守卫；重启上线后自动停止残留 CoT 动效、原地收尾假死卡片、清理 `Typing` 表情，2 小时内未原地更新的运行补发中断提示卡。
- 修复优雅停机时 `callbackRegistry.close()` 与 `activeRuns.stopAll()` 并发导致 `callback registry 已关闭` 噪声日志的问题。
- 完成开源前整理：移除本机个人技能软链（仅保留项目专属 `deploy-bridge`），脱敏测试与文档占位符，更新 `package.json` 与双语 README，并新增本 `CHANGELOG.md`。

## 2026-11-03 – 2026-12-18｜斜杠直通、CardKit 2.0、群话题路由与实时插话

- 支持飞书斜杠命令直通本地 CLI 与 Codex 技能斜杠调用（含话题首条直通、引用附件直通、Codex 过程说明仅走 CoT）。
- 全面升级飞书 CardKit 2.0 卡片 UI（`standard_icon` 图标、信息密度优化、默认标题 30 码点单行截断、首个工具错误默认收折、客户优先弱化诊断信号）。
- 群聊回复默认进话题（可通过 `replyInThreadInGroup` 配置），DM 保持平铺；修复普通群开话题 scope 撕裂并实现首轮隔离为 fresh 会话与 session / 回调 scope 交接（#25）；修复私聊话题内卡片回调 `chatId` 回退与策略指纹不一致（#22）。
- Claude Code 支持原生 `stream-json` 实时插话（steer）与 `Get` 表情确认反馈，`/config` 新增「运行中收到新消息」排队/插话开关（默认排队）（#20）；支持 `--effort` 思考强度与动态读取映射模型。
- 移植并适配上游社区关键修复：多附件批次软链目录与丢弃日志（upstream #351）、会话指纹排除 `allowedChats`（#269）、引用消息仅 `@` 机器人按引用内容处理（#286）、进度流卡住超时或失败兜底投递最终答复（#347）、CoT 降级仍收尾气泡（#356）、Claude 缺失 resume 会话自动清理失效目标（#361）。
- 稳定性修复：截断超大 CoT 事件载荷并在超限重试与成功收尾时保留真实状态（#21）；限制 Markdown 进度流紧凑尾窗与硬预算并补齐 SDK rollover `chunkIds`（#23）；部署脚本支持 `launchctl` 回退与可配置路径。

## 2026-10-23 – 2026-10-27｜CoT 联动与结果卡片体系重构

- 完整落地 CoT 过程消息与结果卡片联动体系（#8, #9, #10, #13–#15）：支持写入文件清单、首个工具错误证据、卡片载荷预算自动裁剪、工作区与处理时长移至卡片底部；修复原生 CoT 阶段生命周期、空正文与重复展示问题。
- 新增结果卡片**任务主题（run topic）**（#16）与**动态终态快捷动作**（#11, #12）：支持明确的动作声明与零动作语义、统一标记校验并移除静态兜底按钮。
- 修复旧会话失效后的运行收尾与自动恢复；修复 Claude 中断空回复。

## 2026-09-10 – 2026-10-14｜基础交互、回调卡与表情支持

- 修复 Claude 最终回复混入过程文本（分叉首个提交 `119aab3`）。
- 实现 CardKit 一次性自定义回调卡与同会话续接（支持 `callback create` / `bind`、有效期与一次性消费校验、拒绝提示与绑定后原按钮重试）。
- 支持**消息表情回复（reaction）**添加与撤回进入会话（#3，含同目标消息并发入队保序）与**表情消息（sticker）**按图片附件透传及失败降级（#4）。
- 刷新 Codex 模型清单并新增思考强度（reasoning-effort）配置。
