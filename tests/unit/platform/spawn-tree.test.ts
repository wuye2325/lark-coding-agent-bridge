import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnProcessTree, terminateProcessTree } from '../../../src/platform/spawn';

const spawnedChildren: ChildProcess[] = [];

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    terminateProcessTree(child, 'SIGKILL');
  }
});

function fakeChild(overrides: Partial<ChildProcess> = {}): ChildProcess {
  return {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
    ...overrides,
  } as unknown as ChildProcess;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitUntilDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

describe('spawnProcessTree / terminateProcessTree', () => {
  it('returns false without signaling when child has already exited or has no pid', () => {
    const kill = vi.fn();
    const exited = fakeChild({ exitCode: 0 });
    const noPid = fakeChild({ pid: undefined });

    expect(terminateProcessTree(exited, 'SIGTERM', { platform: 'linux', kill })).toBe(false);
    expect(terminateProcessTree(noPid, 'SIGKILL', { platform: 'linux', kill })).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(exited.kill).not.toHaveBeenCalled();
  });

  it('signals the negative process-group pid on Unix and falls back on non-ESRCH error', () => {
    const child = fakeChild({ pid: 9001 });
    const kill = vi.fn();

    expect(terminateProcessTree(child, 'SIGTERM', { platform: 'linux', kill })).toBe(true);
    expect(kill).toHaveBeenCalledWith(-9001, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();

    const eperm = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    const killEperm = vi.fn(() => {
      throw eperm;
    });
    expect(terminateProcessTree(child, 'SIGKILL', { platform: 'darwin', kill: killEperm })).toBe(true);
    expect(killEperm).toHaveBeenCalledWith(-9001, 'SIGKILL');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('treats ESRCH on Unix process group as already exited without falling back', () => {
    const child = fakeChild({ pid: 9002 });
    const esrch = Object.assign(new Error('No such process'), { code: 'ESRCH' });
    const kill = vi.fn(() => {
      throw esrch;
    });

    expect(terminateProcessTree(child, 'SIGTERM', { platform: 'linux', kill })).toBe(false);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('uses async taskkill /T /F for SIGKILL on Windows and falls back to child.kill on spawn error', () => {
    const child = fakeChild({ pid: 7777 });
    const runTaskkill = vi.fn(() => true);

    expect(terminateProcessTree(child, 'SIGTERM', { platform: 'win32', runTaskkill })).toBe(true);
    expect(runTaskkill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    expect(terminateProcessTree(child, 'SIGKILL', { platform: 'win32', runTaskkill })).toBe(true);
    expect(runTaskkill).toHaveBeenCalledWith(7777);

    const failingTaskkill = vi.fn(() => false);
    const child2 = fakeChild({ pid: 7778 });
    expect(
      terminateProcessTree(child2, 'SIGKILL', { platform: 'win32', runTaskkill: failingTaskkill }),
    ).toBe(true);
    expect(failingTaskkill).toHaveBeenCalledWith(7778);
    expect(child2.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.skipIf(process.platform === 'win32')(
    'reaps both the child and its spawned grandchild process on Unix',
    async () => {
      const helperScript = `
        const { spawn } = require('node:child_process');
        const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        console.log(String(grand.pid));
        setInterval(() => {}, 1000);
      `;
      const child = spawnProcessTree(process.execPath, ['-e', helperScript], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      spawnedChildren.push(child);

      const rl = createInterface({ input: child.stdout! });
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for grandchild pid')), 3000);
        rl.once('line', (line) => {
          clearTimeout(timer);
          resolve(Number(line.trim()));
        });
      });
      rl.close();

      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(child.pid!)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      expect(terminateProcessTree(child, 'SIGKILL')).toBe(true);
      expect(await waitUntilDead(child.pid!)).toBe(true);
      expect(await waitUntilDead(grandchildPid)).toBe(true);
    },
  );
});
