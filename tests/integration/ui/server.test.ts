import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandCatalogProvider } from '../../../src/agent/command-catalog';
import { SLASH_COMMAND_TENANT_SCOPES } from '../../../src/bot/slash-commands';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import {
  createRootConfig,
  loadRootConfig,
  runtimeProfileConfig,
  saveRootConfig,
  writeActiveProfile,
} from '../../../src/config/profile-store';
import { startUiServer } from '../../../src/ui/server';
import type { UiServerHandle, UiSupervisor } from '../../../src/ui/types';

const app = { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' as const };

const roots: string[] = [];
let handle: UiServerHandle;
let rootDir: string;
let configPath: string;
let base: string;
// profile -> controls (a MutableProfileState/Controls-ish object)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let online: Map<string, any>;
// profile -> optional fake channel
let channels: Map<string, LarkChannel>;
let remoteItems: Array<Record<string, unknown>>;

function createFakeSlashChannel(): LarkChannel {
  let clock = 1_700_000_010;
  return {
    rawClient: {
      application: {
        application: {
          get: async () => ({
            code: 0,
            data: { app: { scopes: [...SLASH_COMMAND_TENANT_SCOPES].map((scope) => ({ scope })) } },
          }),
        },
      },
      request: async (payload: { method: string; url: string; data?: Record<string, unknown> }) => {
        if (payload.method === 'GET') {
          return { code: 0, data: { items: remoteItems.map((item) => ({ ...item })) } };
        }
        if (payload.method === 'POST') {
          const cmd = String(payload.data?.command ?? '');
          const id = `created_${cmd}`;
          clock += 1;
          remoteItems.unshift({ ...payload.data, command_id: id, create_time: String(clock) });
          return { code: 0, data: { command_id: id } };
        }
        if (payload.method === 'DELETE') {
          const id = decodeURIComponent(payload.url.split('/').pop() ?? '');
          const idx = remoteItems.findIndex((i) => i.command_id === id);
          if (idx >= 0) remoteItems.splice(idx, 1);
          return { code: 0, data: {} };
        }
        if (payload.method === 'PATCH') {
          return { code: 0, data: {} };
        }
        throw new Error(`Unexpected request: ${payload.method} ${payload.url}`);
      },
    },
  } as unknown as LarkChannel;
}

const fakeCatalog: CommandCatalogProvider = {
  async listCommands() {
    return {
      ok: true,
      commands: [
        { name: 'repo-a', description: '项目技能 A', source: 'repo', enabled: true },
        { name: 'user-b', description: '全局技能 B', source: 'user', enabled: true },
      ],
    };
  },
  async resolveCommand() {
    return { status: 'unknown' };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function makeControls(profile: string): Promise<any> {
  const root = (await loadRootConfig(configPath))!;
  return {
    configPath,
    profile,
    cfg: runtimeProfileConfig(root, profile),
    profileConfig: root.profiles[profile]!,
    ownerRefreshState: 'unknown',
    processId: 'test',
    commandCatalog: fakeCatalog,
    refreshOwner: async () => {},
    restart: async () => {},
  };
}

function stubSupervisor(): UiSupervisor {
  return {
    isOnline: (p) => online.has(p),
    controlsFor: (p) => online.get(p),
    channelFor: (p) => channels.get(p),
    list: () =>
      [...online.keys()].map((p) => ({
        profile: p,
        agentKind: 'claude' as const,
        online: true,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        botName: `bot-${p}`,
      })),
    startProfile: async (p) => {
      online.set(p, await makeControls(p));
    },
    stopProfile: async (p) => {
      online.delete(p);
    },
    restartProfile: async () => {},
  };
}

function get(path: string, token?: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { headers: { ...(token ? { 'x-ui-token': token } : {}), ...headers } });
}
function post(path: string, token: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'x-ui-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  return res.json();
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'bridge-ui-'));
  roots.push(rootDir);
  configPath = join(rootDir, 'config.json');
  await mkdir(join(rootDir, 'profiles', 'claude'), { recursive: true });
  await saveRootConfig(
    createRootConfig('claude', createDefaultProfileConfig({ agentKind: 'claude', accounts: { app } })),
    configPath,
  );
  // second profile 'work' on disk (offline)
  const rc = (await loadRootConfig(configPath))!;
  await mkdir(join(rootDir, 'profiles', 'work'), { recursive: true });
  rc.profiles.work = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app: { ...app, id: 'cli_work' } } });
  await saveRootConfig(rc, configPath);
  await writeActiveProfile(rootDir, 'claude');

  online = new Map();
  online.set('claude', await makeControls('claude')); // claude online, work offline
  channels = new Map();
  remoteItems = [];
  channels.set('claude', createFakeSlashChannel());

  handle = await startUiServer({ supervisor: stubSupervisor(), version: 'test', rootDir });
  base = `http://127.0.0.1:${handle.port}`;
});

