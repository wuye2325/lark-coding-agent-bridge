import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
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
  cardUpdates: unknown[];
  streamOpened: number;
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
  updateCard(messageId: string, card: unknown): Promise<void>;
  stream(
    chatId: string,
    input: {
      card?: {
        initial: object;
        producer: (ctrl: { messageId: string; current: object; update: (next: object) => Promise<void> }) => Promise<void>;
      };
    },
  ): Promise<{ messageId: string }>;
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

describe('流式卡片长静默报时与终态上下文占比端到端验证', () => {
  it('首字静默触发自动亮卡报时，输出后撤掉计时，终态卡片底部展示上下文占比', async () => {
    const tmp = await createTmpProfile('silent-wait-context-');
    const workspace = await realpath(tmp.workspace);
    const baseProfileConfig = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'] },
      preferences: { messageReply: 'card', showToolCalls: false, cotMessages: 'off' },
    });
    const profileConfig = {
      ...baseProfileConfig,
      workspaces: { ...baseProfileConfig.workspaces, default: workspace },
    };

    const handlers: MessageHandlerMap = {};
    const cardUpdates: unknown[] = [];
    const channel: FakeChannel = {
      handlers,
      cardUpdates,
      streamOpened: 0,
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
      async send() { return { messageId: 'om_sent_1' }; },
      async updateCard() {},
      async stream(_chatId, input) {
        channel.streamOpened += 1;
        if (input.card) {
          await input.card.producer({
            messageId: 'om_stream_wait_1',
            current: input.card.initial,
            async update(next) {
              cardUpdates.push(next);
            },
          });
        }
        return { messageId: 'om_stream_wait_1' };
      },
      async recallMessage() {},
      async addReaction() { return 'r1'; },
      async removeReaction() {},
    };
    sdkMock.channel = channel;

    let releaseFirstOutput!: () => void;
    const firstOutputGate = new Promise<void>((resolve) => {
      releaseFirstOutput = resolve;
    });
    const agent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      isAvailable: async () => true,
      run(opts) {
        return {
          runId: opts.runId,
          stop: async () => { releaseFirstOutput(); },
          waitForExit: async () => true,
          events: (async function* (): AsyncIterable<AgentEvent> {
            yield { type: 'system', sessionId: 'sess-wait' };
            await firstOutputGate;
            yield { type: 'text', delta: '思考完成，这是回答' };
            yield { type: 'final_text', content: '思考完成，这是回答' };
            yield {
              type: 'usage',
              inputTokens: 90_000,
              outputTokens: 300,
              lastRequestContextTokens: 32_000,
              contextWindowTokens: 200_000,
            };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
        };
      },
    };

    const bridge = await startChannel({
      cfg: profileConfig,
      agent,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      sessionCatalog: new SessionCatalog(join(tmp.profile, 'session-catalog.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      deferInterruptedRunRecovery: true,
      silentWaitTimings: { initialMs: 30, intervalMs: 30 },
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_silent_wait',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });
    cleanups.push(async () => {
      await bridge.disconnect();
      await tmp.cleanup();
    });

    await channel.handlers.message?.({
      messageId: 'om_wait_user_1',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_user',
      senderName: 'User',
      content: '帮我想一个方案',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: Date.now(),
    });

    // 等静默计时器自动打开卡片并刷新计时文案
    await waitFor(() =>
      channel.streamOpened === 1 &&
      cardUpdates.some((card) => JSON.stringify(card).includes('🧠 正在思考 · ')),
    );

    // 放行模型输出
    releaseFirstOutput();
    await waitFor(() =>
      cardUpdates.some((card) => JSON.stringify(card).includes('上下文 16% (32K/200K)')),
    );

    const finalCardJson = JSON.stringify(cardUpdates[cardUpdates.length - 1]);
    expect(finalCardJson).toContain('上下文 16% (32K/200K)');
    expect(finalCardJson).not.toContain('🧠 正在思考 · ');
  });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
