import { describe, expect, it } from 'vitest';
import {
  createDefaultProfileConfig,
  normalizeProfileConfig,
} from '../../../src/config/profile-schema';
import { agentKindFromString } from '../../../src/config/profile-store';

const baseAccounts = {
  app: { id: 'cli_test', secret: 'sec_test', tenant: 'feishu' as const },
};

describe('antigravity profile schema', () => {
  it('sets default model to gemini-pro-orchestrator-neon only on creation', () => {
    const created = createDefaultProfileConfig({
      agentKind: 'antigravity',
      accounts: baseAccounts,
      antigravity: { binaryPath: '  /usr/local/bin/agy  ' },
    });
    expect(created.agentKind).toBe('antigravity');
    expect(created.preferences.model).toBe('gemini-pro-orchestrator-neon');
    expect(created.antigravity).toEqual({ binaryPath: '/usr/local/bin/agy' });

    // Reloading a saved config where the user picked "follow default" (model omitted)
    // must NOT reset it back to gemini-pro-orchestrator-neon.
    const reloaded = normalizeProfileConfig({
      schemaVersion: 2,
      agentKind: 'antigravity',
      accounts: baseAccounts,
      preferences: {},
      antigravity: { binaryPath: '/usr/local/bin/agy' },
    });
    expect(reloaded.preferences.model).toBeUndefined();
    expect(agentKindFromString('antigravity')).toBe('antigravity');
  });
});
