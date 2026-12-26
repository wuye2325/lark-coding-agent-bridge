import type { NormalizedMessage } from '@larksuite/channel';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import { RESTART_INTERRUPTED_NOTICE } from '../../../src/bot/interrupted-runs.js';
import { CallbackRegistryStore } from '../../../src/card/callback-registry.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { log } from '../../../src/core/logger.js';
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
  updatedCards: Array<{ messageId: string; card: unknown }>;
  removedReactions: Array<{ messageId: string; reactionId: string }>;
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
  stream(chatId: string, input: { card?: { initial: object; producer: (ctrl: { messageId: string; current: object; update: (next: object) => Promise<void> }) => Promise<void> } }): Promise<{ messageId: string }>;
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

function createFakeChannel(): FakeChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeChannel['sent'] = [];
  const updatedCards: FakeChannel['updatedCards'] = [];
  const removedReactions: FakeChannel['removedReactions'] = [];
  const channel: FakeChannel = {
    handlers,
    sent,
    updatedCards,
    removedReactions,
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
    async updateCard(messageId, card) {
      updatedCards.push({ messageId, card });
    },
    async stream(_chatId, input) {
      const messageId = 'om_stream_1';
      if (input.card) {
        await input.card.producer({
          messageId,
          current: input.card.initial,
          async update() {},
        });
      }
      return { messageId };
    },
    async recallMessage() {},
    async addReaction() { return 'rx_typing_1'; },
    async removeReaction(messageId, reactionId) {
      removedReactions.push({ messageId, reactionId });
    },
  };
  return channel;
}

async function createProfileFixture(messageReply: 'card' | 'markdown' = 'card') {
  const tmp = await createTmpProfile('interrupted-recovery-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'] },
    preferences: { messageReply, showToolCalls: false, cotMessages: 'off' },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: { ...baseProfileConfig.workspaces, default: workspace },
  };
  cleanups.push(() => tmp.cleanup());
  return { tmp, profileConfig, activeRunsFile: join(tmp.profile, 'active-runs.json') };
}

