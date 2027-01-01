import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { hasSlashCommandScopes } from '../../../src/bot/app-scope';
import {
  buildSlashCommandManifest,
  listSlashCommands,
  SLASH_COMMAND_TENANT_SCOPES,
  syncSlashCommands,
  type SlashCommandItem,
  type SlashCommandRequestClient,
} from '../../../src/bot/slash-commands';
import { BUILTIN_COMMAND_NAMES } from '../../../src/commands/index';

const VERIFIED_ICONS = new Set([
  'ai-deepthink_outlined',
  'chat-ai_outlined',
  'clear_outlined',
  'ai-functions_outlined',
  'folder_outlined',
  'skill_outlined',
  'promptword_outlined',
  'ai-agent_outlined',
  'flag_outlined',
]);

function createFakeSlashBackend(initial: SlashCommandItem[], startEpoch = 1_700_000_000) {
  const items: SlashCommandItem[] = initial.map((item) => ({ ...item }));
  const calls: Array<{ method: string; url: string; data?: unknown }> = [];
  let seq = 0;
  let clock = startEpoch;

  const client: SlashCommandRequestClient = {
    async request<T>(payload: { method: string; url: string; data?: unknown }): Promise<T> {
      calls.push(payload);
      if (payload.method === 'GET' && payload.url === '/open-apis/application/v7/app_slash_commands') {
        return { code: 0, data: { items: items.map((item) => ({ ...item })) } } as T;
      }
      if (payload.method === 'POST' && payload.url === '/open-apis/application/v7/app_slash_commands') {
        const data = payload.data as {
          command: string;
          description: Record<string, unknown>;
          icon?: { icon_key?: string };
        };
        expect(items.some((item) => item.command === data.command)).toBe(false);
        const id = `created_${++seq}_${data.command}`;
        clock += 1;
        const entry: SlashCommandItem = {
          command: data.command,
          command_id: id,
          create_time: String(clock),
          update_time: String(clock),
          description: data.description as SlashCommandItem['description'],
          ...(data.icon ? { icon: data.icon } : {}),
        };
        items.unshift(entry);
        return { code: 0, data: { command_id: id } } as T;
      }
      if (payload.method === 'PATCH' && payload.url.startsWith('/open-apis/application/v7/app_slash_commands/')) {
        const id = decodeURIComponent(payload.url.split('/').pop() ?? '');
        const target = items.find((item) => item.command_id === id);
        if (!target) return { code: 404, msg: 'command not found' } as T;
        const data = payload.data as {
          description?: SlashCommandItem['description'];
          icon?: SlashCommandItem['icon'];
        };
        if (data.description) target.description = data.description;
        if (data.icon) target.icon = data.icon;
        clock += 1;
        target.update_time = String(clock);
        return { code: 0, data: { command_id: id } } as T;
      }
      if (payload.method === 'DELETE' && payload.url.startsWith('/open-apis/application/v7/app_slash_commands/')) {
        const id = decodeURIComponent(payload.url.split('/').pop() ?? '');
        const idx = items.findIndex((item) => item.command_id === id);
        if (idx === -1) return { code: 404, msg: 'command not found' } as T;
        items.splice(idx, 1);
        return { code: 0, data: {} } as T;
      }
      throw new Error(`Unexpected request: ${payload.method} ${payload.url}`);
    },
  };

  return { items, calls, client };
}

