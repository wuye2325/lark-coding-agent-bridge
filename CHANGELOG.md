# Changelog

本文件记录本分支相对上游 [`zarazhangrui/lark-coding-agent-bridge`](https://github.com/zarazhangrui/lark-coding-agent-bridge)（MIT License，基线提交 `5898681`，2026-08-31）持续维护所新增的功能、适配与修复。自 `2026-09-10` 首个分叉提交 `119aab3` 起维护；自 `0.8.0` 起启用语义化版本（SemVer）、Git annotated tag 与 `scripts/release.sh` 正式发版流程。感谢上游作者及所有贡献者。

## [0.8.0] - 2027-01-02

首个正式自有版本发布，覆盖自 `2026-12-26` 以来的三档回复方式与回复风格套餐、三端原生 `/<skill>` 路由与飞书斜杠面板技能同步、非 Codex 卡片响应提速、Phase 0–2 渐进式重构与正式发版流水线固化。

### Added

- **4 档回复风格套餐与三档回复方式理顺（#36）**：统一纯文本、流式 Markdown 卡片与 CardKit 2.0 交互卡片三档语义，消除 `markdown` 模式先流式后撤回再发结果卡的割裂体验，精简飞书 `/config` 设置卡片与 Web 控制台。
- **三端 `/<skill>` 原生路由与共享指令目录（#38，ADR 0004）**：对齐 Claude / Codex / Antigravity 三端原生斜杠技能触发（含仅限用户显式触发技能）、共享 `CommandCatalogService` 与防抖合批拆单。
- **飞书斜杠面板技能同步与托管指令账本（#37，ADR 0005）**：启动自动将工作区启用技能同步至飞书应用级 `/` 面板，精简内建命令并安全清理旧装机默认文案退场条目（隔离外部手工指令）。
- **卡片交互与运维安全增强**：支持回调卡原地「已选择」回执、App Secret 密码掩码、并发终止防抖；部署脚本内置 `idle-check.py` 活跃任务守卫、锁文件依赖同步与 `verify-deploy.py` 四项核验。
- **正式开源发版流程**：新增 `scripts/release.sh`（串联干净 `develop` 检查、`pnpm ci:local`、升版构建、`scripts/verify-release.sh` 真实安装包验活、`CHANGELOG.md` 校验、annotated tag、推送与 GitHub Release）。

### Changed

- **非 Codex 卡片立即亮卡与延迟「敲键盘」反馈**：消除 Antigravity / Claude `card` 模式零首字盲等；快路径 500ms 内亮卡不再闪烁 `Typing` 表情，有附件/引用/首入话题上下文拉取或超时仍即时挂载并及时撤除。
- **运行态顶栏与标题 0-Token 瘦身**：按视觉宽度收紧结果卡片标题（字素簇防劈半复合 emoji）、复用按钮短标签，收拢终态过程详情并放宽单卡预算续发。
- **中文卡片标题归一化**：将表情回复、表情消息与合并转发卡片标题统一为中文。
- **打包产物补全**：`scripts/pack-release.sh` 补入 `CHANGELOG.md`，与 `package.json` `files` 声明对齐。

### Fixed

- **Antigravity 稳定性与启动路径（#30, #33）**：移除运行期 `login --status` 预检、缓存与后台刷新状态机（对齐 `ClaudeAdapter`）；识别运行中段内联上游错误并转为失败态，启动模型目录为空与执行器构造失败转为可重试错误。
- **Codex 传输与写入文件清单（#32）**：按主 `threadId` 过滤通知、支持 `configOverrides` 与 resume 系统提示去重；通过运行前后 Git 快照差量补齐写入文件清单。
- **运行时退场与跨平台进程树回收（#31）**：放宽 Agent 退场宽限、修正 `forced-cleanup` 误报并补齐跨平台进程树回收。
- **卡片渲染与斜杠面板边界修复**：修正飞书斜杠指令倒序展示、同秒乱序与顶层 `icon` 字段；补齐本地图片降级、单卡 5 表防护、流式 Markdown 终稿防丢、发卡前取消守卫、严格控制字符校验与敏感键递归脱敏。
- **测试基线修复与并发稳定性（#39）**：修复 `preflight.ts` 继承 `LARKSUITE_CLI_CONFIG_DIR` 泄漏、`bot-at-bot-context` CoT 断言漂移与 `secrets-profile` 环境变量污染；支持测试注入 `debounceMs` 消除并发抖动。

### Refactored

- **Phase 0 测试护栏（#39, #40）**：在静态架构契约中加装 500 行文件行数棘轮；新增共享机器人通道测试桩 `tests/helpers/bot-channel-harness.ts` 并迁移 4 个热点集成测试（净减 848 行，-36.1%）。
- **Phase 1 命令拆分与配置唯一真源（#41, #42）**：将 `src/commands/index.ts`（3,006 → 143 行）拆分为 6 个业务领域共 10 个内聚子模块并扩大静态契约覆盖；抽离 `src/config/preferences-mutation.ts` 收拢飞书 `/config` 与 Web `src/ui/api.ts`（820 → 606 行）双端校验、回滚与 fail-closed 行为。
- **Phase 2 通道主控分层拆解（#43, #44, #45）**：将 `src/bot/channel.ts`（3,420 → 1,339 行，-60.8%）拆出 `prompt-builder.ts`、`slash-gate.ts`、`stream-lifecycle.ts`、`outbound-delivery.ts`、`card-delivery.ts`、`intake.ts`、`opening-threads.ts` 与 `steer-router.ts` 共 8 个模块（全部 `<= 500` 行），完整保留三档回复方式与既有导出契约。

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
