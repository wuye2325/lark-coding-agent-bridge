#!/usr/bin/env python3
"""部署后四项核验：ps、逐 profile status、日志三事件、全局产物时间戳与 HEAD。

仅依赖 Python 标准库，读取 .deploy-bridge.local.json（支持 LARK_CHANNEL_HOME 覆盖）。
四项全过退出 0，任一项失败退出 1。
"""
import argparse
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
CONFIG_PATH = REPO_ROOT / ".deploy-bridge.local.json"
WANTED_EVENTS = ("connected", "profile-online", "chats-fetched")


def load_config():
    if not CONFIG_PATH.is_file():
        return {}
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except ValueError:
        return {}


def resolve_paths():
    config = load_config()
    env_home = os.environ.get("LARK_CHANNEL_HOME")
    home = Path(env_home or config.get("bridgeHome") or Path.home() / ".lark-channel")
    profiles = [] if env_home else (config.get("profiles") or [])
    if not profiles and (home / "profiles").is_dir():
        profiles = sorted(p.name for p in (home / "profiles").iterdir() if p.is_dir())
    return home, profiles


def parse_old_pids(spec):
    """解析逗号分隔的旧 PID（支持 '123,456' 或 'claude=123,zhigao=456'）。"""
    all_old = set()
    by_profile = {}
    if not spec:
        return all_old, by_profile
    for item in spec.split(","):
        item = item.strip()
        if not item:
            continue
        if "=" in item:
            name, pid = item.split("=", 1)
            name, pid = name.strip(), pid.strip()
            if pid:
                by_profile[name] = pid
                all_old.add(pid)
        else:
            all_old.add(item)
    return all_old, by_profile


def run_cmd(cmd, timeout=20):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def parse_ps(cli):
    """返回 {pid_str: (bot_name, version)} 映射。"""
    proc = run_cmd([cli, "ps"])
    if proc.returncode != 0:
        return {}, proc.stdout + proc.stderr
    mapping = {}
    row_re = re.compile(r"^\s*\d+\s+\S+\s+(\d+)\s+(.+?)\s{2,}.+?\s{2,}(\S+)\s*$")
    for line in proc.stdout.splitlines():
        m = row_re.match(line)
        if m:
            pid, bot, version = m.group(1), m.group(2).strip(), m.group(3).strip()
            mapping[pid] = (bot, version)
    return mapping, proc.stdout


def check_status(cli, profile):
    proc = run_cmd([cli, "status", "--profile", profile])
    out = proc.stdout
    running = "正在后台运行" in out
    pid_m = re.search(r"进程 ID:\s*(\d+)", out)
    exit_m = re.search(r"上次退出码:\s*(\S+)", out)
    pid = pid_m.group(1) if pid_m else None
    exit_code = exit_m.group(1) if exit_m else "N/A"
    return running, pid, exit_code