describe('buildSlashCommandManifest', () => {
  it('matches built-in handlers, exact top-to-bottom order, bilingual copy, and verified icons', () => {
    const builtinSet = new Set(BUILTIN_COMMAND_NAMES);
    const full = buildSlashCommandManifest({ agentKind: 'antigravity', meetingEnabled: true });

    expect(new Set(full.map((entry) => entry.command)).size).toBe(full.length);
    for (const entry of full) {
      expect(entry.command).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(builtinSet.has(`/${entry.command}`), `/${entry.command} missing in BUILTIN_COMMAND_NAMES`).toBe(true);
      expect(entry.zhCn.trim().length).toBeGreaterThan(0);
      expect(entry.enUs.trim().length).toBeGreaterThan(0);
      expect(entry.enUs).not.toMatch(/\p{Script=Han}/u);
      expect(VERIFIED_ICONS.has(entry.icon), `unverified icon ${entry.icon}`).toBe(true);
    }

    const agyNames = buildSlashCommandManifest({ agentKind: 'antigravity', meetingEnabled: false }).map((e) => e.command);
    expect(agyNames).toEqual([
      'new',
      'stop',
      'resume',
      'config',
      'status',
      'usage',
      'help',
      'cd',
      'ws',
      'timeout',
      'doctor',
      'reconnect',
      'ps',
      'exit',
      'account',
      'invite',
      'remove',
    ]);

    const fullNames = new Set(full.map((entry) => entry.command));
    expect(fullNames.has('usage')).toBe(true);
    expect(fullNames.has('meeting')).toBe(true);
    expect(fullNames.has('reset')).toBe(false);
    expect(fullNames.has('doc')).toBe(false);

    const claudeNames = buildSlashCommandManifest({ agentKind: 'claude', meetingEnabled: false }).map((e) => e.command);
    const codexNames = buildSlashCommandManifest({ agentKind: 'codex', meetingEnabled: false }).map((e) => e.command);
    expect(claudeNames.slice(0, 6)).toEqual(['new', 'stop', 'resume', 'config', 'status', 'help']);
    expect(codexNames.slice(0, 6)).toEqual(['new', 'stop', 'resume', 'config', 'status', 'help']);
    expect(claudeNames).not.toContain('usage');
    expect(claudeNames).not.toContain('meeting');
    expect(codexNames).not.toContain('usage');
    expect(codexNames).not.toContain('meeting');
  });
});

