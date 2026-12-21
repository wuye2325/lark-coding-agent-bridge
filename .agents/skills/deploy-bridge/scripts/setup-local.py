#!/usr/bin/env python3
"""探测本机环境，生成不入 Git 的 .deploy-bridge.local.json。

已存在时直接跳过；--force 重新探测覆盖。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
CONFIG_PATH = REPO_ROOT / ".deploy-bridge.local.json"
CONFIG_KEYS = ("os", "python", "bridgeHome", "profiles", "restartScript", "tempDir")


def bridge_home():
    return Path(os.environ.get("LARK_CHANNEL_HOME") or Path.home() / ".lark-channel")


def profile_dirs(home):
    root = home / "profiles"
    if not root.is_dir():
        return []
    return sorted(p.name for p in root.iterdir() if p.is_dir())


def running(cli, names):
    found = []
    for name in names:
        try:
            out = subprocess.run(
                [cli, "status", "--profile", name],
                capture_output=True, text=True, timeout=20,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        if "正在后台运行" in out.stdout:
            found.append(name)
    return found


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true", help="重新探测并覆盖现有配置")
    args = parser.parse_args()

    if CONFIG_PATH.exists() and not args.force:
        print(f"已存在 {CONFIG_PATH}，跳过（改动用 --force）")
        return 0

    home = bridge_home()
    names = profile_dirs(home)
    cli = shutil.which("lark-channel-bridge")
    profiles = running(cli, names) if cli else []
    if not profiles:
        profiles = names
        print("警告：没有探测到在后台运行的 profile，已写入全部 profile 目录", file=sys.stderr)
    if not profiles:
        print(f"警告：{home}/profiles 下没有 profile 目录", file=sys.stderr)

    config = {
        "os": {"darwin": "darwin", "linux": "linux", "win32": "windows"}.get(sys.platform, sys.platform),
        "python": Path(sys.executable).name,
        "bridgeHome": str(home),
        "profiles": profiles,
        "restartScript": os.environ.get("LARK_BRIDGE_RESTART_SCRIPT") or None,
        "tempDir": tempfile.gettempdir(),
    }
    CONFIG_PATH.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已写入 {CONFIG_PATH}")
    for key in CONFIG_KEYS:
        print(f"  {key}: {config[key]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
