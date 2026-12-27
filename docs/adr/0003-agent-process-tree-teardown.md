---
status: accepted
---

# Agent 运行进程的退场宽限、强制清理语义与跨平台进程树回收

每次**单轮运行**在发出终态事件（`done` / `error`）并释放**会话占用**与进程池后，`RunExecutor` 统一等待 `5000ms`（`DEFAULT_POST_DONE_EXIT_GRACE_MS`）让 Agent 进程自行完成 telemetry/状态收尾并优雅退场；仅在超时或主动停止（`/stop`、**无进展超时**）仍需介入时才进入停止路径，且只有当优雅停止失败或超出宽限期进程仍未退出、必须调用 `destroy()` 兜底强杀时，才记录 `run.forced-cleanup` 告警。三家 Agent 适配器（`antigravity`、`claude`、`codex`）的运行进程统一在跨平台封装层中按独立进程树启动与回收：Unix（Linux/macOS）通过独立进程组（`detached: true` + 负 PID 信号）回收，Windows 通过 `taskkill /T /F` 回收整棵进程树；当已处于终结态的运行因退场超时再次触发 `stop()` 时，跳过无效的会话取消请求，直接通知进程树退出并在宽限到期后强杀。正常在宽限内自行退出的进程不额外扫荡进程组，以避免误杀 Agent 故意留下的长期后台服务。

## Considered Options

- **仅针对 `antigravity` 单独放宽退场超时，或暴露为配置文件项**：`postDoneExitGraceMs` 等待发生在释放**会话占用**与进程池之后、不阻塞结果卡片与下一轮消息；统一设为 `5000ms` 既覆盖 `agy acp` 偶发约 `3s` 的正常退场尾延及 `claude`/`codex` 偶发收尾波动，又避免给 `AgentAdapter` 接口与用户配置增加额外维护面。
- **正常自行退出后也无条件扫荡进程组**：虽然可以顺带清理极少数由已退出主进程遗留的僵尸子命令，但会误杀用户要求 Agent 在后台启动的长期服务（如本地 dev server、隧道进程），在正常路径上引入非预期副作用。
- **仅杀主进程 PID（沿用 `child.kill()`）而不做跨平台进程树回收**：当真正触发 `/stop`、**无进展超时**或退场卡死强杀时，Agent 拉起的命令行工具子进程（如挂起的 `bash` 或脚本）容易成为孤儿进程残留，长期运行会导致进程堆积与内存升高。

## Consequences

- `src/platform/spawn.ts` 新增跨平台进程树启动与终止封装，供 `AntigravityAcpRun`、`CodexAppServerRun` 与 `ClaudeAdapter` 共用；短生命周期辅助命令（如版本探测、模型目录查询）维持原 `spawnProcess` 行为不变。
- `RunExecutor.stop()` 在 `run.stop()` 正常结束且进程已退出时静默收尾，不再无条件调用 `run.destroy?.()` 或记录 `run.forced-cleanup` 告警；告警重新准确对应真实的兜底强杀事件。
- Unix 下以 `detached: true` 启动的 Agent 进程不再与 Bridge 主进程共享前台进程组，Bridge 自身收到终止信号或正常退出时必须确保通过既有 shutdown 钩子停止所有活跃运行，避免留下孤儿进程组。
- 若 Agent 在**单轮运行**中启动了需要跨轮次存活的后台服务，只要本轮正常完成并自行退出就不会被误杀；若本轮被 `/stop` 或超时强制终止，未自行脱离进程组的子进程会随进程树一并清理。