describe('syncSlashCommands', () => {
  it('creates missing commands in reverse order with top-level icon, preserves aligned suffix and external items, and is idempotent', async () => {
    const backend = createFakeSlashBackend([
      { command: 'new', command_id: 'id_new', create_time: '1700000002' },
      { command: 'help', command_id: 'id_help', create_time: '1700000001' },
      { command: 'external_custom', command_id: 'id_ext', create_time: '1700000000' },
    ], 1_700_000_002);

    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '开启新会话', enUs: 'Start a new session' },
      { command: 'status', icon: 'ai-functions_outlined', zhCn: '查看状态', enUs: 'Show status' },
      { command: 'help', icon: 'promptword_outlined', zhCn: '查看帮助', enUs: 'Show help' },
    ];

    const first = await syncSlashCommands({ client: backend.client, manifest });
    expect(first.missingPermission).toBe(false);
    expect(first.aborted).toBe(false);
    expect(first.failed).toEqual([]);
    expect(first.created.map((c) => c.command)).toEqual(['status']);
    expect(first.updated.map((u) => u.command)).toEqual(['new']);
    expect(backend.items.map((item) => item.command)).toEqual(['new', 'status', 'help', 'external_custom']);
    expect(backend.calls.some((call) => call.method === 'DELETE' && call.url.endsWith('id_help'))).toBe(false);
    expect(backend.calls.some((call) => call.method === 'DELETE' && call.url.endsWith('id_ext'))).toBe(false);
    expect(backend.calls.some((call) => call.method === 'PATCH' && call.url.endsWith('id_ext'))).toBe(false);

    const statusPost = backend.calls.find(
      (call) => call.method === 'POST' && (call.data as { command?: string })?.command === 'status',
    );
    expect(statusPost).toEqual({
      method: 'POST',
      url: '/open-apis/application/v7/app_slash_commands',
      signal: expect.any(AbortSignal),
      data: {
        command: 'status',
        description: {
          default_value: '查看状态',
          i18n: { zh_cn: '查看状态', en_us: 'Show status' },
        },
        icon: { icon_key: 'ai-functions_outlined' },
      },
    });
    expect((statusPost?.data as { description: Record<string, unknown> }).description).not.toHaveProperty('icon');

    const writeCallsBeforeSecond = backend.calls.filter((call) => call.method !== 'GET').length;
    const second = await syncSlashCommands({ client: backend.client, manifest });
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(backend.calls.filter((call) => call.method !== 'GET')).toHaveLength(writeCallsBeforeSecond);
    expect(await listSlashCommands(backend.client)).toHaveLength(4);
  });

  it('posts fresh commands in reverse order so Feishu newest-first list matches manifest', async () => {
    const backend = createFakeSlashBackend([]);
    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
      { command: 'stop', icon: 'clear_outlined', zhCn: '停止', enUs: 'Stop' },
      { command: 'help', icon: 'promptword_outlined', zhCn: '帮助', enUs: 'Help' },
    ];

    const res = await syncSlashCommands({ client: backend.client, manifest });
    expect(res.failed).toEqual([]);
    expect(
      backend.calls
        .filter((call) => call.method === 'POST')
        .map((call) => (call.data as { command: string }).command),
    ).toEqual(['help', 'stop', 'new']);
    expect(backend.items.map((item) => item.command)).toEqual(['new', 'stop', 'help']);
  });

  it('reorders shuffled and same-second commands, patches suffix icon drift, and keeps external commands untouched', async () => {
    const backend = createFakeSlashBackend([
      {
        command: 'status',
        command_id: 'id_status',
        create_time: '1700000002',
        description: { default_value: '状态', i18n: { zh_cn: '状态', en_us: 'Status' } },
        icon: { icon_key: 'skill_outlined' },
      },
      {
        command: 'new',
        command_id: 'id_new',
        create_time: '1700000002',
        description: { default_value: '新会话', i18n: { zh_cn: '新会话', en_us: 'New' } },
        icon: { icon_key: 'skill_outlined' },
      },
      {
        command: 'external_keep',
        command_id: 'id_ext',
        create_time: '1700000001',
        description: { default_value: '外部', i18n: { zh_cn: '外部', en_us: 'External' } },
        icon: { icon_key: 'skill_outlined' },
      },
      {
        command: 'help',
        command_id: 'id_help',
        create_time: '1700000000',
        description: { default_value: '帮助', i18n: { zh_cn: '帮助', en_us: 'Help' } },
        icon: { icon_key: 'skill_outlined' },
      },
    ], 1_700_000_002);
    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
      { command: 'status', icon: 'ai-functions_outlined', zhCn: '状态', enUs: 'Status' },
      { command: 'help', icon: 'promptword_outlined', zhCn: '帮助', enUs: 'Help' },
    ];

    const res = await syncSlashCommands({ client: backend.client, manifest });
    expect(res.failed).toEqual([]);
    expect(res.created).toEqual([]);
    expect(res.updated.map((u) => u.command)).toEqual(['help', 'status', 'new']);
    expect(backend.items.map((item) => item.command)).toEqual(['new', 'status', 'external_keep', 'help']);
    expect(backend.items.find((item) => item.command === 'help')?.icon?.icon_key).toBe('promptword_outlined');
    expect(backend.items.find((item) => item.command === 'help')?.command_id).toBe('id_help');
    expect(backend.calls.some((call) => call.method === 'PATCH' && call.url.endsWith('id_help'))).toBe(true);
    expect(backend.calls.some((call) => call.url.endsWith('id_ext'))).toBe(false);

    // Same-second collision in suffix forces reorder even when names already match.
    const collided = createFakeSlashBackend([
      {
        command: 'new',
        command_id: 'id_new',
        create_time: '1700000010',
        description: { default_value: '新会话', i18n: { zh_cn: '新会话', en_us: 'New' } },
        icon: { icon_key: 'ai-deepthink_outlined' },
      },
      {
        command: 'help',
        command_id: 'id_help',
        create_time: '1700000010',
        description: { default_value: '帮助', i18n: { zh_cn: '帮助', en_us: 'Help' } },
        icon: { icon_key: 'promptword_outlined' },
      },
    ], 1_700_000_010);
    const collidedRes = await syncSlashCommands({
      client: collided.client,
      manifest: [manifest[0]!, manifest[2]!],
    });
    expect(collidedRes.updated.map((u) => u.command)).toEqual(['new']);
    expect(Number(collided.items[0]!.create_time)).toBeGreaterThan(Number(collided.items[1]!.create_time));
  });

  it('spaces consecutive writes by orderDelayMs and aborts immediately during delay', async () => {
    const timestamps: number[] = [];
    const client: SlashCommandRequestClient = {
      async request<T>(payload: { method: string }): Promise<T> {
        if (payload.method === 'GET') return { code: 0, data: { items: [] } } as T;
        timestamps.push(Date.now());
        return { code: 0, data: { command_id: `id_${timestamps.length}` } } as T;
      },
    };
    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
      { command: 'help', icon: 'promptword_outlined', zhCn: '帮助', enUs: 'Help' },
    ];
    const ok = await syncSlashCommands({ client, manifest, orderDelayMs: 35 });
    expect(ok.aborted).toBe(false);
    expect(timestamps).toHaveLength(2);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(25);

    const controller = new AbortController();
    const abortClient: SlashCommandRequestClient = {
      async request<T>(payload: { method: string }): Promise<T> {
        if (payload.method === 'GET') return { code: 0, data: { items: [] } } as T;
        setTimeout(() => controller.abort(), 15);
        return { code: 0, data: { command_id: 'id_1' } } as T;
      },
    };
    const start = Date.now();
    const aborted = await syncSlashCommands({
      client: abortClient,
      manifest,
      signal: controller.signal,
      orderDelayMs: 5_000,
    });
    expect(aborted.aborted).toBe(true);
    expect(aborted.created.map((c) => c.command)).toEqual(['help']);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it('treats concurrent 40000000 already exists as existing', async () => {
    const client: SlashCommandRequestClient = {
      async request<T>(payload: { method: string }): Promise<T> {
        if (payload.method === 'GET') return { code: 0, data: { items: [] } } as T;
        return { code: 40000000, msg: 'command already exists' } as T;
      },
    };
    const res = await syncSlashCommands({
      client,
      manifest: [{ command: 'status', icon: 'ai-functions_outlined', zhCn: '状态', enUs: 'Status' }],
    });
    expect(res.created).toEqual([]);
    expect(res.updated).toEqual([]);
    expect(res.existing).toEqual(['status']);
    expect(res.failed).toEqual([]);
    expect(res.missingPermission).toBe(false);
  });

  it('stops immediately on missing permission (99991640/99991672) from body or axios error', async () => {
    const envelopeCalls: string[] = [];
    const envelopeClient: SlashCommandRequestClient = {
      async request<T>(payload: { method: string }): Promise<T> {
        envelopeCalls.push(payload.method);
        if (payload.method === 'GET') return { code: 0, data: { items: [] } } as T;
        return { code: 99991672, msg: 'Access denied' } as T;
      },
    };
    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
      { command: 'status', icon: 'ai-functions_outlined', zhCn: '状态', enUs: 'Status' },
    ];
    const first = await syncSlashCommands({ client: envelopeClient, manifest });
    expect(first.missingPermission).toBe(true);
    expect(first.failed).toHaveLength(1);
    expect(envelopeCalls).toEqual(['GET', 'POST']);

    const axiosClient: SlashCommandRequestClient = {
      async request(): Promise<never> {
        const err = Object.assign(new Error('Request failed with status code 400'), {
          response: { data: { code: 99991640, msg: 'app lacks permission' } },
        });
        throw err;
      },
    };
    const second = await syncSlashCommands({ client: axiosClient, manifest });
    expect(second.missingPermission).toBe(true);
    expect(second.failed[0]).toMatchObject({ command: '*', code: '99991640' });
  });

  it('honors pre-aborted and mid-flight AbortSignal', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const request = vi.fn();
    const res1 = await syncSlashCommands({
      client: { request },
      manifest: [{ command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' }],
      signal: preAborted.signal,
    });
    expect(res1.aborted).toBe(true);
    expect(request).not.toHaveBeenCalled();

    const midFlight = new AbortController();
    const client: SlashCommandRequestClient = {
      async request<T>(payload: { method: string }): Promise<T> {
        if (payload.method === 'GET') return { code: 0, data: { items: [] } } as T;
        midFlight.abort();
        return { code: 0, data: { command_id: 'id_1' } } as T;
      },
    };
    const res2 = await syncSlashCommands({
      client,
      manifest: [
        { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
        { command: 'status', icon: 'ai-functions_outlined', zhCn: '状态', enUs: 'Status' },
      ],
      signal: midFlight.signal,
    });
    expect(res2.aborted).toBe(true);
    expect(res2.created).toEqual([{ command: 'status', commandId: 'id_1' }]);
  });

  it('breaks on POST timeout and preserves non-timeout AbortError messages', async () => {
    const postAttempts: string[] = [];
    const timeoutClient: SlashCommandRequestClient = {
      request<T>(payload: { method: string; data?: unknown; signal?: AbortSignal }): Promise<T> {
        if (payload.method === 'GET') {
          return Promise.resolve({ code: 0, data: { items: [] } } as T);
        }
        postAttempts.push((payload.data as { command: string }).command);
        return new Promise<T>((_resolve, reject) => {
          payload.signal?.addEventListener('abort', () => {
            const err = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
            reject(err);
          });
        });
      },
    };
    const timedOut = await syncSlashCommands({
      client: timeoutClient,
      manifest: [
        { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' },
        { command: 'status', icon: 'ai-functions_outlined', zhCn: '状态', enUs: 'Status' },
      ],
      timeoutMs: 20,
    });
    expect(timedOut.aborted).toBe(false);
    expect(timedOut.missingPermission).toBe(false);
    expect(timedOut.failed).toHaveLength(1);
    expect(timedOut.failed[0]).toMatchObject({ command: 'status' });
    expect(timedOut.failed[0]?.error).toContain('timed out');
    expect(postAttempts).toEqual(['status']);

    const canceledClient: SlashCommandRequestClient = {
      async request(): Promise<never> {
        throw Object.assign(new Error('upstream reset canceled'), { name: 'AbortError' });
      },
    };
    const canceled = await syncSlashCommands({
      client: canceledClient,
      manifest: [{ command: 'new', icon: 'ai-deepthink_outlined', zhCn: '新会话', enUs: 'New' }],
      timeoutMs: 500,
    });
    expect(canceled.aborted).toBe(false);
    expect(canceled.failed[0]?.error).toContain('upstream reset canceled');
    expect(canceled.failed[0]?.error).not.toContain('timed out');
  });
});

describe('hasSlashCommandScopes', () => {
  it('requires both slash command scopes and returns null on failure, non-zero code, or missing scopes', async () => {
    const makeChannel = (resp: unknown | 'fail') =>
      ({
        rawClient: {
          application: {
            application: {
              get: async () => {
                if (resp === 'fail') throw new Error('network error');
                return resp;
              },
            },
          },
        },
      }) as unknown as LarkChannel;

    expect(
      await hasSlashCommandScopes(
        makeChannel({ code: 0, data: { app: { scopes: [...SLASH_COMMAND_TENANT_SCOPES].map((scope) => ({ scope })) } } }),
        'cli_test',
      ),
    ).toBe(true);
    expect(
      await hasSlashCommandScopes(
        makeChannel({ code: 0, data: { app: { scopes: [{ scope: 'application:app_slash_command:read' }] } } }),
        'cli_test',
      ),
    ).toBe(false);
    expect(
      await hasSlashCommandScopes(makeChannel({ code: 0, data: { app: { scopes: [] } } }), 'cli_test'),
    ).toBe(false);
    expect(
      await hasSlashCommandScopes(makeChannel({ code: 99991663, msg: 'token invalid', data: {} }), 'cli_test'),
    ).toBeNull();
    expect(
      await hasSlashCommandScopes(makeChannel({ code: 0, data: { app: {} } }), 'cli_test'),
    ).toBeNull();
    expect(await hasSlashCommandScopes(makeChannel('fail'), 'cli_test')).toBeNull();
  });
});
