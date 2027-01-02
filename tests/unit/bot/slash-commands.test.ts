import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasSlashCommandScopes } from '../../../src/bot/app-scope';
import {
  buildSlashCommandManifest,
  FEISHU_SLASH_COMMAND_MAX_LEN,
  FEISHU_SLASH_DESCRIPTION_MAX_LEN,
  formatSkillSlashDescription,
  formatSlashSyncSummaryText,
  isLegacyBridgeBuiltin,
  listSlashCommands,
  planSlashPanelSync,
  SLASH_COMMAND_TENANT_SCOPES,
  syncProfileSlashCommands,
  syncSlashCommands,
  validateFeishuSlashCommandName,
  type SlashCommandItem,
  type SlashCommandRequestClient,
} from '../../../src/bot/slash-commands';
import { SlashPanelLedgerStore } from '../../../src/bot/slash-panel-ledger';
import type { CommandCatalogProvider } from '../../../src/agent/command-catalog';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { BUILTIN_COMMAND_NAMES } from '../../../src/commands/index';

const tmpDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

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
      expect(entry.command).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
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
      'status',
      'usage',
      'help',
    ]);

    const fullNames = new Set(full.map((entry) => entry.command));
    expect(fullNames.has('usage')).toBe(true);
    expect(fullNames.has('meeting')).toBe(false);
    expect(fullNames.has('config')).toBe(false);
    expect(fullNames.has('reset')).toBe(false);
    expect(fullNames.has('doc')).toBe(false);

    const claudeNames = buildSlashCommandManifest({ agentKind: 'claude', meetingEnabled: false }).map((e) => e.command);
    const codexNames = buildSlashCommandManifest({ agentKind: 'codex', meetingEnabled: false }).map((e) => e.command);
    expect(claudeNames).toEqual(['new', 'stop', 'resume', 'status', 'help']);
    expect(codexNames).toEqual(['new', 'stop', 'resume', 'status', 'help']);
  });
});