afterEach(async () => {
  await handle.close();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('ui server (supervisor-backed)', () => {
  it('rejects API calls without the token', async () => {
    expect((await get('/api/status')).status).toBe(401);
    expect((await get('/api/config', 'wrong-token-value')).status).toBe(401);
  });

  it('rejects cross-origin requests', async () => {
    const res = await get('/api/status', handle.token, { origin: 'http://evil.example.com' });
    expect(res.status).toBe(403);
  });

  it('serves the console shell without a token', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('控制台');
  });

  it('returns status and config for the active (online) profile', async () => {
    const status = await json(await get('/api/status', handle.token));
    expect(status).toMatchObject({ hosted: true, version: 'test', activeProfile: 'claude', online: 1 });

    const config = await json(await get('/api/config', handle.token));
    expect(config.mode).toBe('personal');
    expect(config.replyInThreadInGroup).toBe(true);
    expect(config.live).toBe(true);
    expect(config.replyStyle).toBe('custom');
    expect(config.busyMessageMode).toBe('queue');
    expect(config.replyStylePresets.map((p: { id: string }) => p.id)).toEqual([
      'concise_card',
      'transparent_process',
      'cot_bubble',
      'plain_text',
    ]);
  });

  it('applies replyStyle presets, fine-grained overrides, and explicit field precedence via /api/config', async () => {
    const presetView = await json(
      await post('/api/config', handle.token, { replyStyle: 'concise_card' }),
    );
    expect(presetView).toMatchObject({
      replyStyle: 'concise_card',
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });

    const overrideView = await json(
      await post('/api/config', handle.token, {
        replyStyle: 'plain_text',
        busyMessageMode: 'steer',
      }),
    );
    expect(overrideView).toMatchObject({
      replyStyle: 'custom',
      messageReply: 'text',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });

    const customView = await json(
      await post('/api/config', handle.token, {
        messageReply: 'markdown',
        busyMessageMode: 'queue',
      }),
    );
    expect(customView).toMatchObject({
      replyStyle: 'custom',
      messageReply: 'markdown',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'queue',
    });
  });

  it('applies a config change live to an online profile and persists it', async () => {
    const view = await json(
      await post('/api/config', handle.token, {
        mode: 'team',
        maxConcurrentRuns: 7,
        requireMentionInGroup: false,
        replyInThreadInGroup: false,
      }),
    );
    expect(view.mode).toBe('team');
    expect(view.replyInThreadInGroup).toBe(false);
    expect(view.live).toBe(true);
    expect(online.get('claude').profileConfig.mode).toBe('team'); // in-memory controls updated
    expect(online.get('claude').cfg.preferences?.replyInThreadInGroup).toBe(false);

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.profiles.claude.mode).toBe('team');
    expect(saved.profiles.claude.preferences.replyInThreadInGroup).toBe(false);
  });

  it('reads and writes an offline profile on disk (deferred, live=false)', async () => {
    const view = await json(await get('/api/config?profile=work', handle.token));
    expect(view.live).toBe(false);

    const saved = await json(
      await post('/api/config?profile=work', handle.token, { mode: 'team' }),
    );
    expect(saved.live).toBe(false);
    const disk = JSON.parse(await readFile(configPath, 'utf8'));
    expect(disk.profiles.work.mode).toBe('team');
    expect(disk.profiles.claude.mode).toBe('personal');
  });

  it('adds and removes access entries', async () => {
    const added = await json(await post('/api/access', handle.token, { action: 'add', kind: 'user', id: 'ou_alice' }));
    expect(added.allowedUsers).toContain('ou_alice');
    const removed = await json(await post('/api/access', handle.token, { action: 'remove', kind: 'user', id: 'ou_alice' }));
    expect(removed.allowedUsers).not.toContain('ou_alice');
  });

  it('sets and clears a per-chat @-mention override, and drops it when the chat is removed', async () => {
    await json(await post('/api/access', handle.token, { action: 'add', kind: 'chat', id: 'oc_grp' }));

    // Set an override (respond to all — no @ needed).
    const set = await json(
      await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: false }),
    );
    expect(set.chatRequireMention).toEqual({ oc_grp: false });
    expect(online.get('claude').profileConfig.access.chatRequireMention).toEqual({ oc_grp: false });

    // Clear it (follow global) with null.
    const cleared = await json(
      await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: null }),
    );
    expect(cleared.chatRequireMention).toEqual({});

    // Re-set then remove the chat → override is dropped too.
    await json(await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: true }));
    const afterRemove = await json(
      await post('/api/access', handle.token, { action: 'remove', kind: 'chat', id: 'oc_grp' }),
    );
    expect(afterRemove.allowedChats).not.toContain('oc_grp');
    expect(afterRemove.chatRequireMention).toEqual({});
  });

  it('lists profiles with online flag from the supervisor', async () => {
    const { profiles } = await json(await get('/api/profiles', handle.token));
    const byName = Object.fromEntries(profiles.map((p: { name: string }) => [p.name, p]));
    expect(byName.claude.running).toBe(true);
    expect(byName.work.running).toBe(false);
  });

  it('lists online channels from the supervisor', async () => {
    const { bots } = await json(await get('/api/bots', handle.token));
    expect(bots.map((b: { profileName: string }) => b.profileName)).toEqual(['claude']);
  });

  it('starts and stops a profile via the supervisor', async () => {
    expect((await post('/api/profiles/start', handle.token, { profile: 'work' })).status).toBe(200);
    expect(online.has('work')).toBe(true);
    expect((await post('/api/profiles/stop', handle.token, { profile: 'claude' })).status).toBe(200);
    expect(online.has('claude')).toBe(false);
  });

  it('returns 404 for an unknown QR registration session', async () => {
    const res = await get('/api/profiles/qr/status?sessionId=nope', handle.token);
    expect(res.status).toBe(404);
  });

  it('reads/writes slashCommands via /api/config, syncs live on change, and exposes /api/slash-commands/sync', async () => {
    const initial = await json(await get('/api/config', handle.token));
    expect(initial.slashCommands).toEqual({ mode: 'repo' });

    const saved = await json(
      await post('/api/config', handle.token, {
        slashCommands: { mode: 'all', include: [' /user-b ', 'user-b'], exclude: ['repo-a'] },
      }),
    );
    expect(saved.slashCommands).toEqual({ mode: 'all', include: ['user-b'], exclude: ['repo-a'] });

    const disk = JSON.parse(await readFile(configPath, 'utf8'));
    expect(disk.profiles.claude.slashCommands).toEqual({
      mode: 'all',
      include: ['user-b'],
      exclude: ['repo-a'],
    });

    const synced = await json(
      await post('/api/slash-commands/sync?profile=claude', handle.token, {}),
    );
    expect(synced).toMatchObject({
      ok: true,
      missingPermission: false,
      mode: 'all',
      builtinCount: 5,
      skillCount: 1,
    });
    expect(synced.summary).toContain('内建 5 条 + 技能 1 条');
    expect(remoteItems.some((i) => i.command === 'user-b')).toBe(true);
    expect(remoteItems.some((i) => i.command === 'repo-a')).toBe(false);

    const offline = await post('/api/slash-commands/sync?profile=work', handle.token, {});
    expect(offline.status).toBe(400);
  });
});
