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

  it('re-checks login status on every explicit call without stale caching and remembers resolved binary', async () => {
    mocks.resolveAntigravityBinary.mockResolvedValue('/mock/bin/agy');
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile
      .mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
        cb(null, 'Signed in as user@example.com (Google OAuth).', '');
      })
      .mockImplementationOnce((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
        cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'Not signed in');
      });

    const adapter = new AntigravityAdapter();
    const ok = await adapter.checkAvailability();
    expect(ok).toEqual({ ok: true, version: '1.6.4' });
    expect((adapter as unknown as { resolvedBinary?: string }).resolvedBinary).toBe('/mock/bin/agy');

    const loggedOut = await adapter.checkAvailability();
    expect(loggedOut.ok).toBe(false);
    if (!loggedOut.ok) {
      expect(loggedOut.diagnostic.code).toBe('agent-not-authenticated');
    }
    expect(mocks.execFile).toHaveBeenCalledTimes(2);
  });

  it('clears resolvedBinary when binary lookup fails', async () => {
    mocks.resolveAntigravityBinary
      .mockResolvedValueOnce('/mock/bin/agy')
      .mockRejectedValueOnce(new Error('agy not found'));
    mocks.checkAgentAvailability.mockResolvedValue({ ok: true, version: '1.6.4' });
    mocks.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(null, 'Signed in as user@example.com (Google OAuth).', '');
    });

    const adapter = new AntigravityAdapter();
    expect((await adapter.checkAvailability()).ok).toBe(true);
    const missing = await adapter.checkAvailability();
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.diagnostic.code).toBe('agent-binary-not-found');
    }
    expect((adapter as unknown as { resolvedBinary?: string }).resolvedBinary).toBeUndefined();
  });

  it('does not implement runtime prepareRun (aligned with ClaudeAdapter)', () => {
    const adapter = new AntigravityAdapter();
    expect('prepareRun' in adapter).toBe(false);
  });
});