describe('slash panel helpers & ledger', () => {
  it('validates Feishu live command name constraints and formats 0-Token skill descriptions', () => {
    expect(FEISHU_SLASH_COMMAND_MAX_LEN).toBe(32);
    expect(FEISHU_SLASH_DESCRIPTION_MAX_LEN).toBe(100);
    expect(validateFeishuSlashCommandName('daily-log_1')).toBe(true);
    expect(validateFeishuSlashCommandName('a'.repeat(32))).toBe(true);
    expect(validateFeishuSlashCommandName('a'.repeat(33))).toBe(false);
    expect(validateFeishuSlashCommandName('plugin:skill')).toBe(false);
    expect(validateFeishuSlashCommandName('Upper')).toBe(false);
    expect(validateFeishuSlashCommandName('1start')).toBe(false);
    expect(validateFeishuSlashCommandName('a.b')).toBe(false);

    expect(formatSkillSlashDescription('demo')).toBe('运行 /demo 技能');
    expect(formatSkillSlashDescription('demo', '整理 SKILL.md v1.2 规范。用户说「整理」时触发。')).toBe(
      '整理 SKILL.md v1.2 规范',
    );
    expect(formatSkillSlashDescription('demo', 'First sentence. Second sentence.')).toBe(
      'First sentence',
    );
    expect(formatSkillSlashDescription('demo', '第一行无句号\n第二行详情')).toBe('第一行无句号');
    const truncated = formatSkillSlashDescription('demo', '测'.repeat(80), 20);
    expect(Array.from(truncated)).toHaveLength(20);
    expect(truncated.endsWith('…')).toBe(true);
  });

  it('matches retired legacy builtins only when default copy matches exactly', () => {
    expect(
      isLegacyBridgeBuiltin({
        command: 'doctor',
        command_id: 'id_doc',
        description: {
          default_value: '自助诊断近期日志与运行故障',
          i18n: {
            zh_cn: '自助诊断近期日志与运行故障',
            en_us: 'Diagnose recent logs and runtime issues',
          },
        },
      }),
    ).toBe(true);
    expect(
      isLegacyBridgeBuiltin({
        command: 'doctor',
        command_id: 'id_doc',
        description: {
          default_value: '公司自定义医生预约',
          i18n: { zh_cn: '公司自定义医生预约', en_us: 'Book doctor' },
        },
      }),
    ).toBe(false);
    expect(isLegacyBridgeBuiltin({ command: 'doctor', command_id: 'id_doc' })).toBe(false);
    expect(
      isLegacyBridgeBuiltin({
        command: 'help',
        command_id: 'id_help',
        description: { default_value: '查看使用帮助与命令清单' },
      }),
    ).toBe(false);
  });

  it('persists managed slash ledger atomically per appId and recovers from corrupt files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slash-ledger-'));
    tmpDirs.push(dir);
    const filePath = join(dir, 'nested', 'slash-commands-state.json');
    const store = new SlashPanelLedgerStore(filePath);

    expect(store.read('cli_a')).toEqual({
      managedCommands: [],
      commandIds: {},
      legacyBuiltinsMigrated: false,
      updatedAt: '',
    });

    store.write('cli_a', {
      managedCommands: ['repo-a', 'repo-b'],
      commandIds: { 'repo-a': '1', 'repo-b': '2' },
      legacyBuiltinsMigrated: true,
      updatedAt: '2027-01-02T00:00:00.000Z',
    });
    store.write('cli_b', {
      managedCommands: ['only-b'],
      commandIds: { 'only-b': '9' },
      legacyBuiltinsMigrated: false,
      updatedAt: '2027-01-02T00:01:00.000Z',
    });

    expect(store.read('cli_a').managedCommands).toEqual(['repo-a', 'repo-b']);
    expect(store.read('cli_b').managedCommands).toEqual(['only-b']);
    const raw = JSON.parse(await readFile(filePath, 'utf8'));
    expect(raw.schemaVersion).toBe(1);

    await writeFile(filePath, '{corrupt json', 'utf8');
    expect(store.read('cli_a').managedCommands).toEqual([]);
    store.write('cli_a', {
      managedCommands: ['after-repair'],
      commandIds: { 'after-repair': '10' },
      legacyBuiltinsMigrated: true,
      updatedAt: '2027-01-02T00:02:00.000Z',
    });
    const dirEntries = await readdir(join(dir, 'nested'));
    expect(dirEntries.some((name) => name.startsWith('slash-commands-state.json.corrupt-'))).toBe(true);
    expect(store.read('cli_a').managedCommands).toEqual(['after-repair']);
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

describe('planSlashPanelSync & syncProfileSlashCommands', () => {
  it('plans repo/all/off modes, deducts external quota, protects external conflicts, and migrates retired builtins', () => {
    const builtins = buildSlashCommandManifest({ agentKind: 'claude' });
    const catalogEntries = [
      { name: 'repo-z', description: '项目技能 Z。更多说明。', source: 'repo' as const, enabled: true },
      { name: 'repo-a', description: '项目技能 A', source: 'repo' as const, enabled: true },
      { name: 'user-pin', description: '置顶全局技能', source: 'user' as const, enabled: true },
      { name: 'user-other', description: '其他全局技能', source: 'user' as const, enabled: true },
      { name: 'plugin:bad', description: '冒号插件命令', source: 'plugin' as const, enabled: true },
      { name: 'disabled-one', description: '已禁用', source: 'repo' as const, enabled: false },
      { name: 'clear', description: 'CLI 内置 clear', source: 'cli-builtin' as const, enabled: true },
      { name: 'compact', description: '安全 CLI 内置 compact', source: 'cli-builtin' as const, enabled: true },
      { name: 'ext-dup', description: '与外部手工重名', source: 'repo' as const, enabled: true },
      { name: 'repo-hidden', description: '黑名单技能', source: 'repo' as const, enabled: true },
    ];
    const remoteItems: SlashCommandItem[] = [
      {
        command: 'doctor',
        command_id: 'old_doctor',
        description: {
          default_value: '自助诊断近期日志与运行故障',
          i18n: { zh_cn: '自助诊断近期日志与运行故障', en_us: 'Diagnose recent logs and runtime issues' },
        },
      },
      {
        command: 'config',
        command_id: 'custom_config',
        description: { default_value: '外部手工同名配置' },
      },
      { command: 'ext-dup', command_id: 'ext_dup_id', description: { default_value: '外部手工技能' } },
      { command: 'stale-skill', command_id: 'stale_id', description: { default_value: '旧技能' } },
    ];

    const plan = planSlashPanelSync({
      builtins,
      catalogEntries,
      catalogAvailable: true,
      config: {
        mode: 'repo',
        include: ['user-pin', 'compact', 'clear', 'missing-inc'],
        exclude: ['repo-hidden'],
      },
      remoteItems,
      ledger: {
        managedCommands: ['stale-skill'],
        commandIds: { 'stale-skill': 'stale_id' },
        legacyBuiltinsMigrated: false,
        updatedAt: '',
      },
    });

    expect(plan.externalCount).toBe(2); // custom config + ext-dup
    expect(plan.builtinCount).toBe(5);
    expect(plan.skillCount).toBe(4); // user-pin, compact, repo-a, repo-z
    expect(plan.manifest.map((m) => m.command)).toEqual([
      'new',
      'stop',
      'resume',
      'status',
      'help',
      'user-pin',
      'compact',
      'repo-a',
      'repo-z',
    ]);
    expect(plan.manifest.find((m) => m.command === 'repo-z')).toMatchObject({
      icon: 'skill_outlined',
      zhCn: '项目技能 Z',
      enUs: '项目技能 Z',
    });
    expect(plan.deleteTargets).toEqual([
      { command: 'doctor', commandId: 'old_doctor', reason: 'retired-builtin' },
      { command: 'stale-skill', commandId: 'stale_id', reason: 'removed-skill' },
    ]);
    expect(plan.skipped.map((s) => `${s.command}:${s.reason}`)).toEqual(
      expect.arrayContaining([
        'clear:blocked-cli',
        'missing-inc:not-found-include',
        'disabled-one:disabled',
        'ext-dup:external-conflict',
        'repo-hidden:excluded',
      ]),
    );

    const allPlan = planSlashPanelSync({
      builtins,
      catalogEntries,
      catalogAvailable: true,
      config: { mode: 'all' },
      remoteItems,
      ledger: {
        managedCommands: ['stale-skill'],
        commandIds: { 'stale-skill': 'stale_id' },
        legacyBuiltinsMigrated: false,
        updatedAt: '',
      },
    });
    expect(allPlan.manifest.map((m) => m.command)).toEqual([
      'new',
      'stop',
      'resume',
      'status',
      'help',
      'repo-a',
      'repo-hidden',
      'repo-z',
      'user-other',
      'user-pin',
    ]);
    expect(allPlan.skipped.map((s) => `${s.command}:${s.reason}`)).toContain('plugin:bad:invalid-name');

    const offPlan = planSlashPanelSync({
      builtins,
      catalogEntries,
      catalogAvailable: true,
      config: { mode: 'off', include: ['user-pin'] },
      remoteItems: [],
    });
    expect(offPlan.manifest.map((m) => m.command)).toEqual(['new', 'stop', 'resume', 'status', 'help']);
    expect(offPlan.skillCount).toBe(0);

    // Enforces 100 - E budget across builtins + skills.
    const manyExternal: SlashCommandItem[] = Array.from({ length: 94 }, (_, i) => ({
      command: `ext-${i}`,
      command_id: `ext_${i}`,
    }));
    const tightPlan = planSlashPanelSync({
      builtins,
      catalogEntries: [
        { name: 's-1', source: 'repo', enabled: true },
        { name: 's-2', source: 'repo', enabled: true },
      ],
      catalogAvailable: true,
      config: { mode: 'repo' },
      remoteItems: manyExternal,
    });
    expect(tightPlan.manifest.map((m) => m.command)).toEqual([
      'new',
      'stop',
      'resume',
      'status',
      'help',
      's-1',
    ]);
    expect(tightPlan.skipped).toEqual([{ command: 's-2', reason: 'quota-exceeded' }]);

    // Catalog outage must NOT delete previously managed skills.
    const outagePlan = planSlashPanelSync({
      builtins,
      catalogEntries: [],
      catalogAvailable: false,
      config: { mode: 'repo' },
      remoteItems: [{ command: 'keep-me', command_id: 'keep_id' }],
      ledger: {
        managedCommands: ['keep-me'],
        commandIds: { 'keep-me': 'keep_id' },
        legacyBuiltinsMigrated: true,
        updatedAt: '',
      },
    });
    expect(outagePlan.deleteTargets).toEqual([]);

    // `include` picks highest-priority source and `exclude` matches case-insensitively.
    const dupPlan = planSlashPanelSync({
      builtins,
      catalogEntries: [
        { name: 'dup-skill', source: 'user', enabled: false },
        { name: 'dup-skill', description: '项目版', source: 'repo', enabled: true },
        { name: 'Case-Me', source: 'repo', enabled: true },
      ],
      catalogAvailable: true,
      config: { mode: 'repo', include: ['dup-skill'], exclude: ['case-me'] },
      remoteItems: [],
    });
    expect(dupPlan.manifest.map((m) => m.command)).toEqual([
      'new',
      'stop',
      'resume',
      'status',
      'help',
      'dup-skill',
    ]);
    expect(dupPlan.manifest.find((m) => m.command === 'dup-skill')?.zhCn).toBe('项目版');
    expect(dupPlan.skipped).toEqual([{ command: 'Case-Me', reason: 'excluded' }]);
  });

  it('orchestrates delete-before-create, persists ledger, preserves external items, and formats summary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slash-sync-orch-'));
    tmpDirs.push(dir);
    const ledgerPath = join(dir, 'slash-commands-state.json');
    const backend = createFakeSlashBackend([
      {
        command: 'doctor',
        command_id: 'old_doctor',
        create_time: '1700000003',
        description: {
          default_value: '自助诊断近期日志与运行故障',
          i18n: { zh_cn: '自助诊断近期日志与运行故障', en_us: 'Diagnose recent logs and runtime issues' },
        },
      },
      {
        command: 'manual_ext',
        command_id: 'ext_1',
        create_time: '1700000002',
        description: { default_value: '手工指令' },
      },
    ], 1_700_000_004);

    let skills = [
      { name: 'alpha-skill', description: 'Alpha 技能。详情。', source: 'repo' as const, enabled: true },
    ];
    const catalog: CommandCatalogProvider = {
      async listCommands() {
        return { ok: true, commands: skills };
      },
      async resolveCommand() {
        return { status: 'unknown' };
      },
    };
    const channel = {
      rawClient: {
        request: backend.client.request.bind(backend.client),
        application: {
          application: {
            get: async () => ({
              code: 0,
              data: { app: { scopes: [...SLASH_COMMAND_TENANT_SCOPES].map((scope) => ({ scope })) } },
            }),
          },
        },
      },
    } as unknown as LarkChannel;
    const profileConfig = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_orch', secret: 's', tenant: 'feishu' } },
      slashCommands: { mode: 'repo' },
    });
    profileConfig.workspaces = { default: dir };

    const first = await syncProfileSlashCommands({
      channel,
      appId: 'cli_orch',
      profileConfig,
      profileDir: dir,
      stateFile: ledgerPath,
      commandCatalog: catalog,
      forceReload: true,
    });
    expect(first.failed).toEqual([]);
    expect(first.deleted).toEqual([{ command: 'doctor', commandId: 'old_doctor', reason: 'retired-builtin' }]);
    const firstDeleteIdx = backend.calls.findIndex((c) => c.method === 'DELETE' && c.url.endsWith('old_doctor'));
    const firstPostIdx = backend.calls.findIndex((c) => c.method === 'POST');
    expect(firstDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(firstDeleteIdx).toBeLessThan(firstPostIdx);
    expect(backend.items.map((i) => i.command)).toEqual([
      'new',
      'stop',
      'resume',
      'status',
      'help',
      'alpha-skill',
      'manual_ext',
    ]);
    expect(formatSlashSyncSummaryText(first)).toContain('内建 5 条 + 技能 1 条');
    expect(formatSlashSyncSummaryText(first)).toContain('清理 1 条');
    expect(formatSlashSyncSummaryText(first)).toContain('指令面板');
    expect(formatSlashSyncSummaryText(first)).not.toContain('指令列表');

    const ledgerAfterFirst = new SlashPanelLedgerStore(ledgerPath).read('cli_orch');
    expect(ledgerAfterFirst.legacyBuiltinsMigrated).toBe(true);
    expect(ledgerAfterFirst.managedCommands).toContain('alpha-skill');
    expect(ledgerAfterFirst.managedCommands).not.toContain('manual_ext');

    // Removing alpha-skill cleans it up on next sync while leaving manual_ext intact.
    skills = [];
    const second = await syncProfileSlashCommands({
      channel,
      appId: 'cli_orch',
      profileConfig,
      profileDir: dir,
      stateFile: ledgerPath,
      commandCatalog: catalog,
      forceReload: true,
    });
    expect(second.deleted).toEqual([
      { command: 'alpha-skill', commandId: expect.any(String), reason: 'removed-skill' },
    ]);
    expect(backend.items.some((i) => i.command === 'alpha-skill')).toBe(false);
    expect(backend.items.some((i) => i.command === 'manual_ext')).toBe(true);
  });
});
