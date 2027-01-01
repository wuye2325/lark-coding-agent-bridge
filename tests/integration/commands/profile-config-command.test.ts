import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NormalizedMessage } from '@larksuite/channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { getSecret, listSecretIds } from '../../../src/config/keystore';
import {
  createDefaultProfileConfig,
  type RootConfig,
} from '../../../src/config/profile-schema';
import { runtimeProfileConfig } from '../../../src/config/profile-store';
import { getMessageReplyMode, getReplyInThreadInGroup, getRequireMentionInGroup, getTerminalActionsMode, secretKeyForApp } from '../../../src/config/schema';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createFakeChannel } from '../../helpers/fake-channel';

vi.mock('../../../src/utils/feishu-auth', () => ({
  validateAppCredentials: vi.fn(async () => ({
    ok: true,
    botName: 'Updated Bot',
    botOpenId: 'ou-bot',
  })),
}));

const identityPolicyMocks = vi.hoisted(() => ({
  applyLarkCliIdentityPolicy: vi.fn(async () => true),
}));

vi.mock('../../../src/lark-cli/identity-policy', async () => {
  const actual = await vi.importActual<typeof import('../../../src/lark-cli/identity-policy')>(
    '../../../src/lark-cli/identity-policy',
  );
  return {
    ...actual,
    applyLarkCliIdentityPolicy: identityPolicyMocks.applyLarkCliIdentityPolicy,
  };
});

const roots: string[] = [];

