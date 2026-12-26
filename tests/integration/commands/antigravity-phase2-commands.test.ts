import type { LarkChannel } from '@larksuite/channel';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { antigravityCapability, capabilityForProfile } from '../../../src/agent/capability.js';
import {
  clearAntigravityUsageCacheForTests,
  setCachedAntigravityUsageForTests,
  type AntigravityUsageSnapshot,
} from '../../../src/agent/antigravity-usage.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig, type AgentKind } from '../../../src/config/profile-schema.js';
import { evaluateRunPolicy } from '../../../src/policy/run-policy.js';
import { resolveWorkingDirectory } from '../../../src/policy/workspace.js';
import { SessionCatalog, type SessionCatalogIdentity } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

const SAMPLE_USAGE: AntigravityUsageSnapshot = {
  fetchedAt: Date.now(),
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { name: 'Five Hour Limit Remaining', window: '5h', remainingPercent: 92 },
        { name: 'Weekly Limit Remaining', window: 'weekly', remainingPercent: 80 },
      ],
    },
  ],
};

afterEach(async () => {
  clearAntigravityUsageCacheForTests();
  await Promise.all(cleanups.splice(0).map((c) => c()));
});

describe('Antigravity Phase 2 commands', () => {
  it('lists native agy history in /resume and resumes external session without setting systemPromptHash', async () => {
    const h = await createHarness('antigravity');
    h.catalog.upsertActive({ ...h.identity, sessionId: 'sess-current', systemPromptHash: 'old-hash' });

    const handled = await h.run('/resume', {
      antigravityHistory: [
        {
          sessionId: 'sess-external-1',
          title: 'Local CLI chat',
          preview: 'hello from terminal',
          stepCount: 14,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });
    expect(handled).toBe(true);
    const cardJson = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(cardJson).toContain('Local CLI chat');
    expect(cardJson).toContain('Antigravity · 14 步');

    const match = cardJson.match(/"cmd":"resume\.use","arg":"([^"]+)"/);
    const nonce = match?.[1];
    expect(nonce).toBeTruthy();

    await expect(h.run(`/resume use ${nonce}`)).resolves.toBe(true);
    const active = h.catalog.activeFor(h.identity);
    expect(active?.sessionId).toBe('sess-external-1');
    expect(active?.systemPromptHash).toBeUndefined();
    expect(h.sessions.getRaw('chat-1')).toBeUndefined();
  });

  it('rejects /resume in group chats for antigravity', async () => {
    const h = await createHarness('antigravity');
    await expect(h.run('/resume', { chatMode: 'group' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('群聊中不展示历史会话详情');
  });

  it('gates /usage behind ADMIN_COMMANDS and DM-only delivery in groups', async () => {
    const h = await createHarness('antigravity', { admins: ['ou_admin'] });

    // Non-admin denied.
    await expect(h.run('/usage', { senderId: 'ou_user' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('管理员');

    // Admin in p2p gets report directly.
    await expect(
      h.run('/usage', { senderId: 'ou_admin', chatMode: 'p2p', usageSnapshot: SAMPLE_USAGE }),
    ).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('92%');

    // Admin in group gets ack in-channel and report via DM to senderId.
    const before = h.channel.sent.length;
    await expect(
      h.run('/usage', { senderId: 'ou_admin', chatMode: 'group', usageSnapshot: SAMPLE_USAGE }),
    ).resolves.toBe(true);
    const newSent = h.channel.sent.slice(before);
    expect(newSent).toHaveLength(2);
    expect(newSent[0]!.chatId).toBe('chat-1');
    expect(JSON.stringify(newSent[0]!.content)).toContain('私信');
    expect(newSent[1]!.chatId).toBe('ou_admin');
    expect(JSON.stringify(newSent[1]!.content)).toContain('92%');
  });

  it('returns clear unsupported notice for /usage on claude/codex', async () => {
    const h = await createHarness('claude', { admins: ['ou_admin'] });
    await expect(h.run('/usage', { senderId: 'ou_admin' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('仅 Antigravity CLI');
  });

  it('shows cached quota in /status only for p2p and hides it in groups', async () => {
    const h = await createHarness('antigravity');

    // Cache miss -> no quota line, instant reply.
    await expect(h.run('/status', { chatMode: 'p2p' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).not.toContain('92%');

    // Cache hit in p2p -> shows summary (shared account cache across profiles).
    setCachedAntigravityUsageForTests(SAMPLE_USAGE);
    await expect(h.run('/status', { chatMode: 'p2p' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('Gemini 5h 92% / 周 80%');

    // Cache hit in group -> must NOT leak quota.
    await expect(h.run('/status', { chatMode: 'group' })).resolves.toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).not.toContain('92%');
  });

  it('marks antigravityCapability.supportsNativeHistory as true', () => {
    expect(antigravityCapability({ permissions: { defaultAccess: 'full', maxAccess: 'full' } }).supportsNativeHistory).toBe(true);
  });
});

async function createHarness(
  agentKind: AgentKind,
  opts: { admins?: string[] } = {},
) {
  const tmp = await createTmpProfile('agy-phase2-cmd-');
  const workspace = await resolveWorkingDirectory(tmp.workspace);
  if (!workspace.ok) throw new Error(workspace.userVisible);

  const profileConfig = createDefaultProfileConfig({
    agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: {
      allowedUsers: ['ou_user', 'ou_admin'],
      ...(opts.admins ? { admins: opts.admins } : {}),
    },
    ...(agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    ...(agentKind === 'antigravity' ? { antigravity: { binaryPath: '/usr/local/bin/agy' } } : {}),
  });
  profileConfig.workspaces.default = workspace.cwdRealpath;

  const channel: FakeChannel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const catalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const capability = capabilityForProfile(profileConfig);
  const policy = evaluateRunPolicy({
    scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_admin' },
    attachments: [],
    prompt: 'probe',
    requestedCwd: workspace.cwdRealpath,
    cwdRealpath: workspace.cwdRealpath,
    access: { ok: true, reason: 'allowed-user' },
    capability,
    profileConfig,
    now: 1000,
  });
  if (!policy.ok) throw new Error(policy.rejectReason.userVisible);

  const identity: SessionCatalogIdentity = {
    scopeId: 'chat-1',
    agentId: agentKind,
    cwdRealpath: workspace.cwdRealpath,
    policyFingerprint: policy.policyFingerprint,
  };
  const controls: Controls = {
    profile: agentKind,
    profileConfig,
    ownerRefreshState: 'unknown',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(tmp.profile, 'config.json'),
    cfg: profileConfig,
    processId: 'proc-phase2',
  };

  cleanups.push(async () => {
    await Promise.all([sessions.flush(), catalog.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });

  return {
    tmp,
    channel,
    sessions,
    catalog,
    workspaces,
    controls,
    identity,
    async run(
      content: string,
      runOpts: {
        senderId?: string;
        chatMode?: 'p2p' | 'group' | 'topic';
        antigravityHistory?: Array<{
          sessionId: string;
          title: string;
          preview: string;
          stepCount: number;
          updatedAtMs: number;
        }>;
        usageSnapshot?: AntigravityUsageSnapshot;
      } = {},
    ) {
      const ctx: CommandContext = {
        channel: channel as unknown as LarkChannel,
        msg: {
          messageId: 'om_cmd_1',
          chatId: 'chat-1',
          chatType: runOpts.chatMode === 'group' ? 'group' : 'p2p',
          senderId: runOpts.senderId ?? 'ou_admin',
          senderName: 'User',
          content,
          rawContentType: 'text',
          resources: [],
          mentions: [],
          mentionAll: false,
          mentionedBot: false,
          createTime: 1000,
        },
        scope: 'chat-1',
        chatMode: runOpts.chatMode ?? 'p2p',
        sessions,
        sessionCatalog: catalog,
        sessionCatalogIdentity: identity,
        workspaces,
        agent: createFakeAgent(),
        activeRuns: new ActiveRuns(),
        controls,
        antigravityHistoryProvider: async () => runOpts.antigravityHistory ?? [],
        antigravityUsageProvider: async () =>
          runOpts.usageSnapshot
            ? { ok: true, snapshot: runOpts.usageSnapshot }
            : { ok: false, error: 'unavailable' },
      };
      return tryHandleCommand(ctx);
    },
  };
}
