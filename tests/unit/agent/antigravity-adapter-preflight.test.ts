import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveAntigravityBinary: vi.fn(),
  checkAgentAvailability: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('../../../src/agent/antigravity/binary', () => ({
  AGY_PROBE_ENV: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  antigravitySessionExists: vi.fn(() => false),
  resolveAntigravityBinary: mocks.resolveAntigravityBinary,
}));

vi.mock('../../../src/agent/preflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/agent/preflight')>();
  return {
    ...actual,
    checkAgentAvailability: mocks.checkAgentAvailability,
  };
});

vi.mock('node:child_process', () => ({
  execFile: mocks.execFile,
}));

import { AntigravityAdapter } from '../../../src/agent/antigravity/adapter';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AntigravityAdapter.checkAvailability', () => {
  it('injects AGY_CLI_DISABLE_AUTO_UPDATE=true and reports agent-not-authenticated when logged out', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'Not signed in');
    });

    const adapter = new AntigravityAdapter();
    const res = await adapter.checkAvailability();

    expect(mocks.checkAgentAvailability).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'antigravity',
        env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
      }),
    );
    expect(mocks.execFile).toHaveBeenCalledWith(
      '/mock/bin/agy',
      ['login', '--status'],
      expect.objectContaining({
        env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
      }),
      expect.any(Function),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostic.code).toBe('agent-not-authenticated');
      expect(res.diagnostic.agentId).toBe('antigravity');
    }
  });

  it('returns agent-version-check-timeout when login --status times out instead of misclassifying as logged out', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }), '', '');
    });

    const adapter = new AntigravityAdapter();
    const res = await adapter.checkAvailability();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostic.code).toBe('agent-version-check-timeout');
    }
  });

  it('returns ok=true with version when signed in', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(null, 'Signed in as user@example.com (Google OAuth).', '');
    });

    const adapter = new AntigravityAdapter();
    const res = await adapter.checkAvailability();
    expect(res).toEqual({ ok: true, version: '1.6.4' });
  });

  it('classifies network errors from login --status as agent-auth-check-failed instead of version-check-nonzero-exit', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(
        Object.assign(new Error('exit 1'), { code: 1 }),
        '',
        'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": context deadline exceeded',
      );
    });

    const adapter = new AntigravityAdapter();
    const res = await adapter.checkAvailability();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostic.code).toBe('agent-auth-check-failed');
      expect(res.diagnostic.args).toEqual(['login', '--status']);
      expect(res.diagnostic.exitCode).toBe(1);
      expect(res.diagnostic.stderrExcerpt).toContain('oauth2.googleapis.com');
    }
  });

  it('caches successful auth checks within TTL and refreshes after expiry without caching failures', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-27T16:00:00Z'));
      mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
      mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
      let callCount = 0;
      mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
        callCount += 1;
        if (callCount === 1) {
          cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'Post "https://oauth2.googleapis.com/token": EOF');
          return;
        }
        cb(null, 'Signed in as user@example.com (Google OAuth).', '');
      });

      const adapter = new AntigravityAdapter({ authCacheTtlMs: 60_000 });

      // First call fails -> must not be cached
      const failed = await adapter.checkAvailability();
      expect(failed.ok).toBe(false);
      expect(mocks.execFile).toHaveBeenCalledTimes(1);

      // Second call succeeds -> cached for TTL
      const ok1 = await adapter.checkAvailability();
      expect(ok1).toEqual({ ok: true, version: '1.6.4' });
      expect(mocks.execFile).toHaveBeenCalledTimes(2);

      // Third call within TTL -> skips login --status
      vi.advanceTimersByTime(30_000);
      const ok2 = await adapter.checkAvailability();
      expect(ok2).toEqual({ ok: true, version: '1.6.4' });
      expect(mocks.execFile).toHaveBeenCalledTimes(2);

      // After TTL expires -> re-checks login --status
      vi.advanceTimersByTime(31_000);
      const ok3 = await adapter.checkAvailability();
      expect(ok3).toEqual({ ok: true, version: '1.6.4' });
      expect(mocks.execFile).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AntigravityAdapter.prepareRun', () => {
  it('degrades gracefully when login --status fails due to transient network error or timeout', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });

    mocks.execFile.mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(
        Object.assign(new Error('exit 1'), { code: 1 }),
        '',
        'Error: could not verify saved credentials: Post "https://oauth2.googleapis.com/token": context deadline exceeded',
      );
    });
    const adapter = new AntigravityAdapter();
    await expect(adapter.prepareRun()).resolves.toBeUndefined();

    mocks.execFile.mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' }), '', '');
    });
    await expect(adapter.prepareRun()).resolves.toBeUndefined();
  });

  it('still blocks prepareRun when explicitly logged out or version check fails', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'Not signed in');
    });

    const adapter = new AntigravityAdapter();
    await expect(adapter.prepareRun()).rejects.toMatchObject({
      name: 'SpawnFailed',
      code: 'agent-not-authenticated',
      message: 'antigravity authentication check failed',
    });

    mocks.checkAgentAvailability.mockResolvedValueOnce({
      ok: false,
      diagnostic: {
        code: 'agent-version-check-nonzero-exit',
        agentId: 'antigravity',
        agentName: 'Antigravity CLI',
        command: '/mock/bin/agy',
        args: ['--version'],
        exitCode: 2,
      },
      error: new Error('version check failed'),
    });
    await expect(adapter.prepareRun()).rejects.toMatchObject({
      name: 'SpawnFailed',
      code: 'agent-version-check-nonzero-exit',
      message: 'antigravity binary check failed',
    });
  });
});
