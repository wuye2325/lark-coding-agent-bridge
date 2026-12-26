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
});
