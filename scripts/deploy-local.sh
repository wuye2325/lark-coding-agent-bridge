#!/usr/bin/env bash
set -euo pipefail

# 下班后手动执行：构建并安装当前 develop，再重启全部机器人后台服务。
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dry_run=false

# 重启脚本路径：优先环境变量，其次默认值（兼容旧配置），最后回退到 launchctl 直接重启
restart_script="${LARK_BRIDGE_RESTART_SCRIPT:-/Users/wuye/Downloads/legal-fde/scripts/restart-all-bots.sh}"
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
# 检查重启方式：脚本存在则用脚本，否则检查 launchctl 服务是否可用
use_launchctl_fallback=false
if [[ ! -f "$restart_script" ]]; then
  if launchctl list | grep -q "$launchd_service"; then
    use_launchctl_fallback=true
  else
    printf '错误：找不到机器人重启脚本 %s，且 launchd 服务 %s 未运行\n' "$restart_script" "$launchd_service" >&2
    printf '提示：设置环境变量 LARK_BRIDGE_RESTART_SCRIPT 指向重启脚本，或确保 launchd 服务已加载\n' >&2
    exit 1
  fi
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
    "5. 重启机器人（优先使用脚本 $restart_script，不存在时回退到 launchctl kickstart $launchd_service）"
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

printf '\n重启机器人后台服务：\n'
if "$use_launchctl_fallback"; then
  printf '使用 launchctl 重启服务 %s\n' "$launchd_service"
  launchctl kickstart -k "gui/$(id -u)/$launchd_service"
else
  bash "$restart_script"
fi
printf '\n上线完成。\n'
