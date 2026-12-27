import type {
  ChildProcess,
  ChildProcessByStdio,
  SpawnOptions,
  SpawnSyncOptions,
} from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import crossSpawn from 'cross-spawn';

export function spawnProcess(
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions = {},
): ChildProcess {
  return crossSpawn(command, [...args], options);
}

/**
 * 启动可整树回收的子进程：
 * - Unix（Linux/macOS）以 `detached: true` 建立独立进程组（PGID === child.pid），不调用 unref；
 * - Windows 保持 `detached: false` 并隐藏控制台窗口，强杀时走 `taskkill /T /F`。
 */
export function spawnProcessTree(
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions = {},
): ChildProcess {
  const treeOptions: SpawnOptions =
    process.platform === 'win32'
      ? { ...options, detached: false, windowsHide: options.windowsHide ?? true }
      : { ...options, detached: true };
  return crossSpawn(command, [...args], treeOptions);
}

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
  runTaskkill?: (pid: number) => boolean;
}

function defaultRunTaskkill(pid: number): boolean {
  try {
    const killer = crossSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      // 异步忽略 taskkill 自身缺失或启动失败，避免未捕获异常。
    });
    killer.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * 终止子进程及其派生的整棵进程树：
 * - Unix 优先向负 PID（进程组）发信号，ESRCH 视为已退出，其他错误降级为单进程 kill；
 * - Windows 在 SIGKILL 阶段异步调用 `taskkill /pid <pid> /T /F`（不阻塞事件循环），失败时回退 `child.kill`。
 */
export function terminateProcessTree(
  child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>,
  signal: 'SIGTERM' | 'SIGKILL',
  options: TerminateProcessTreeOptions = {},
): boolean {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    if (signal === 'SIGKILL') {
      const runTaskkill = options.runTaskkill ?? defaultRunTaskkill;
      if (runTaskkill(pid)) return true;
    }
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }

  const killFn = options.kill ?? process.kill;
  try {
    killFn(-pid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
      return false;
    }
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }
}

export function spawnProcessSync(
  command: string,
  args: readonly string[] = [],
  options: SpawnSyncOptions = {},
) {
  return crossSpawn.sync(command, [...args], options);
}

export function mergeProcessEnv(
  base: NodeJS.ProcessEnv = process.env,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === key.toLowerCase()) {
        delete out[existing];
      }
    }
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function isWindowsCommandNotFoundLine(line: string): boolean {
  return (
    process.platform === 'win32' &&
    /is not recognized as an internal or external command|operable program or batch file/i.test(line)
  );
}

export type SpawnedProcessByStdio<
  Stdin extends Writable | null,
  Stdout extends Readable | null,
  Stderr extends Readable | null,
> = ChildProcessByStdio<Stdin, Stdout, Stderr>;
