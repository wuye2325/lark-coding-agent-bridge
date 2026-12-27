# Issue #31：Agent 退场宽限、`forced-cleanup` 语义修正与跨平台进程树回收实施计划

> 状态：经 `/grill-with-docs #31` 对齐完成，待方案自审确认后实施。架构决策见 [`docs/adr/0003-agent-process-tree-teardown.md`](../docs/adr/0003-agent-process-tree-teardown.md)，对应 GitHub Issue `#31`。

## Context

2026-12-27 `profiles/agy/logs/bridge-20261227.jsonl` 实测数据（全天 48 轮已结束的 `antigravity` 运行）与源码核查确认了三层真相：

1. **4 次告警全部为进程自行 `code=0` 正常退场，0 次真正强杀**：44 轮在 `done` 后 `663–1856ms` 内退出；触发告警的 4 轮（`0h04h85u` / `1aa144uz` / `z2p55f9e` / `xbvpvq5n`）均卡在 `done` 后 `3024–3030ms` 以 `code=0, signal=null` 自行退出，期间未触发过一次 `stop-sigterm` 或 `stop-sigkill`，且 `pool.released` 与结果卡片发出均早于超时告警，未阻塞用户体感。
2. **三处代码问题叠加导致频繁告警与低效退场**：
   - `src/runtime/run-executor.ts` 的 `DEFAULT_POST_DONE_EXIT_GRACE_MS` 为 `2000ms`，短于 `agy acp` 偶发的 ~3s 退场收尾时间。
   - `src/agent/antigravity/acp-run.ts` 的 `performStop()` 在已发出 `done` 且关闭 stdin（`terminating === true`）后，仍向已关闭的管道发送 `session/cancel` 并干等 `cancelWaitMs`（`40% * stopGraceMs`）与 `eofWaitMs`（`400ms`）；`src/agent/codex/app-server.ts` 在 `terminating === true` 时同样会多等 `eofWaitMs`（`100ms`）。
   - `src/runtime/run-executor.ts` 的 `stop()` 中，`.finally(() => void reap())` 无论 `run.stop()` 后进程是否已正常退出，均无条件调用 `run.destroy?.()` 并记录 `warn: run.forced-cleanup`。
3. **跨平台孤儿进程防护缺口**：`src/platform/spawn.ts` 及三大 Agent 适配器（`antigravity`、`claude`、`codex`）目前仅通过 `child.kill()` 杀主进程 PID，未按进程组/进程树启动与回收；当真正触发 `/stop`、**无进展超时**或退场卡死强杀时，Agent 拉起的工具子进程（如挂起的 `bash` 或脚本）可能残留。

已锁定的决策（Q1–Q8）：
- **范围**：四项内容在 `#31` 内一次落地——退场宽限调优、`forced-cleanup` 语义收窄、终结态 `stop()` 防空等、以及跨平台进程树连坐回收。
- **退场宽限**：`DEFAULT_POST_DONE_EXIT_GRACE_MS` 统一由 `2000ms` 提升至 `5000ms`（保留 `RunExecutorDeps` 注入覆写）。
- **`forced-cleanup` 边界**：仅在 `run.stop()` 抛异常、或等待 `stopReapGraceMs` / 总兜底超时后进程仍未退出时，才调用 `run.destroy?.()` 并记录 `warn: run.forced-cleanup`。
- **终结态停止路径**：`AntigravityAcpRun` 与 `CodexAppServerRun` 在 `terminating === true` 时跳过取消请求与重复 EOF 等待，直接进入进程树 `SIGTERM` → 宽限等待 → `SIGKILL`。
- **进程树连坐范围与时机**：封装跨平台进程树启动/回收（Unix 进程组 + Windows `taskkill /T /F`），统一接入 `antigravity`、`claude`、`codex` 三家运行进程（不改短命辅助探测命令）；仅在需要停止/强杀时连坐清理整棵进程树，正常自行退出的不额外扫荡，避免误杀 Agent 故意启动的后台长期服务。

## Approach

### 模块 1：跨平台进程树启动与回收封装 — `src/platform/spawn.ts`

- 新增 `spawnProcessTree(command, args, options)`：
  - Unix（`process.platform !== 'win32'`）：注入 `detached: true` 让子进程成为独立进程组 leader（`PGID === child.pid`），不调用 `child.unref()` 保持受 Bridge 生命周期管理。
  - Windows（`process.platform === 'win32'`）：保持 `detached: false` 并设置 `windowsHide: true`，避免弹出控制台窗口。
- 新增 `terminateProcessTree(child, signal: 'SIGTERM' | 'SIGKILL', options?)`：
  - 若 `child.pid === undefined` 或 `child.exitCode !== null || child.signalCode !== null`，直接返回 `false`（no-op）。
  - Unix：优先 `process.kill(-child.pid, signal)`；捕获 `ESRCH` 视为已退出；若遇 `EPERM` 等非 `ESRCH` 错误，降级回退 `child.kill(signal)`（同样安全吞掉 `ESRCH`）。
  - Windows：
    - `SIGTERM`：先尝试 `child.kill('SIGTERM')`（Windows 控制台进程无原生 SIGTERM，温和阶段靠各适配器协议取消与关闭 stdin）；
    - `SIGKILL`：异步启动 `spawnProcess('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })`（不阻塞单线程 Bridge 事件循环，忽略子进程 `error` 事件并在同步抛出异常时回退 `child.kill('SIGKILL')`）。
  - 支持注入依赖（`platform` / `kill` / `runTaskkill`）以便在 Linux 环境下也能完整单测 Windows 与 Unix 两条分支。

### 模块 2：三家 Agent 适配器接入进程树与终结态防空等

