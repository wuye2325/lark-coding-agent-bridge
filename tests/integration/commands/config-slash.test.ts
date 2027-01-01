import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { SLASH_COMMAND_TENANT_SCOPES } from '../../../src/bot/slash-commands';
import {
  cancelPendingSlashScopeGrants,
  tryHandleCommand,
  type CommandContext,
  type Controls,
} from '../../../src/commands/index';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { runtimeProfileConfig } from '../../../src/config/profile-store';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';

const wizardMock = vi.hoisted(() => ({
  requestScopeGrantLink: vi.fn(),
}));

vi.mock('../../../src/bot/wizard', async () => {
  const actual = await vi.importActual<typeof import('../../../src/bot/wizard')>('../../../src/bot/wizard');
  return {
    ...actual,
    requestScopeGrantLink: wizardMock.requestScopeGrantLink,
  };
});

const roots: string[] = [];

beforeEach(() => {
  wizardMock.requestScopeGrantLink.mockReset();
});

afterEach(async () => {
  cancelPendingSlashScopeGrants();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('/config slash command', () => {
  it('syncs slash commands directly when the app already has both scopes', async () => {
    const h = await createHarness({
      grantedScopes: [...SLASH_COMMAND_TENANT_SCOPES],
      existingCommands: ['new', 'external_keep'],
    });

    expect(await h.command('/config slash', 'ou_owner')).toBe(true);
    expect(wizardMock.requestScopeGrantLink).not.toHaveBeenCalled();

    const replyText = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(replyText).toContain('指令面板已同步');
    expect(replyText).toContain('新增');
    expect(replyText).toContain('重排/更新 1 条');
    expect(replyText).toContain('已有 2 条');
    expect(h.remote.has('external_keep')).toBe(true);
    expect(h.remote.has('help')).toBe(true);
    expect(h.remote.has('config')).toBe(true);
    expect(h.items.map((item) => item.command).slice(0, 6)).toEqual([
      'new',
      'stop',
      'resume',
      'config',
      'status',
      'help',
    ]);
    expect(h.items.at(-1)?.command).toBe('external_keep');
  });

  it('sends an incremental auth link card when scopes are missing and auto-syncs after completion', async () => {
    let resolveAuth!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveAuth = resolve;
    });
    wizardMock.requestScopeGrantLink.mockResolvedValue({
      url: 'https://open.feishu.cn/auth/slash-test',
      expireIn: 600,
      completion,
    });

    const h = await createHarness({ grantedScopes: [] });
    expect(await h.command('/config slash', 'ou_owner')).toBe(true);

    expect(wizardMock.requestScopeGrantLink).toHaveBeenCalledWith({
      appId: 'cli_slash',
      tenantScopes: [...SLASH_COMMAND_TENANT_SCOPES],
      signal: expect.any(AbortSignal),
    });
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain(
      'https://open.feishu.cn/auth/slash-test',
    );
    expect(h.remote.size).toBe(0);

    resolveAuth();
    await vi.waitFor(() => {
      const updates = h.channel.rawClient.requests.filter((r) => r.method === 'cardkit.v1.card.update');
      expect(updates).toHaveLength(1);
    });

    expect(h.remote.has('new')).toBe(true);
    expect(h.remote.has('help')).toBe(true);
    const updateJson = JSON.stringify(
      h.channel.rawClient.requests.find((r) => r.method === 'cardkit.v1.card.update')?.params,
    );
    expect(updateJson).toContain('授权成功');
    expect(updateJson).toContain('已自动同步');
  });

  it('rejects non-admin users', async () => {
    const h = await createHarness({ grantedScopes: [...SLASH_COMMAND_TENANT_SCOPES] });
    expect(await h.command('/config slash', 'ou_stranger')).toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('仅管理员可用');
    expect(wizardMock.requestScopeGrantLink).not.toHaveBeenCalled();
  });

  it('still syncs and sends a plain-text confirmation when the auth card falls back to text', async () => {
    let resolveAuth!: () => void;
    wizardMock.requestScopeGrantLink.mockResolvedValue({
      url: 'https://open.feishu.cn/auth/slash-fallback',
      expireIn: 600,
      completion: new Promise<void>((resolve) => {
        resolveAuth = resolve;
      }),
    });

    const h = await createHarness({ grantedScopes: [] });
    vi.spyOn(h.channel, 'createCard').mockRejectedValueOnce(
      new Error('cardkit down'),
    );

    expect(await h.command('/config slash', 'ou_owner')).toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('https://open.feishu.cn/auth/slash-fallback');

    resolveAuth();
    await vi.waitFor(() => {
      expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('已自动同步');
    });
    expect(h.remote.has('new')).toBe(true);
  });

  it('aborts prior polling on repeated /config slash and cancels on disconnect', async () => {
    const calls: Array<{ signal: AbortSignal; resolve: () => void }> = [];
    wizardMock.requestScopeGrantLink.mockImplementation(
      (opts: { signal: AbortSignal }) =>
        new Promise((resolveLink) => {
          let resolveCompletion!: () => void;
          const completion = new Promise<void>((res) => {
            resolveCompletion = res;
          });
          calls.push({ signal: opts.signal, resolve: resolveCompletion });
          resolveLink({
            url: `https://open.feishu.cn/auth/slash-${calls.length}`,
            expireIn: 600,
            completion,
          });
        }),
    );

    const h = await createHarness({ grantedScopes: [] });
    await h.command('/config slash', 'ou_owner');
    await h.command('/config slash', 'ou_owner');

    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.signal.aborted).toBe(false);

    cancelPendingSlashScopeGrants('claude');
    expect(calls[1]!.signal.aborted).toBe(true);

    calls[1]!.resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(h.remote.size).toBe(0);
  });

  it('does not send an auth card or sync when cancelled before requestScopeGrantLink resolves', async () => {
    let resolveLink!: (value: { url: string; expireIn: number; completion: Promise<void> }) => void;
    let rejectCompletion!: (err: Error) => void;
    wizardMock.requestScopeGrantLink.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLink = resolve;
        }),
    );

    const h = await createHarness({ grantedScopes: [] });
    const pending = h.command('/config slash', 'ou_owner');
    await vi.waitFor(() => expect(wizardMock.requestScopeGrantLink).toHaveBeenCalledTimes(1));

    cancelPendingSlashScopeGrants('claude');
    resolveLink({
      url: 'https://open.feishu.cn/auth/stale-link',
      expireIn: 600,
      completion: new Promise<void>((_resolve, reject) => {
        rejectCompletion = reject;
      }),
    });
    await pending;
    rejectCompletion(new Error('aborted'));
    await new Promise((r) => setTimeout(r, 20));

    expect(h.channel.sent).toHaveLength(0);
    expect(h.remote.size).toBe(0);
  });
});

