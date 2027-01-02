---
status: accepted
---

# 飞书斜杠面板技能同步、精简内建与本地托管账本策略

`lark-coding-agent-bridge` 将**飞书斜杠面板（slash panel）**从「全量 17–18 条内建命令」重构为「精简高频内建 + 共享**指令目录（command catalog）**技能同步」架构：面板仅置顶暴露 5–6 条高频 **Bridge 内建命令**（`new`、`stop`、`resume`、`status`、`usage`（当前仅 Antigravity）、`help`），其余 12 条低频/管理内建继续保留手敲可用而不占面板配额，将 94–95 个飞书槽位让给技能。面板同步固定以 profile 默认工作区（`workspaces.default`，未配时退回进程启动目录）为基准、绝不随单会话 `/cd` 改写全 App 菜单，默认采用 `repo` 模式（精简内建 + 工作区项目技能），并通过 `slashCommands` 配置（`mode: 'off' | 'repo' | 'all'`、`include`、`exclude`）、`/config slash [off|repo|all]`、`/config` 交互卡片与 Web 控制台统一管理。由于飞书 `app_slash_commands` 接口不提供自定义元数据字段，Bridge 在 profile 目录下按 `appId` 持久化**托管指令账本（managed slash ledger）**，结合一次性按旧版默认文案校验的 12 条历史内建退场清理，实现失效技能与旧内建精准回收，同时对飞书后台手工指令保持零误删、零覆盖并从 100 条总配额中扣除其占位。

## Considered Options

- **继续把全部 17–18 条 Bridge 内建命令全部放进飞书面板**：低频运维命令（`/doctor`、`/reconnect`、`/ps`、`/exit`、`/account`、`/invite`、`/remove` 等）占满首屏并消耗 12 个宝贵配额，同时放大技能变更时的前缀重排耗时；精简至 5–6 条高频项后首屏即可直达核心控制与项目技能，低频命令手敲照常生效。
- **默认 `all` 模式自动填满 100 条上限**：实测在多技能工作区下 Claude（135 条）、Antigravity（~107 条）与 Codex（83 条）均逼近或超出 100 条硬上限，直接铺满会带来大量跨项目噪音、超长首次同步耗时（1.1s/条）以及不可预测的截断顺序；改为默认 `repo`（当前工作区项目技能），按需切 `all` 或用 `include` 白名单置顶常用全局技能。
- **不维护本地托管账本（全量对齐删远端，或只增不删）**：全量删除会误删用户在飞书开放平台手工维护的外部指令；只增不删则会导致已删除/改名技能和旧版 12 条退场内建永久残留占满 100 配额。
- **随单聊/群聊 `/cd` 或文件 watcher 动态重写飞书面板**：飞书 `/` 面板绑定 App 全局且客户端存在约 5 分钟缓存，任一会话 `/cd` 会破坏所有人的面板预期，文件 watcher 也会在 5 分钟缓存窗口内频繁触发无意义的 `DELETE + POST` 抖动。
- **默认把 `cli-builtin` 指令同步进面板**：Claude 含 51 条 `cli-builtin`（其中大量为纯 TUI 或冲突指令），默认同步会迅速挤爆配额并引入不可用项；改为默认仅同步启用中的技能（`repo` / `user` / `plugin` / `system`），安全 `cli-builtin` 仍可通过 `#38` 手敲触发或显式写入 `include` 上面板。

## Consequences

- **旧装机无痛迁移且零误伤外部指令**：已部署实例此前无本地账本，首次升级后通过比对远端 12 条历史内建命令的描述是否匹配旧版 Bridge 默认文案来决定是否清理；手工改过描述或飞书后台自建的同名指令均保持不动。
- **配额与单条容错隔离**：同步规划阶段先计算飞书远端非托管外部指令数 `E`，将 Bridge 可用槽位约束在 `100 - E`（优先保精简内建，剩余给 `include` 及按 `repo > user > plugin > system` + 字母序排列的启用技能）；非法命名、禁用技能、`checkBlockedCliCommand` 拦截项及单条 API 参数拒绝均降级跳过并记录明细，不阻塞其余条目。
- **0-Token 描述裁剪与视觉分区**：技能描述直接从 `SKILL.md` 的 `description` 抽取首句并按飞书真接口实测上限截断（无描述兜底 `运行 /<name> 技能`），不消耗 LLM 翻译 Token；技能统一使用 `skill_outlined` 图标，与顶部 5–6 条内建的功能图标自然区分。
- **配置与同步入口收口一致**：`config.json`、`/config slash [off|repo|all]`、`/config` 交互卡片、Web 控制台与补权限完成回调全部复用同一同步编排逻辑；启动同步静默记录结构化日志，手动 `/config slash` 与界面操作反馈内建/技能/清理/跳过统计，后续 Codex 支持 `/usage` 时仅需在精简内建清单条件中放开 `codex` 即可自动呈现。