describe('中断运行重启恢复集成测试', () => {
  it('disconnect 截断流式卡运行后保留 interrupted-by-restart 快照，重启原地收尾并清盘', async () => {
    const { tmp, profileConfig, activeRunsFile } = await createProfileFixture('card');
    const channel1 = createFakeChannel();
    sdkMock.channel = channel1;

    let stopSignal!: () => void;
    const hangingAgent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      isAvailable: async () => true,
      run(opts) {
        const stopped = new Promise<void>((resolve) => {
          stopSignal = resolve;
        });
        return {
          runId: opts.runId,
          stop: async () => { stopSignal(); },
          waitForExit: async () => true,
          events: (async function* (): AsyncIterable<AgentEvent> {
            yield { type: 'system', sessionId: 'sess-hang' };
            yield { type: 'text', delta: '正在处理长任务...' };
            await stopped;
          })(),
        };
      },
    };

    const sessions1 = new SessionStore(join(tmp.profile, 'sessions.json'));
    const sessionCatalog1 = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
    const workspaces1 = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const bridge1 = await startChannel({
      cfg: profileConfig,
      agent: hangingAgent,
      sessions: sessions1,
      sessionCatalog: sessionCatalog1,
      workspaces: workspaces1,
      deferInterruptedRunRecovery: true,
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_boot_1',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });

    await channel1.handlers.message?.({
      messageId: 'om_user_1',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_user',
      senderName: 'User',
      content: '帮我跑个长任务',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: Date.now(),
    });

    await waitFor(async () => {
      try {
        const raw = JSON.parse(await readFile(activeRunsFile, 'utf8')) as { runs: Array<{ cardMessageId?: string }> };
        return raw.runs.some((r) => r.cardMessageId === 'om_stream_1');
      } catch {
        return false;
      }
    });

    const failSpy = vi.spyOn(log, 'fail');
    await bridge1.disconnect();
    expect(
      failSpy.mock.calls.some(([phase, err]) => phase === 'run-topic' || String(err).includes('callback registry 已关闭')),
    ).toBe(false);
    const afterDisconnect = JSON.parse(await readFile(activeRunsFile, 'utf8')) as {
      runs: Array<{ status: string; cardMessageId?: string }>;
    };
    expect(afterDisconnect.runs).toHaveLength(1);
    expect(afterDisconnect.runs[0]!.status).toBe('interrupted-by-restart');
    expect(afterDisconnect.runs[0]!.cardMessageId).toBe('om_stream_1');

    // 模拟重启上线
    const channel2 = createFakeChannel();
    sdkMock.channel = channel2;
    const bridge2 = await startChannel({
      cfg: profileConfig,
      agent: hangingAgent,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      sessionCatalog: new SessionCatalog(join(tmp.profile, 'session-catalog.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      deferInterruptedRunRecovery: true,
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_boot_2',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });
    cleanups.push(() => bridge2.disconnect());

    await bridge2.recoverInterruptedRuns();
    expect(channel2.updatedCards).toHaveLength(1);
    expect(channel2.updatedCards[0]!.messageId).toBe('om_stream_1');
    expect(JSON.stringify(channel2.updatedCards[0]!.card)).toContain(RESTART_INTERRUPTED_NOTICE);
    expect(channel2.sent).toHaveLength(0);

    const afterRecover = JSON.parse(await readFile(activeRunsFile, 'utf8')) as { runs: unknown[] };
    expect(afterRecover.runs).toEqual([]);
  });

  it('断电重启后对磁盘残留的 running CoT 调用 complete(error) 并补发中断卡', async () => {
    const { tmp, profileConfig, activeRunsFile } = await createProfileFixture('markdown');
    const now = Date.now();
    await writeFile(
      activeRunsFile,
      JSON.stringify({
        version: 1,
        runs: [{
          runId: 'run-power-loss',
          bootId: 'dead-boot',
          chatId: 'oc_dm',
          originMessageId: 'om_origin_dead',
          cot: { cotId: 'cot-dead', messageId: 'om_cot_dead' },
          typingReactionId: 'rx_dead',
          startedAt: now - 30_000,
          updatedAt: now - 10_000,
          status: 'running',
        }],
      }),
      'utf8',
    );

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-token', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/message_cot/complete/cot-dead')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const channel = createFakeChannel();
    sdkMock.channel = channel;
    const noopAgent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      isAvailable: async () => true,
      run(opts) {
        return {
          runId: opts.runId,
          stop: async () => {},
          waitForExit: async () => true,
          events: (async function* () {
            yield { type: 'done' as const, terminationReason: 'normal' as const };
          })(),
        };
      },
    };
    const bridge = await startChannel({
      cfg: profileConfig,
      agent: noopAgent,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      sessionCatalog: new SessionCatalog(join(tmp.profile, 'session-catalog.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      deferInterruptedRunRecovery: true,
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_power_recover',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });
    cleanups.push(() => bridge.disconnect());

    await bridge.recoverInterruptedRuns();

    const completeCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes('/message_cot/complete/cot-dead'));
    expect(completeCalls).toHaveLength(1);
    expect(String(completeCalls[0]![0])).toContain('reason=error');
    expect(channel.removedReactions).toEqual([{ messageId: 'om_origin_dead', reactionId: 'rx_dead' }]);
    expect(channel.sent).toHaveLength(1);
    expect(JSON.stringify(channel.sent[0]!.content)).toContain(RESTART_INTERRUPTED_NOTICE);
    expect(channel.sent[0]!.options).toEqual({ replyTo: 'om_origin_dead' });

    const afterRecover = JSON.parse(await readFile(activeRunsFile, 'utf8')) as { runs: unknown[] };
    expect(afterRecover.runs).toEqual([]);
  });

  it('正常完成的运行清空 active-runs.json，不会在重启后误触发恢复', async () => {
    const { tmp, profileConfig, activeRunsFile } = await createProfileFixture('markdown');
    const channel1 = createFakeChannel();
    sdkMock.channel = channel1;
    const okAgent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      isAvailable: async () => true,
      run(opts) {
        return {
          runId: opts.runId,
          stop: async () => {},
          waitForExit: async () => true,
          events: (async function* (): AsyncIterable<AgentEvent> {
            yield { type: 'system', sessionId: 'sess-ok' };
            yield { type: 'final_text', content: '已完成' };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
        };
      },
    };

    const bridge1 = await startChannel({
      cfg: profileConfig,
      agent: okAgent,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      sessionCatalog: new SessionCatalog(join(tmp.profile, 'session-catalog.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      deferInterruptedRunRecovery: true,
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_ok_1',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });

    await channel1.handlers.message?.({
      messageId: 'om_ok_1',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_user',
      senderName: 'User',
      content: '你好',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: Date.now(),
    });
    await waitFor(() => channel1.sent.length >= 1);
    await waitFor(async () => {
      try {
        const raw = JSON.parse(await readFile(activeRunsFile, 'utf8')) as { runs: unknown[] };
        return raw.runs.length === 0;
      } catch {
        return false;
      }
    });
    await bridge1.disconnect();

    const channel2 = createFakeChannel();
    sdkMock.channel = channel2;
    const bridge2 = await startChannel({
      cfg: profileConfig,
      agent: okAgent,
      sessions: new SessionStore(join(tmp.profile, 'sessions.json')),
      sessionCatalog: new SessionCatalog(join(tmp.profile, 'session-catalog.json')),
      workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
      deferInterruptedRunRecovery: true,
      controls: {
        profile: 'claude',
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: 'proc_ok_2',
      },
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });
    cleanups.push(() => bridge2.disconnect());
    await bridge2.recoverInterruptedRuns();
    expect(channel2.sent).toHaveLength(0);
    expect(channel2.updatedCards).toHaveLength(0);
    expect(channel2.removedReactions).toHaveLength(0);
  });

  it('CallbackRegistryStore 关闭后 getRunTopic 返回 undefined 不抛错', async () => {
    const { tmp } = await createProfileFixture('markdown');
    const registry = new CallbackRegistryStore(join(tmp.profile, 'callback-registry.json'));
    const token = await registry.beginRun({
      runId: 'run-closed-topic',
      scope: 'oc_dm',
      chatId: 'oc_dm',
      operatorOpenId: 'ou_user',
      agentId: 'claude',
      policyFingerprint: 'fp-1',
    });
    await registry.setRunTopic(token, '关闭前主题');
    await registry.close();
    await expect(registry.getRunTopic(token)).resolves.toBeUndefined();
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
