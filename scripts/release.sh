#!/usr/bin/env bash
set -euo pipefail

# 正式发版脚本（0-Token 确定性门禁）：
# 干净 develop 检查 -> ci:local -> 升版并构建 -> verify-release.sh 真实安装包验活 ->
# 校验 CHANGELOG.md 含目标版本 -> commit + annotated tag -> （可选）push 与 GitHub Release。
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo_slug="${RELEASE_GH_REPO:-wuye2325/lark-coding-agent-bridge}"

version_arg=""
do_push=false
dry_run=false
skip_gh_release=false

for arg in "$@"; do
  case "$arg" in
    --push) do_push=true ;;
    --dry-run) dry_run=true ;;
    --skip-gh-release) skip_gh_release=true ;;
    -h|--help)
      printf '用法：%s <patch|minor|major|X.Y.Z> [--push] [--dry-run] [--skip-gh-release]\n' "$0"
      exit 0
      ;;
    -*)
      printf '错误：未知参数 %s\n' "$arg" >&2
      exit 2
      ;;
    *)
      if [[ -n "$version_arg" ]]; then
        printf '错误：只能指定一个版本参数（已收到 %s 和 %s）\n' "$version_arg" "$arg" >&2
        exit 2
      fi
      version_arg="$arg"
      ;;
  esac
done

if [[ -z "$version_arg" ]]; then
  printf '用法：%s <patch|minor|major|X.Y.Z> [--push] [--dry-run] [--skip-gh-release]\n' "$0" >&2
  exit 2
fi

cd "$repo_dir"

required_cmds=(git pnpm npm node)
if "$do_push" && ! "$skip_gh_release"; then
  required_cmds+=(gh)
fi
for command_name in "${required_cmds[@]}"; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    printf '错误：找不到命令 %s\n' "$command_name" >&2
    exit 127
  fi
done

if [[ "$(git branch --show-current)" != "develop" ]]; then
  printf '错误：请在 develop 分支执行发版。\n' >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  printf '错误：工作区有未提交修改，请先提交再发版。\n' >&2
  exit 1
fi

git fetch origin --tags
behind_count="$(git rev-list --count HEAD..origin/develop)"
if ((behind_count > 0)); then
  printf '错误：当前 develop 落后 origin/develop %d 个提交，请先 git pull --ff-only。\n' "$behind_count" >&2
  exit 1
fi

current_version="$(node -e 'console.log(require("./package.json").version)')"
next_version="$(node -e '
  const cur = process.argv[1];
  const arg = process.argv[2];
  const semver = /^(\d+)\.(\d+)\.(\d+)$/;
  const m = semver.exec(cur);
  if (!m) { console.error(`当前版本号不是合法 X.Y.Z: ${cur}`); process.exit(1); }
  const [maj, min, pat] = m.slice(1).map(Number);
  if (arg === "major") console.log(`${maj + 1}.0.0`);
  else if (arg === "minor") console.log(`${maj}.${min + 1}.0`);
  else if (arg === "patch") console.log(`${maj}.${min}.${pat + 1}`);
  else if (semver.test(arg)) console.log(arg);
  else { console.error(`不支持的版本参数: ${arg}（请传 patch|minor|major|X.Y.Z）`); process.exit(1); }
' "$current_version" "$version_arg")"

tag_name="v${next_version}"
if git rev-parse -q --verify "refs/tags/${tag_name}" >/dev/null 2>&1; then
  printf '错误：tag %s 已存在。\n' "$tag_name" >&2
  exit 1
fi
if [[ "$next_version" == "$current_version" ]]; then
  printf '错误：目标版本 %s 与当前 package.json 版本相同。\n' "$next_version" >&2
  exit 1
fi

