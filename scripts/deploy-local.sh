#!/usr/bin/env bash
set -euo pipefail

# 下班后手动执行：构建并安装当前 develop，再重启全部机器人后台服务。
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dry_run=false

# 单机配置：环境变量 > .deploy-bridge.local.json > 内置默认
local_config="$repo_dir/.deploy-bridge.local.json"
cfg_restart=""
cfg_profiles=""
if [[ -f "$local_config" ]] && command -v node >/dev/null 2>&1; then
  cfg_restart="$(node -e 'try{process.stdout.write(require(process.argv[1]).restartScript||"")}catch(e){}' "$local_config")"
  cfg_profiles="$(node -e 'try{process.stdout.write((require(process.argv[1]).profiles||[]).join(" "))}catch(e){}' "$local_config")"
fi
restart_script="${LARK_BRIDGE_RESTART_SCRIPT:-$cfg_restart}"
restart_profiles="${LARK_BRIDGE_PROFILES:-$cfg_profiles}"
launchd_service="${LARK_BRIDGE_LAUNCHD_SERVICE:-ai.lark-channel-bridge.bot.zhigao}"

case "${1:-}" in
  '') ;;
  --dry-run) dry_run=true ;;
  *) printf '用法：%s [--dry-run]\n' "$0" >&2; exit 2 ;;
esac
if (($# > 1)); then
  printf '用法：%s [--dry-run]\n' "$0" >&2
  exit 2
fi

cd "$repo_dir"
for command_name in git pnpm npm lark-channel-bridge; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf '错误：找不到命令 %s\n' "$command_name" >&2
    exit 127
  fi
done
# 重启方式：重启脚本 > 逐 profile restart（三平台通用） > launchctl（仅 macOS 兜底）
restart_mode=""
if [[ -n "$restart_script" && -f "$restart_script" ]]; then
  restart_mode=script
elif [[ -n "$restart_profiles" ]]; then
  restart_mode=profiles
elif command -v launchctl >/dev/null 2>&1 && launchctl list | grep -q "$launchd_service"; then
  restart_mode=launchctl
else
  printf '错误：没有可用的重启方式\n' >&2
  printf '提示：先运行 .claude/skills/deploy-bridge/scripts/setup-local.py 生成本机配置，或设置 LARK_BRIDGE_RESTART_SCRIPT / LARK_BRIDGE_PROFILES\n' >&2
  exit 1
fi
if [[ "$(git branch --show-current)" != develop ]]; then
  printf '错误：请在 develop 分支执行上线。\n' >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  printf '错误：工作区有未提交修改，请先提交再上线。\n' >&2
  exit 1
fi

if "$dry_run"; then
  printf '%s\n' \
    '仅预览，不执行构建、安装或重启：' \
    '1. pnpm typecheck' \
    '2. pnpm build' \
    '3. scripts/pack-release.sh（在临时目录应用 SDK 补丁并打包生产依赖）' \
    '4. npm install --global --ignore-scripts <生成的 tgz>' \
    "5. 重启机器人（方式：$restart_mode；脚本：${restart_script:-无}；profile：${restart_profiles:-无}）"
  exit 0
fi

release_dir="$(mktemp -d "${TMPDIR:-/tmp}/bridge-release.XXXXXX")"
trap 'rm -rf "$release_dir"' EXIT

printf '\n检查并构建 develop：\n'
pnpm typecheck
pnpm build

# 安装打包产物，避免全局 CLI 链接到工作区；跳过重复构建的生命周期脚本。
printf '\n打包并更新全局 Bridge：\n'
package_path="$(bash "$repo_dir/scripts/pack-release.sh" "$release_dir")"
npm install --global --ignore-scripts "$package_path"

printf '\n重启机器人后台服务（方式：%s）：\n' "$restart_mode"
case "$restart_mode" in
  script)
    bash "$restart_script"
    ;;
  profiles)
    failed=()
    for profile in $restart_profiles; do
      printf '\n===== 重启 %s =====\n' "$profile"
      if ! lark-channel-bridge restart --profile "$profile"; then
        printf '✗ %s 重启失败\n' "$profile" >&2
        failed+=("$profile")
      fi
    done
    if ((${#failed[@]} > 0)); then
      printf '\n以下 profile 重启失败：%s\n' "${failed[*]}" >&2
      exit 1
    fi
    ;;
  launchctl)
    printf '使用 launchctl 重启服务 %s\n' "$launchd_service"
    launchctl kickstart -k "gui/$(id -u)/$launchd_service"
    ;;
esac
printf '\n上线完成。\n'