async function createHarness(opts: {
  grantedScopes: string[];
  existingCommands?: string[];
}) {
  const rootDir = await mkdtemp(join(tmpdir(), 'config-slash-'));
  roots.push(rootDir);
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_slash', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_owner'], allowedChats: [], admins: [] },
  });
  const cfg = runtimeProfileConfig(
    {
      schemaVersion: 2,
      activeProfile: 'claude',
      preferences: {},
      profiles: { claude: profileConfig },
    },
    'claude',
  );
  const items: Array<Record<string, unknown>> = (opts.existingCommands ?? []).map((command, idx) => ({
    command,
    command_id: `id_${command}`,
    create_time: String(1_700_000_000 - idx),
  }));
  const remote = new Map<string, Record<string, unknown>>(
    items.map((item) => [item.command as string, item]),
  );
  let clock = 1_700_000_010;

  const channel = createFakeChannel();
  const raw = channel.rawClient as unknown as {
    application: { application: { get: () => Promise<unknown> } };
    request: (payload: { method: string; url: string; data?: unknown }) => Promise<unknown>;
  };
  raw.application = {
    application: {
      get: async () => ({
        data: { app: { scopes: opts.grantedScopes.map((scope) => ({ scope })) } },
      }),
    },
  };
  raw.request = async (payload) => {
    if (payload.method === 'GET' && payload.url === '/open-apis/application/v7/app_slash_commands') {
      return { code: 0, data: { items: items.map((item) => ({ ...item })) } };
    }
    if (payload.method === 'POST' && payload.url === '/open-apis/application/v7/app_slash_commands') {
      const data = payload.data as { command: string; description: Record<string, unknown>; icon?: unknown };
      const id = `created_${data.command}`;
      clock += 1;
      const entry = { ...data, command_id: id, create_time: String(clock) };
      items.unshift(entry);
      remote.set(data.command, entry);
      return { code: 0, data: { command_id: id } };
    }
    if (payload.method === 'PATCH' && payload.url.startsWith('/open-apis/application/v7/app_slash_commands/')) {
      const id = decodeURIComponent(payload.url.split('/').pop() ?? '');
      const target = items.find((item) => item.command_id === id);
      if (!target) return { code: 404, msg: 'command not found' };
      const data = payload.data as { description?: Record<string, unknown>; icon?: unknown };
      if (data.description) target.description = data.description;
      if (data.icon) target.icon = data.icon;
      return { code: 0, data: { command_id: id } };
    }
    if (payload.method === 'DELETE' && payload.url.startsWith('/open-apis/application/v7/app_slash_commands/')) {
      const id = decodeURIComponent(payload.url.split('/').pop() ?? '');
      const idx = items.findIndex((item) => item.command_id === id);
      if (idx === -1) return { code: 404, msg: 'command not found' };
      const [removed] = items.splice(idx, 1);
      if (typeof removed?.command === 'string') remote.delete(removed.command);
      return { code: 0, data: {} };
    }
    throw new Error(`Unexpected request: ${payload.method} ${payload.url}`);
  };

  const controls: Controls = {
    profile: 'claude',
    profileConfig,
    botOwnerId: 'ou_owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(rootDir, 'config.json'),
    cfg,
    processId: 'proc-1',
  };
  const sessions = new SessionStore(join(rootDir, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(rootDir, 'workspaces.json'));
  const activeRuns = new ActiveRuns();
  const agent = new FakeAgentAdapter({ id: 'claude', events: [] });

  return {
    channel,
    remote,
    items,
    async command(content: string, senderId: string): Promise<boolean> {
      const msg: NormalizedMessage = {
        messageId: 'om_cmd',
        chatId: 'oc_p2p',
        chatType: 'p2p',
        senderId,
        senderName: senderId,
        content,
        rawContentType: 'text',
        resources: [],
        mentions: [],
        mentionAll: false,
        mentionedBot: false,
        createTime: Date.now(),
      };
      const ctx: CommandContext = {
        channel: channel as unknown as LarkChannel,
        msg,
        scope: 'oc_p2p',
        chatMode: 'p2p',
        sessions,
        workspaces,
        agent,
        activeRuns,
        controls,
      };
      return tryHandleCommand(ctx);
    },
  };
}