beforeEach(() => {
  identityPolicyMocks.applyLarkCliIdentityPolicy.mockReset();
  identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValue(true);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('profile-aware account and config commands', () => {
  it('/config exposes the card follow-up setting and applies auto/off to the active profile', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/config');
    const form = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(form).toContain('卡片后续动作');
    expect(form).toContain('"name":"terminal_actions"');
    expect(form).toContain('"content":"自动"');
    expect(form).toContain('"content":"关闭"');

    await h.command('/config submit', { terminal_actions: 'off' });
    const offRoot = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.terminalActions === 'off',
    );
    expect(getTerminalActionsMode(runtimeProfileConfig(offRoot, 'claude'))).toBe('off');
    await vi.waitFor(() => expect(getTerminalActionsMode(h.controls.cfg)).toBe('off'));

    await h.command('/config submit', { terminal_actions: 'auto' });
    const autoRoot = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.terminalActions === 'auto',
    );
    expect(getTerminalActionsMode(runtimeProfileConfig(autoRoot, 'claude'))).toBe('auto');
    await vi.waitFor(() => expect(getTerminalActionsMode(h.controls.cfg)).toBe('auto'));
  });

  it('/config exposes reply_in_thread_in_group defaulting to yes and applies yes/no live', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/config');
    const form = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(form).toContain('群聊默认话题内回复');
    expect(form).toContain('"name":"reply_in_thread_in_group","initial_option":"yes"');

    await h.command('/config submit', { reply_in_thread_in_group: 'no' });
    const offRoot = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.replyInThreadInGroup === false,
    );
    expect(getReplyInThreadInGroup(runtimeProfileConfig(offRoot, 'claude'))).toBe(false);
    await vi.waitFor(() => expect(getReplyInThreadInGroup(h.controls.cfg)).toBe(false));

    await h.command('/config submit', { reply_in_thread_in_group: 'yes' });
    const onRoot = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.replyInThreadInGroup === true,
    );
    expect(getReplyInThreadInGroup(runtimeProfileConfig(onRoot, 'claude'))).toBe(true);
    await vi.waitFor(() => expect(getReplyInThreadInGroup(h.controls.cfg)).toBe(true));
  });

  it('/config exposes 4 reply_style presets and applies all 4 underlying fields together', async () => {
    vi.useFakeTimers();
    const h = await createHarness({
      preferences: {
        messageReply: 'card',
        messageReplyMigrated: true,
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'steer',
      },
    });

    await h.command('/config');
    const form = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(form).toContain('"name":"reply_style","initial_option":"concise_card"');
    expect(form).toContain('高级设置');
    expect(form).not.toContain('"name":"busy_message_mode"');
    expect(form).not.toContain('"name":"message_reply"');
    expect(form).not.toContain('"name":"show_tool_calls"');
    expect(form).not.toContain('"name":"cot_messages"');

    const expected: Array<
      [string, { messageReply: string; showToolCalls: boolean; cotMessages: string; busyMessageMode: string }]
    > = [
      ['transparent_process', { messageReply: 'card', showToolCalls: true, cotMessages: 'off', busyMessageMode: 'steer' }],
      ['cot_bubble', { messageReply: 'card', showToolCalls: false, cotMessages: 'brief', busyMessageMode: 'steer' }],
      ['plain_text', { messageReply: 'text', showToolCalls: false, cotMessages: 'off', busyMessageMode: 'queue' }],
      ['concise_card', { messageReply: 'card', showToolCalls: false, cotMessages: 'off', busyMessageMode: 'steer' }],
    ];
    for (const [preset, prefs] of expected) {
      await h.command('/config submit', { reply_style: preset });
      const root = await waitForRoot(h.rootDir, (candidate) => {
        const p = candidate.profiles.claude?.preferences;
        return (
          p?.messageReply === prefs.messageReply &&
          p?.showToolCalls === prefs.showToolCalls &&
          p?.cotMessages === prefs.cotMessages &&
          p?.busyMessageMode === prefs.busyMessageMode
        );
      });
      expect(root.profiles.claude?.preferences).toMatchObject({
        ...prefs,
        messageReplyMigrated: true,
      });
      await vi.waitFor(() => {
        expect(h.controls.cfg.preferences).toMatchObject(prefs);
      });
    }
  });

  it('preserves all 4 custom reply fields when reply_style=custom and omitted advanced fields are submitted', async () => {
    vi.useFakeTimers();
    const h = await createHarness({
      preferences: {
        messageReply: 'markdown',
        messageReplyMigrated: true,
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
        maxConcurrentRuns: 9,
        runIdleTimeoutMinutes: 25,
        terminalActions: 'off',
      },
    });

    await h.command('/config');
    const form = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(form).toContain('"name":"reply_style","initial_option":"custom"');

    await h.command('/config submit', {
      reply_style: 'custom',
      model: 'claude-opus-4-8',
    });
    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.model === 'claude-opus-4-8',
    );
    expect(root.profiles.claude?.preferences).toMatchObject({
      model: 'claude-opus-4-8',
      messageReply: 'markdown',
      messageReplyMigrated: true,
      showToolCalls: true,
      cotMessages: 'detailed',
      busyMessageMode: 'queue',
      maxConcurrentRuns: 9,
      runIdleTimeoutMinutes: 25,
      terminalActions: 'off',
    });
  });

  it('keeps backward compatibility for legacy submit payloads without reply_style and preserves showToolCalls when omitted', async () => {
    vi.useFakeTimers();
    const h = await createHarness({
      preferences: {
        messageReply: 'card',
        messageReplyMigrated: true,
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'queue',
      },
    });

    await h.command('/config submit', { busy_message_mode: 'steer' });
    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.busyMessageMode === 'steer',
    );
    expect(root.profiles.claude?.preferences).toMatchObject({
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });
    await vi.waitFor(() => expect(h.controls.cfg.preferences?.busyMessageMode).toBe('steer'));

    // Unknown non-empty reply_style fails closed and ignores legacy fields.
    await h.command('/config submit', {
      reply_style: 'unknown_preset',
      message_reply: 'text',
      show_tool_calls: 'show',
      cot_messages: 'detailed',
      busy_message_mode: 'queue',
      model: 'claude-opus-4-8',
    });
    const unchanged = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.model === 'claude-opus-4-8',
    );
    expect(unchanged.profiles.claude?.preferences).toMatchObject({
      model: 'claude-opus-4-8',
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });
  });

  it('saves /config submit into the active v2 profile without flattening root config', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/config submit', {
      message_reply: 'text',
      show_tool_calls: 'hide',
      max_concurrent_runs: '7',
      run_idle_timeout_minutes: '15',
      require_mention_in_group: 'no',
      lark_cli_identity: 'user-default',
    });

    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.messageReply === 'text',
    );
    expect(root.schemaVersion).toBe(2);
    expect(root.activeProfile).toBe('claude');
    expect(root.profiles['codex-dev']).toBeDefined();
    expect(root.profiles.claude?.preferences).toMatchObject({
      messageReply: 'text',
      messageReplyMigrated: true,
      showToolCalls: false,
      maxConcurrentRuns: 7,
      runIdleTimeoutMinutes: 15,
    });
    expect(root.profiles.claude?.access.requireMentionInGroup).toBe(false);
    expect(root.profiles.claude?.larkCli.identityPreset).toBe('user-default');
    expect(root.profiles.claude?.larkCli.localUserImport).toMatchObject({
      status: 'not-needed',
      reason: 'manual-user-default',
    });
    expect(getRequireMentionInGroup(runtimeProfileConfig(root, 'claude'))).toBe(false);
    expect((root as unknown as { accounts?: unknown }).accounts).toBeUndefined();
  });

  it('persists the picked model and clears it when "default" is chosen', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/config submit', {
      model: 'claude-opus-4-8',
      message_reply: 'text',
    });
    const withModel = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.model === 'claude-opus-4-8',
    );
    expect(withModel.profiles.claude?.preferences.model).toBe('claude-opus-4-8');

    await h.command('/config submit', {
      model: 'default',
      message_reply: 'text',
    });
    const cleared = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.model === undefined,
    );
    expect(cleared.profiles.claude?.preferences.model).toBeUndefined();
  });

  it('persists and clears reasoning_effort for a Claude profile', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/config submit', {
      reasoning_effort: 'max',
      message_reply: 'text',
    });
    const withEffort = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.reasoningEffort === 'max',
    );
    expect(withEffort.profiles.claude?.preferences.reasoningEffort).toBe('max');

    await h.command('/config submit', {
      reasoning_effort: 'default',
      message_reply: 'text',
    });
    const cleared = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.reasoningEffort === undefined,
    );
    expect(cleared.profiles.claude?.preferences.reasoningEffort).toBeUndefined();
  });

  it('shows and saves GPT-6.1 Terra for a Codex profile', async () => {
    vi.useFakeTimers();
    const h = await createHarness({ profile: 'codex-dev' });

    await h.command('/config');
    const form = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(form).toContain('GPT-6.1 Terra');
    expect(form).toContain('gpt-6.1-terra');

    await h.command('/config submit', {
      model: 'gpt-6.1-terra',
      message_reply: 'text',
    });
    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles['codex-dev']?.preferences.model === 'gpt-6.1-terra',
    );
    expect(root.profiles['codex-dev']?.preferences.model).toBe('gpt-6.1-terra');
  });

  it('keeps the current message reply mode when the config submit payload omits it', async () => {
    vi.useFakeTimers();
    const h = await createHarness({
      preferences: {
        messageReply: 'text',
        messageReplyMigrated: true,
      },
    });

    await h.command('/config submit', {
      show_tool_calls: 'show',
      max_concurrent_runs: '8',
      run_idle_timeout_minutes: '20',
      require_mention_in_group: 'yes',
    });

    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.preferences.maxConcurrentRuns === 8,
    );
    expect(root.profiles.claude?.preferences.messageReply).toBe('text');
    expect(root.profiles.claude?.preferences.messageReplyMigrated).toBe(true);
    expect(getMessageReplyMode(runtimeProfileConfig(root, 'claude'))).toBe('text');
  });

  it('does not save a lark-cli identity change when applying the runtime policy fails', async () => {
    vi.useFakeTimers();
    identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValueOnce(false);
    const h = await createHarness();

    await h.command('/config submit', {
      message_reply: 'text',
      show_tool_calls: 'hide',
      max_concurrent_runs: '7',
      run_idle_timeout_minutes: '15',
      require_mention_in_group: 'no',
      lark_cli_identity: 'user-default',
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(h.channel.sent.length).toBeGreaterThan(0);
    });

    const root = await readRoot(h.rootDir);
    expect(root.profiles.claude?.larkCli.identityPreset).toBe('bot-only');
    expect(root.profiles.claude?.preferences.messageReply).not.toBe('text');
    expect(appliedLarkCliIdentities()).toEqual([
      'user-default',
      'bot-only',
    ]);
    const card = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(card).toContain('保存失败');
    expect(card).toContain('lark-cli 身份策略');
    expect(card).not.toContain('偏好已保存');
  });

  it('rolls back lark-cli identity when saving config fails after applying the runtime policy', async () => {
    vi.useFakeTimers();
    const applied = deferred<boolean>();
    identityPolicyMocks.applyLarkCliIdentityPolicy
      .mockImplementationOnce(async () => applied.promise)
      .mockResolvedValue(true);
    const h = await createHarness();

    await h.command('/config submit', {
      message_reply: 'text',
      show_tool_calls: 'hide',
      max_concurrent_runs: '7',
      run_idle_timeout_minutes: '15',
      require_mention_in_group: 'no',
      lark_cli_identity: 'user-default',
    });
    await Promise.resolve();
    await writeFile(resolveAppPaths({ rootDir: h.rootDir }).configFile, '{invalid json', 'utf8');
    applied.resolve(true);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(h.channel.sent.length).toBeGreaterThan(0);
    });

    expect(appliedLarkCliIdentities()).toEqual([
      'user-default',
      'bot-only',
    ]);
    const card = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(card).toContain('保存失败');
    expect(card).toContain('已回滚');
    expect(card).not.toContain('未做任何修改');
    expect(card).not.toContain('偏好已保存');
  });

  it('saves /account submit into the active v2 profile and profile-local keystore', async () => {
    vi.useFakeTimers();
    const h = await createHarness();

    await h.command('/account submit', {
      app_id: 'cli_new',
      app_secret: 'new-secret',
      tenant: 'lark',
    });

    const root = await waitForRoot(h.rootDir, (candidate) =>
      candidate.profiles.claude?.accounts.app.id === 'cli_new',
    );
    expect(root.schemaVersion).toBe(2);
    expect(root.profiles['codex-dev']).toBeDefined();
    expect(root.profiles.claude?.accounts.app).toMatchObject({
      id: 'cli_new',
      tenant: 'lark',
      secret: {
        source: 'exec',
        provider: 'bridge',
        id: secretKeyForApp('cli_new'),
      },
    });
    expect(root.secrets?.providers?.bridge?.command).toContain('secrets-getter');
    expect((root as unknown as { accounts?: unknown }).accounts).toBeUndefined();
    await expect(
      getSecret(secretKeyForApp('cli_new'), resolveAppPaths({ rootDir: h.rootDir, profile: 'claude' })),
    ).resolves.toBe('new-secret');
    const claudePaths = resolveAppPaths({ rootDir: h.rootDir, profile: 'claude' });
    const codexPaths = resolveAppPaths({ rootDir: h.rootDir, profile: 'codex-dev' });
    expect(claudePaths.secretsFile).not.toBe(codexPaths.secretsFile);
    await expect(
      listSecretIds(codexPaths),
    ).resolves.not.toContain(secretKeyForApp('cli_new'));
  });
});

