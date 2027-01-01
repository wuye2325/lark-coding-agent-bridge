import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { hasSlashCommandScopes } from '../../../src/bot/app-scope';
import {
  buildSlashCommandManifest,
  listSlashCommands,
  SLASH_COMMAND_TENANT_SCOPES,
  syncSlashCommands,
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

describe('buildSlashCommandManifest', () => {
  it('matches built-in handlers and uses valid names, bilingual copy, and verified icons', () => {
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

    const fullNames = new Set(full.map((entry) => entry.command));
    expect(fullNames.has('usage')).toBe(true);
    expect(fullNames.has('meeting')).toBe(true);
    expect(fullNames.has('reset')).toBe(false);
    expect(fullNames.has('doc')).toBe(false);

    const claudeNames = new Set(buildSlashCommandManifest({ agentKind: 'claude', meetingEnabled: false }).map((e) => e.command));
    const codexNames = new Set(buildSlashCommandManifest({ agentKind: 'codex', meetingEnabled: false }).map((e) => e.command));
    expect(claudeNames.has('usage')).toBe(false);
    expect(claudeNames.has('meeting')).toBe(false);
    expect(codexNames.has('usage')).toBe(false);
    expect(codexNames.has('meeting')).toBe(false);
  });
});

describe('syncSlashCommands', () => {
  it('creates only missing commands with Feishu v7 payload, preserves external items, and is idempotent', async () => {
    const remote = new Map<string, Record<string, unknown>>([
      ['new', { command: 'new', command_id: 'id_new' }],
      ['help', { command: 'help', command_id: 'id_help' }],
      ['external_custom', { command: 'external_custom', command_id: 'id_ext' }],
    ]);
    const calls: Array<{ method: string; url: string; data?: unknown }> = [];
    const client: SlashCommandRequestClient = {
      async request<T>(payload: { method: string; url: string; data?: unknown }): Promise<T> {
        calls.push(payload);
        if (payload.method === 'GET') {
          return { code: 0, data: { items: [...remote.values()] } } as T;
        }
        if (payload.method === 'POST') {
          const data = payload.data as { command: string; description: Record<string, unknown> };
          expect(remote.has(data.command)).toBe(false);
          const id = `created_${data.command}`;
          remote.set(data.command, { ...data, command_id: id });
          return { code: 0, data: { command_id: id } } as T;
        }
        throw new Error(`Unexpected method ${payload.method}`);
      },
    };

    const manifest = [
      { command: 'new', icon: 'ai-deepthink_outlined', zhCn: '开启新会话', enUs: 'Start a new session' },
      { command: 'status', icon: 'ai-functions_outlined', zhCn: '查看状态', enUs: 'Show status' },
      { command: 'help', icon: 'promptword_outlined', zhCn: '查看帮助', enUs: 'Show help' },
    ];

    const first = await syncSlashCommands({ client, manifest });
    expect(first.missingPermission).toBe(false);
    expect(first.aborted).toBe(false);
    expect(first.failed).toEqual([]);
    expect(first.created).toEqual([{ command: 'status', commandId: 'created_status' }]);
    expect(remote.has('external_custom')).toBe(true);
    expect(calls.every((call) => call.method === 'GET' || call.method === 'POST')).toBe(true);

    const postCall = calls.find((call) => call.method === 'POST');
    expect(postCall).toEqual({
      method: 'POST',
      url: '/open-apis/application/v7/app_slash_commands',
      signal: expect.any(AbortSignal),
      data: {
        command: 'status',
        description: {
          default_value: '查看状态',
          i18n: { zh_cn: '查看状态', en_us: 'Show status' },
          icon: { icon_key: 'ai-functions_outlined' },
        },
      },
    });

    const second = await syncSlashCommands({ client, manifest });
    expect(second.created).toEqual([]);
    expect(second.failed).toEqual([]);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(await listSlashCommands(client)).toHaveLength(4);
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
    expect(res2.created).toEqual([{ command: 'new', commandId: 'id_1' }]);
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
    expect(timedOut.failed[0]).toMatchObject({ command: 'new' });
    expect(timedOut.failed[0]?.error).toContain('timed out');
    expect(postAttempts).toEqual(['new']);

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
