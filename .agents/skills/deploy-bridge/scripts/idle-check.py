#!/usr/bin/env python3
"""判定 bridge 各 profile 是否还有未结束的 run。

profile 集合与 bridge 主目录取自 .deploy-bridge.local.json（环境变量优先）。
一次性模式输出状态后退出：0 空闲 / 1 有未结束 run / 2 刚有 run 启动，尚未静默 / 4 找不到 profile。
--watch 轮询到空闲，超时退出 3。
"""
import argparse
import glob
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

CLOSE = {"completed", "failed", "forced-cleanup"}
REPO_ROOT = Path(__file__).resolve().parents[4]
CONFIG_PATH = REPO_ROOT / ".deploy-bridge.local.json"


def load_config():
    if not CONFIG_PATH.is_file():
        return {}
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except ValueError:
        return {}


def paths():
    config = load_config()
    env_home = os.environ.get("LARK_CHANNEL_HOME")
    home = Path(env_home or config.get("bridgeHome") or Path.home() / ".lark-channel")
    profiles = []
    if not env_home:
        profiles = config.get("profiles") or []
    if not profiles and (home / "profiles").is_dir():
        profiles = sorted(p.name for p in (home / "profiles").iterdir() if p.is_dir())
    return home, profiles


def epoch(ts):
    try:
        return datetime.fromisoformat(ts).timestamp()
    except (TypeError, ValueError):
        return 0.0


def scan(home, profiles):
    """返回 [(profile, runId, chatId, startedAt)] 与最近一次 run 启动的 epoch。"""
    open_runs, last_start = [], 0.0
    for profile in profiles:
        files = sorted(glob.glob(str(home / "profiles" / profile / "logs" / "bridge-*.jsonl")),
                       key=os.path.getmtime)[-2:]
        started, closed = {}, set()
        for path in files:
            try:
                fh = open(path, encoding="utf-8")
            except OSError:
                continue
            with fh:
                for line in fh:
                    if '"runId"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    name, rid = event.get("event"), event.get("runId")
                    if not rid:
                        continue
                    if name == "started":
                        started[rid] = (event.get("chatId"), event.get("ts"))
                        last_start = max(last_start, epoch(event.get("ts")))
                    elif name in CLOSE:
                        closed.add(rid)
        for rid, (chat, ts) in started.items():
            if rid not in closed:
                open_runs.append((profile, rid, chat, ts))
    return open_runs, last_start


def report(home, profiles, open_runs, last_start, quiet_window):
    settled = not open_runs and time.time() - last_start >= quiet_window
    print(f"bridge-home: {home}")
    for profile in profiles:
        runs = [r for r in open_runs if r[0] == profile]
        print(f"{profile:<12} {'active ' + str(len(runs)) if runs else 'idle'}")
        for _, rid, chat, ts in runs:
            print(f"             {rid[:8]}  chat={chat}  since={ts}")
    quiet = int(time.time() - last_start)
    last = f"{datetime.fromtimestamp(last_start):%H:%M:%S}" if last_start else "无"
    print(f"last-start: {last}  quiet={quiet}s  window={quiet_window}s")
    if open_runs:
        print("STATE: active")
        return 1
    if not settled:
        print("STATE: settling")
        return 2
    print("STATE: idle")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch", action="store_true", help="轮询到空闲为止")
    parser.add_argument("--quiet-window", type=int, default=180, help="判定静默所需的秒数")
    parser.add_argument("--interval", type=int, default=30, help="轮询间隔秒数")
    parser.add_argument("--timeout", type=int, default=4 * 3600, help="守望最长秒数")
    args = parser.parse_args()

    home, profiles = paths()
    if not profiles:
        print(f"未发现 profile：检查 {CONFIG_PATH} 的 profiles 或 {home}/profiles", file=sys.stderr)
        return 4

    if not args.watch:
        return report(home, profiles, *scan(home, profiles), args.quiet_window)

    deadline = time.time() + args.timeout
    while True:
        open_runs, last_start = scan(home, profiles)
        quiet = int(time.time() - last_start)
        print(f"[{datetime.now():%H:%M:%S}] open={len(open_runs)} quiet={quiet}s", flush=True)
        if not open_runs and time.time() - last_start >= args.quiet_window:
            print("IDLE", flush=True)
            return 0
        if time.time() >= deadline:
            print("TIMEOUT", file=sys.stderr, flush=True)
            return 3
        time.sleep(args.interval)


if __name__ == "__main__":
    sys.exit(main())