async function createHarness(options: {
  profile?: 'claude' | 'codex-dev';
  preferences?: RootConfig['profiles'][string]['preferences'];
} = {}): Promise<{
  rootDir: string;
  channel: ReturnType<typeof createFakeChannel>;
  controls: Controls;
  command(content: string, formValue?: Record<string, unknown>): Promise<boolean>;
}> {
  const rootDir = await mkdtemp(join(tmpdir(), 'bridge-profile-config-command-'));
  roots.push(rootDir);
  const workspace = join(rootDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const profile = options.profile ?? 'claude';
  const root = await writeRoot(rootDir, workspace, options.preferences, profile);
  const profileConfig = root.profiles[profile]!;
  const appPaths = resolveAppPaths({ rootDir, profile });
  const channel = createFakeChannel();
  const sessions = new SessionStore(appPaths.sessionsFile);
  const workspaces = new WorkspaceStore(appPaths.workspacesFile);
  const controls = {
    profile,
    profileConfig,
    botOwnerId: 'ou-admin',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath: appPaths.configFile,
    cfg: runtimeProfileConfig(root, profile),
    processId: 'proc-1',
  } satisfies Controls;

  return {
    rootDir,
    channel,
    controls,
    command: (content: string, formValue?: Record<string, unknown>) =>
      tryHandleCommand({
        channel: channel as unknown as CommandContext['channel'],
        msg: message(content),
        scope: 'chat-1',
        chatMode: 'p2p',
        sessions,
        workspaces,
        agent: new FakeAgentAdapter(),
        activeRuns: new ActiveRuns(),
        controls,
        formValue,
        fromCardAction: true,
      }),
  };
}

async function writeRoot(
  rootDir: string,
  workspace: string,
  preferences: RootConfig['profiles'][string]['preferences'] = {},
  activeProfile: 'claude' | 'codex-dev' = 'claude',
): Promise<RootConfig> {
  const root: RootConfig = {
    schemaVersion: 2,
    activeProfile,
    preferences: {},
    profiles: {
      claude: createDefaultProfileConfig({
        agentKind: 'claude',
        accounts: {
          app: { id: 'cli_old', secret: '${APP_SECRET}', tenant: 'feishu' },
        },
        access: { admins: ['ou-admin'] },
      }),
      'codex-dev': createDefaultProfileConfig({
        agentKind: 'codex',
        accounts: {
          app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' },
        },
        codex: { binaryPath: 'codex' },
      }),
    },
  };
  root.profiles.claude!.workspaces.default = workspace;
  root.profiles['codex-dev']!.workspaces.default = workspace;
  root.profiles[activeProfile]!.preferences = {
    ...root.profiles[activeProfile]!.preferences,
    ...preferences,
  };
  await writeJson(resolveAppPaths({ rootDir }).configFile, root);
  await writeFile(join(rootDir, 'active-profile'), `${activeProfile}\n`, 'utf8');
  return root;
}

async function readRoot(rootDir: string): Promise<RootConfig> {
  return JSON.parse(await readFile(resolveAppPaths({ rootDir }).configFile, 'utf8')) as RootConfig;
}

async function waitForRoot(
  rootDir: string,
  predicate: (root: RootConfig) => boolean,
): Promise<RootConfig> {
  let lastRoot = await readRoot(rootDir);
  await vi.waitFor(async () => {
    lastRoot = await readRoot(rootDir);
    expect(predicate(lastRoot)).toBe(true);
  }, { timeout: 5000 });
  return lastRoot;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function appliedLarkCliIdentities(): unknown[] {
  return (
    identityPolicyMocks.applyLarkCliIdentityPolicy.mock.calls as unknown as Array<[unknown, unknown]>
  ).map((call) => call[1]);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function message(content: string): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 20)}`,
    chatId: 'chat-1',
    chatType: 'p2p',
    senderId: 'ou-admin',
    senderName: 'Admin',
    content,
    resources: [],
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}
