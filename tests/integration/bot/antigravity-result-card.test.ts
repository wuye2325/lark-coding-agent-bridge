import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import { createDefaultProfileConfig, type AgentKind } from '../../../src/config/profile-schema.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ messageId: string; chatId: string; content: unknown; options?: unknown }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: { v6: { application: { get: ReturnType<typeof vi.fn> } } };
    im: {
      v1: {
        message: { get: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };
        messageReaction: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'p2p' | 'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  fetchRawMessage(messageId: string): Promise<Array<{ message_id?: unknown }>>;
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  recallMessage(messageId: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('结果卡片底部 agent 名称展示', () => {
  it.each([
    { agentKind: 'claude' as const, expectedLabel: 'Claude Code', forbiddenLabels: ['Codex', 'Antigravity'] },
    { agentKind: 'codex' as const, expectedLabel: 'Codex', forbiddenLabels: ['Claude Code', 'Antigravity'] },
    { agentKind: 'antigravity' as const, expectedLabel: 'Antigravity', forbiddenLabels: ['Codex', 'Claude Code'] },
  ])('$agentKind 运行结果卡片底部显示 $expectedLabel', async ({ agentKind, expectedLabel, forbiddenLabels }) => {
    const { channel, workspaceName } = await setupBridge(agentKind);

    await channel.handlers.message?.({
      messageId: 'om_user_1',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_user',
      senderName: 'User',
      content: '你现在在哪个 workspace?',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: 1760000001000,
    });

    await waitFor(() => channel.sent.length >= 1);
    const cardJson = JSON.stringify(channel.sent[0]!.content);

    expect(cardJson).toContain(`${expectedLabel} · ${workspaceName} · 处理时长`);
    for (const forbidden of forbiddenLabels) {
      expect(cardJson).not.toContain(`${forbidden} · ${workspaceName} · 处理时长`);
    }
  });
});

async function setupBridge(agentKind: AgentKind) {
  const tmp = await createTmpProfile('result-card-agent-name-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'] },
    ...(agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    ...(agentKind === 'antigravity' ? { antigravity: { binaryPath: '/usr/local/bin/agy' } } : {}),
    preferences: { messageReply: 'card', showToolCalls: false, cotMessages: 'off' },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: { ...baseProfileConfig.workspaces, default: workspace },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));

  const handlers: MessageHandlerMap = {};
  const sent: FakeChannel['sent'] = [];
  const channel: FakeChannel = {
    handlers,
    sent,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: { application: { get: vi.fn(async () => ({ data: { app: { owner: { owner_id: 'ou_owner' } } } })) } },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
            list: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'r1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(next) { Object.assign(handlers, next); },
    async connect() {},
    async disconnect() {},
    async getChatMode() { return 'p2p'; },
    getConnectionStatus() { return { state: 'connected', reconnectAttempts: 0 }; },
    async fetchRawMessage(messageId) { return [{ message_id: messageId }]; },
    async send(chatId, content, options) {
      const messageId = `om_sent_${sent.length + 1}`;
      sent.push({ messageId, chatId, content, options });
      return { messageId };
    },
    async stream() {},
    async recallMessage() {},
    async addReaction() { return 'r1'; },
    async removeReaction() {},
  };
  sdkMock.channel = channel;

  const agent: AgentAdapter = {
    id: agentKind,
    displayName: agentKind,
    isAvailable: async () => true,
    run(opts) {
      return {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: (async function* (): AsyncIterable<AgentEvent> {
          yield { type: 'system', sessionId: 'sess-1' };
          yield { type: 'final_text', content: '当前在 workspace' };
          yield { type: 'done', terminationReason: 'normal' };
        })(),
      };
    },
  };

  const controls = {
    profile: agentKind,
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(tmp.profile, 'config.json'),
    cfg: profileConfig,
    processId: 'proc_result_card_name',
  };

  const bridge = await startChannel({
    cfg: profileConfig,
    agent,
    sessions,
    sessionCatalog,
    workspaces,
    controls,
    debounceMs: 20,
    appPaths: {
      mediaDir: join(tmp.profile, 'media'),
      secretsFile: join(tmp.profile, 'secrets.enc'),
      keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
    },
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return { channel, workspaceName: basename(workspace) };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