- **`src/agent/antigravity/acp-run.ts`**：
  - 构造子进程改用 `spawnProcessTree`。
  - `performStop()`：若 `this.terminating` 为 `true`（已发终态事件并已关闭 stdin），跳过 `session/cancel` 通知与 `eofWaitMs` 等待，直接用全部 `remainingMs()` 进入 `terminateProcessTree(this.child, 'SIGTERM')` → `waitForExit(remainingMs())` → `terminateProcessTree(this.child, 'SIGKILL')`。
  - `destroy()` 与 Windows command-not-found 早退路径改用 `terminateProcessTree(this.child, 'SIGKILL')`。
- **`src/agent/codex/app-server.ts`**：
  - 构造子进程改用 `spawnProcessTree`。
  - `performStop()`：若 `this.terminating` 为 `true`，跳过 `waitForTurnStart`、`turn/interrupt` 与 `eofWaitMs`，直接进入 `terminateProcessTree(this.child, 'SIGTERM')` → `waitForExit(remainingMs())` → `terminateProcessTree(this.child, 'SIGKILL')`。
  - `destroy()`、Windows command-not-found 早退及 `emitEnrichedFailure` 中的 `SIGTERM` 改用 `terminateProcessTree`。
- **`src/agent/claude/adapter.ts`**：
  - 构造子进程改用 `spawnProcessTree`。
  - `stop()` 中的 `SIGTERM`/`SIGKILL`、`destroy()` 及 Windows command-not-found 早退改用 `terminateProcessTree`。
- **Bridge 关闭链路核查**：`src/bot/channel.ts:758` 在 `disconnect()` / `SIGINT` / `SIGTERM` 时会执行 `activeRuns.stopAll()`，经由 `managedRun.stop()` → `run.stop()` → `terminateProcessTree` 统一回收所有 `detached: true` 进程组。

### 模块 3：`RunExecutor` 退场宽限与 `forced-cleanup` 语义收窄 — `src/runtime/run-executor.ts`

- 将 `DEFAULT_POST_DONE_EXIT_GRACE_MS` 从 `2000` 提升至 `5000`（测试仍通过 `RunExecutorDeps.postDoneExitGraceMs` 覆写）。
- `recoveredEvents()` 内 `session-fallback`（414 行）与 `transport-retry`（435 行）两处失败重试前的旧进程清理维持 `waitForExit(2000)` + `run.destroy?.()` 快速回收，避免拉长自动重试延迟（且 `destroy()` 接入进程树后可连坐回收）。
- 修正 `stop()` 内 `reap()` 触发条件：
  - `reap(forced: boolean)` 仅在 `forced === true` 时调用 `run.destroy?.()` 并记录 `log.warn('run', 'forced-cleanup', dimensions)`。
  - `reapTimer` 超时 → `reap(true)`；
  - `run.stop()` 抛异常 → `reap(true)`；
  - `run.stop()` 正常完成后检查 `const exited = await run.waitForExit(this.stopReapGraceMs)`：若 `exited === true` 则 `reap(false)`（静默收尾），否则 `reap(true)`（兜底强杀并告警）。

## Affected Files & Blast Radius

- `src/platform/spawn.ts` — 新增 `spawnProcessTree` / `terminateProcessTree`（不影响现有 `spawnProcess` / `spawnProcessSync` 调用方）。
- `src/runtime/run-executor.ts` — 调整 `DEFAULT_POST_DONE_EXIT_GRACE_MS` 与 `stop()` 中 `reap(forced)` 分支。
- `src/agent/antigravity/acp-run.ts` — 接入进程树 + 终结态 `performStop()` 跳过无效取消与 EOF 等待。
- `src/agent/codex/app-server.ts` — 接入进程树 + 终结态 `performStop()` 跳过无效等待。
- `src/agent/claude/adapter.ts` — 接入进程树。
- `docs/adr/0003-agent-process-tree-teardown.md` — 已落盘。
- 测试文件：
  - 新增 `tests/unit/platform/spawn-tree.test.ts`（Unix 进程组连坐回收 + Windows `taskkill /T /F` 分支单测）
  - 更新 `tests/unit/runtime/run-executor.test.ts` 或 `tests/integration/executor/run-executor.test.ts`（验证 5s 默认宽限、优雅停止不报 `forced-cleanup`、停止失败/超时才调 `destroy()` 并报 `forced-cleanup`）
  - 更新 `tests/process/` 对应适配器进程测试（验证真实子进程 + 孙进程在 `stop()` / `destroy()` 后无孤儿残留，且正常退出不误杀进程组；验证 `AntigravityAcpRun` 与 `CodexAppServerRun` 在 `done` 后 `stop()` 跳过取消请求直接进入 `SIGTERM`）。

## Verification Plan

1. **单元测试**：`pnpm test:unit` — 覆盖 `spawnProcessTree` / `terminateProcessTree`（含 Unix 负 PID、ESRCH/EPERM 回退、Windows `taskkill /T /F` mock）与 `RunExecutor` `forced-cleanup` 正反例。
2. **进程与集成测试**：`pnpm test:process && pnpm test:integration` — 在真实子进程中拉起 `sleep` 孙进程，实测 `stop()` / `destroy()` 后主进程与孙进程均彻底消失；实测正常退场在宽限内不触发 `post-done-exit-timeout` 与 `forced-cleanup`。
3. **全量门禁**：`pnpm ci:local`（`git diff --check && pnpm test && pnpm typecheck && pnpm build`）。
4. **真机部署后观测**：按 `scripts/deploy-local.sh` 重启本机 `agy` profile，跑数轮真实对话确认 `bridge-*.jsonl` 不再出现正常退场误报的 `post-done-exit-timeout` / `forced-cleanup`，并用 `/stop` 实测中断包含子命令的运行后 `ps` 无孤儿残留。