if [[ ! -f "$repo_dir/CHANGELOG.md" ]] || ! grep -qE "^## \[${next_version//./\\.}\]" "$repo_dir/CHANGELOG.md"; then
  printf '错误：CHANGELOG.md 缺少 "## [%s]" 版本章节，请先补齐更新日志。\n' "$next_version" >&2
  exit 1
fi

if "$dry_run"; then
  printf '%s\n' \
    "仅预览，不修改文件、不提交、不推送：" \
    "当前版本：${current_version} -> 目标版本：${next_version}（tag：${tag_name}）" \
    "1. 校验 CHANGELOG.md 含 ## [${next_version}]（已通过）" \
    "2. 执行 pnpm ci:local（git diff --check && pnpm test && pnpm typecheck && pnpm build）" \
    "3. 更新 package.json version -> ${next_version} 并重新执行 pnpm build" \
    "4. 执行 bash scripts/verify-release.sh 并核对实装 CLI --version === ${next_version}" \
    "5. 提交 chore(release): ${tag_name} 并打 annotated tag ${tag_name}" \
    "6. $(if "$do_push"; then printf '推送 origin develop 与 %s' "$tag_name"; else printf '跳过推送（未传 --push）'; fi)" \
    "7. $(if "$do_push" && ! "$skip_gh_release"; then printf '创建 GitHub Release %s（仓库：%s）' "$tag_name" "$repo_slug"; else printf '跳过 GitHub Release'; fi)"
  exit 0
fi

printf '\n[1/5] 运行全量本地 CI 门禁（pnpm ci:local）：\n'
pnpm ci:local

printf '\n[2/5] 更新 package.json 版本号：%s -> %s，并重新构建：\n' "$current_version" "$next_version"
node -e '
  const fs = require("node:fs");
  const next = process.argv[1];
  const raw = fs.readFileSync("package.json", "utf8");
  const pkg = JSON.parse(raw);
  pkg.version = next;
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n", "utf8");
' "$next_version"
pnpm build

printf '\n[3/5] 验证真实打包安装产物（scripts/verify-release.sh）：\n'
verify_log="$(mktemp "${TMPDIR:-/tmp}/bridge-release-verify.XXXXXX")"
notes_file="$(mktemp "${TMPDIR:-/tmp}/bridge-release-notes.XXXXXX")"
trap 'rm -f "$verify_log" "$notes_file"' EXIT

bash "$repo_dir/scripts/verify-release.sh" | tee "$verify_log"
cli_version="$(tail -n 5 "$verify_log" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | tail -n 1 || true)"
if [[ "$cli_version" != "$next_version" ]]; then
  printf '错误：实装 CLI --version 输出为 "%s"，预期 "%s"。\n' "$cli_version" "$next_version" >&2
  exit 1
fi

printf '\n[4/5] 提交升版并打 annotated tag %s：\n' "$tag_name"
git add package.json
git commit -m "chore(release): ${tag_name}"
git tag -a "$tag_name" -m "Release ${tag_name}"

if "$do_push"; then
  printf '\n[5/5] 推送 develop 与 %s：\n' "$tag_name"
  git push origin develop "$tag_name"
  if ! "$skip_gh_release"; then
    node -e '
      const fs = require("node:fs");
      const version = process.argv[1];
      const text = fs.readFileSync("CHANGELOG.md", "utf8");
      const escaped = version.replace(/\./g, "\\.");
      const re = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n`, "m");
      const match = re.exec(text);
      if (!match) {
        console.error(`无法从 CHANGELOG.md 提取 ${version} 章节`);
        process.exit(1);
      }
      const rest = text.slice(match.index + match[0].length);
      const nextHeading = rest.search(/^## /m);
      const body = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
      fs.writeFileSync(process.argv[2], body + "\n", "utf8");
    ' "$next_version" "$notes_file"
    gh release create "$tag_name" \
      --repo "$repo_slug" \
      --title "$tag_name" \
      --notes-file "$notes_file"
  fi
fi

printf '\n发版完成：%s\n' "$tag_name"
