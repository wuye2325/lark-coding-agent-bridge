---
name: deploy-bridge
description: 本工作区的上线流程——先确认飞书侧没有未结束的 run（有就守望到空闲），再执行 scripts/deploy-local.sh 更新全局 CLI 并重启机器人，最后逐项核验 bot 在线。用户说部署、上线、重新部署、重启所有/全部机器人、升级 bridge，或问现在有没有活跃的飞书任务时使用。
---

# 上线 bridge 与重启机器人

以下命令在仓库根目录执行。重启会强制结束正在运行的 run，所以先过第二步。机器相关事实全部放在 `.deploy-bridge.local.json`（Git 忽略），脚本读不到时才用默认值。

> **正式发版前置**：若本次部署包含代码迭代，先在开发机更新 `CHANGELOG.md` 的 `## [X.Y.Z]` 章节并提交，再执行 `bash scripts/release.sh <patch|minor|major|X.Y.Z> --push` 完成全量门禁、升版构建、实装 SDK 验活、annotated tag 与 GitHub Release，最后按目标节点串行执行以下上线流程。

## 一、生成本机配置

```bash
python3 .agents/skills/deploy-bridge/scripts/setup-local.py   # Windows 用 python
```

探测并写入 `.deploy-bridge.local.json`：`os`、`python`、`bridgeHome`、`profiles`（当前在后台运行的）、`restartScript`、`tempDir`。已存在会跳过，换机或改动 profile 后用 `--force` 重建。

完成标准：文件存在，`profiles` 与 `lark-channel-bridge ps` 列出的 bot 对得上。

## 二、更新并查活跃任务

```bash
git fetch origin
python3 .agents/skills/deploy-bridge/scripts/idle-check.py
```

落后 origin/develop 就先 `git pull --ff-only` 再重查。检查按配置里的 profiles 扫描，末行是 `STATE: idle`、`STATE: settling` 或 `STATE: active`。

判定口径：`started` 开一个 run，`completed`、`failed`、`forced-cleanup` 关它；没有 runId 的 `final`、`completed` 是收尾回执，不作判据。日志在 `<bridgeHome>/profiles/<profile>/logs/`。

完成标准：本地已是最新，且拿到当前状态。

## 三、分派

`STATE: idle` 直接进第四步。

`STATE: settling` 是刚有 run 启动、尚未静默满三分钟，按等待处理，不用问用户。

`STATE: active` 时，先把 run 和所属群列给用户，问「等它跑完还是立刻部署」，推荐等它跑完。要等就后台起守望：

```bash
python3 .agents/skills/deploy-bridge/scripts/idle-check.py --watch
```

完成标准：守望输出 `IDLE` 后再跑一次一次性检查，确认 open run 为 0 才进第四步。

## 四、部署

```bash
DEPLOY_EPOCH=$(date +%s)
bash scripts/deploy-local.sh > "${TMPDIR:-/tmp}/bridge-deploy-$(date +%Y%m%d-%H%M%S).log" 2>&1
```

脚本自己卡前置：在 develop 分支、工作区干净、所需命令存在，默认先跑 `idle-check.py`（非 `idle` 中止，确认强制时传 `--force`），并在 `pnpm-lock.yaml` 更新或缺少 `node_modules` 时自动执行 `pnpm install --frozen-lockfile`。重启方式按「环境变量 > 本机配置 > 默认」选择：配置里 `restartScript` 指向的脚本存在就用它，否则逐个 `lark-channel-bridge restart --profile`。Windows 在 Git Bash 里执行，仓库的构建与打包脚本本身是 bash。

完成标准：日志出现「上线完成。」且没有「重启失败」。

## 五、核验

运行一键核验脚本（四项全过返回 0）：

```bash
python3 .agents/skills/deploy-bridge/scripts/verify-deploy.py --since "$DEPLOY_EPOCH"
# 可选附加参数：--old-pids "p1=123,p2=456" --expected-head "$(git rev-parse --short HEAD)" --wait 30
```

四项完成标准：

1. `lark-channel-bridge ps` 的 bot 与配置里的 profiles 一一对应，PID 全部是新的。
2. 每个 profile 逐个 `lark-channel-bridge status --profile <p>`，都显示正在后台运行且上次退出码 0（无该行的平台记 `N/A`）。
3. 各 profile 日志在部署时刻之后依次出现 `connected`、`profile-online`、`chats-fetched`。
4. 全局产物 `"$(npm root -g)/lark-channel-bridge/dist/cli.js"` 的时间戳是本次构建，`git rev-parse --short HEAD` 与部署前一致。

## 六、收尾

报告各 bot 的 PID 表、版本、HEAD、日志路径与未决事项；部署日志留在临时目录便于回溯，其他临时文件删掉。

`restart` 打印「已重新连接」却在 30 秒内没连上的 profile 是假成功，用 `lark-channel-bridge start --profile <p>` 重写 plist 或服务定义并等它连接。