def check_profile_logs(home, profile, since_epoch):
    files = sorted(
        glob.glob(str(home / "profiles" / profile / "logs" / "bridge-*.jsonl")),
        key=os.path.getmtime,
    )[-2:]
    seen = []
    for path in files:
        try:
            with open(path, encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    name = event.get("event")
                    if name not in WANTED_EVENTS:
                        continue
                    ts = event.get("ts")
                    ep = 0.0
                    if ts:
                        try:
                            ep = datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
                        except ValueError:
                            ep = 0.0
                    if since_epoch <= 0 or ep >= since_epoch - 2:
                        seen.append((name, ts or ""))
        except OSError:
            continue
    idx = 0
    for name, _ in seen:
        if idx < len(WANTED_EVENTS) and name == WANTED_EVENTS[idx]:
            idx += 1
    return idx == len(WANTED_EVENTS), seen


def check_artifact_and_head(since_epoch, expected_head):
    issues = []
    npm_cmd = shutil.which("npm")
    cli_js_path = None
    cli_js_mtime_str = "MISSING"
    if not npm_cmd:
        issues.append("找不到 npm 命令")
    else:
        npm_root = run_cmd([npm_cmd, "root", "-g"])
        if npm_root.returncode != 0:
            issues.append(f"npm root -g 失败: {npm_root.stderr.strip()}")
        else:
            cli_js_path = Path(npm_root.stdout.strip()) / "lark-channel-bridge" / "dist" / "cli.js"
            if not cli_js_path.is_file():
                issues.append(f"未找到全局产物: {cli_js_path}")
            else:
                mtime = cli_js_path.stat().st_mtime
                cli_js_mtime_str = datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M:%S")
                if since_epoch > 0 and mtime < since_epoch - 5:
                    issues.append(f"全局产物时间戳过旧 ({cli_js_mtime_str})")

    git_cmd = shutil.which("git")
    head = "UNKNOWN"
    if not git_cmd:
        issues.append("找不到 git 命令")
    else:
        git_proc = run_cmd([git_cmd, "-C", str(REPO_ROOT), "rev-parse", "--short", "HEAD"])
        if git_proc.returncode != 0:
            issues.append(f"获取 HEAD 失败: {git_proc.stderr.strip()}")
        else:
            head = git_proc.stdout.strip()
            if expected_head and not (head == expected_head or head.startswith(expected_head) or expected_head.startswith(head)):
                issues.append(f"HEAD 不匹配：实际 {head}，预期 {expected_head}")
    return cli_js_path, cli_js_mtime_str, head, issues


def main():
    parser = argparse.ArgumentParser(description="核验 bridge 部署结果（四项门禁）")
    parser.add_argument("--since", type=float, default=0.0, help="部署开始 epoch 秒（>0 时严格校验产物时间戳与日志）")
    parser.add_argument("--old-pids", default="", help="逗号分隔的旧 PID（支持 pid 或 profile=pid）")
    parser.add_argument("--expected-head", default="", help="预期 git rev-parse --short HEAD")
    parser.add_argument("--wait", type=int, default=30, help="等待日志三事件的最长秒数（0 为只查一次）")
    args = parser.parse_args()

    cli = shutil.which("lark-channel-bridge")
    if not cli:
        print("错误：找不到 lark-channel-bridge 命令", file=sys.stderr)
        return 1

    home, profiles = resolve_paths()
    if not profiles:
        print(f"错误：未发现 profile（检查 {CONFIG_PATH} 或 {home}/profiles）", file=sys.stderr)
        return 1

    old_all, old_by_profile = parse_old_pids(args.old_pids)
    ps_map, ps_raw = parse_ps(cli)
    if not ps_map:
        print("错误：lark-channel-bridge ps 未解析到任何运行中 bot：", file=sys.stderr)
        print(ps_raw, file=sys.stderr)
        return 1

    rows = []
    failures = []
    log_missing = []

    for p in profiles:
        running, pid, exit_code = check_status(cli, p)
        bot_info = ps_map.get(pid) if pid else None
        bot_name, version = bot_info if bot_info else ("-", "-")
        issues = []
        if not running:
            issues.append("未运行")
        if not pid or not bot_info:
            issues.append("PID 未在 ps 中匹配")
        if exit_code not in ("0", "N/A"):
            issues.append(f"上次退出码={exit_code}")
        if pid and (pid in old_all or old_by_profile.get(p) == pid):
            issues.append(f"PID 未更新(仍为旧 PID {pid})")
        rows.append([p, bot_name, pid or "-", version, exit_code, "pending", issues])

    # 项 3：轮询检查日志三事件
    deadline = time.time() + max(args.wait, 0)
    while True:
        log_missing = []
        for row in rows:
            ok, _ = check_profile_logs(home, row[0], args.since)
            row[5] = "OK" if ok else "MISSING"
            if not ok:
                log_missing.append(row[0])
        if not log_missing or time.time() >= deadline:
            break
        time.sleep(3)

    for row in rows:
        p, _, _, _, _, log_state, issues = row
        if log_state != "OK":
            issues.append("日志缺少 connected/profile-online/chats-fetched")
        if issues:
            failures.append(f"{p}: " + "；".join(issues))

    cli_js_path, cli_js_mtime_str, head, art_issues = check_artifact_and_head(args.since, args.expected_head)
    failures.extend(art_issues)

    # 输出汇总表
    print(f"bridge-home: {home}")
    print(f"HEAD: {head}  |  dist/cli.js: {cli_js_mtime_str} ({cli_js_path or 'N/A'})")
    print("-" * 92)
    print(f"{'Profile':<14} {'Bot':<28} {'PID':<8} {'Ver':<7} {'Exit':<6} {'Logs':<8} {'Status'}")
    print("-" * 92)
    for p, bot_name, pid, version, exit_code, log_state, issues in rows:
        status_str = "PASS" if not issues else "FAIL (" + "; ".join(issues) + ")"
        print(f"{p:<14} {bot_name[:26]:<28} {pid:<8} {version:<7} {exit_code:<6} {log_state:<8} {status_str}")
    print("-" * 92)

    if log_missing:
        for p in log_missing:
            print(f"提示：假成功请执行：lark-channel-bridge start --profile {p}", file=sys.stderr)

    if failures:
        print(f"VERIFY: FAIL ({len(failures)} 项未通过)", file=sys.stderr)
        for item in failures:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print(f"VERIFY: PASS ({len(rows)}/{len(rows)} profiles)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
