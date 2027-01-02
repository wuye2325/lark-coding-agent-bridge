import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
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
      debounceMs: 20,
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

  it('隐藏工具时 tool 事件不误杀静默报时器，codex 懒开卡仍按时亮卡', async () => {
    let releaseFinal!: () => void;
    const finalGate = new Promise<void>((resolve) => {
      releaseFinal = resolve;
    });
    const toolDoneSeen = vi.spyOn(log, 'info');
    const h = await createCardHarness({
      agentKind: 'codex',
      showToolCalls: false,
      cotMessages: 'off',
      silentWaitTimings: { initialMs: 120, intervalMs: 120 },
      runEvents: async function* () {
        yield { type: 'system', threadId: 'thread-hidden-tool' };
        yield { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'sleep 1' } };
        yield { type: 'tool_result', id: 'tool-1', output: 'ok', isError: false };
        await finalGate;
        yield { type: 'final_text', content: '工具完成后的回答' };
        yield { type: 'done', threadId: 'thread-hidden-tool', terminationReason: 'normal' };
      },
      onCleanup: () => releaseFinal(),
    });

    await h.sendUserMessage('om_wait_tool_1', '跑个隐藏工具');
    await waitFor(
      () => toolDoneSeen.mock.calls.some((call) => call[0] === 'agent' && call[1] === 'tool-done'),
      2000,
    );
    expect(h.channel.streamOpened).toBe(0);
    await waitFor(
      () => h.channel.streamOpened === 1 && h.cardUpdates.length > 0,
      600,
    );
    expect(JSON.stringify(h.cardUpdates[h.cardUpdates.length - 1])).toContain('🧰 正在调用工具');

    releaseFinal();
    await waitFor(() => h.sent.some((item) => JSON.stringify(item).includes('工具完成后的回答')));
  });

  it('非 Codex card 模式在零首字输出时立即亮卡，无需等待静默报时阈值', async () => {
    for (const agentKind of ['antigravity', 'claude'] as const) {
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const initialCards: unknown[] = [];
      const h = await createCardHarness({
        agentKind,
        silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
        onStreamInitial: (card) => initialCards.push(card),
        runEvents: async function* () {
          yield { type: 'system', sessionId: `sess-eager-${agentKind}` };
          await turnGate;
          yield { type: 'text', delta: `完成-${agentKind}` };
          yield { type: 'final_text', content: `完成-${agentKind}` };
          yield { type: 'done', terminationReason: 'normal' };
        },
      });

      await h.sendUserMessage(`om_eager_${agentKind}`, '查一下');
      await waitFor(() => h.channel.streamOpened === 1, 1500);
      const initialJson = JSON.stringify(initialCards[0]);
      expect(initialJson).toContain('运行中');
      expect(initialJson).toContain('🧠 正在思考');
      expect(initialJson).toContain('终止');

      releaseTurn();
      await waitFor(() => h.cardUpdates.some((card) => JSON.stringify(card).includes(`完成-${agentKind}`)));
      expect(h.recalled).toHaveLength(0);
    }
  });

  it('antigravity card 模式隐藏工具且仅工具无正文收尾时原地显示未返回内容且不撤回', async () => {
    const h = await createCardHarness({
      agentKind: 'antigravity',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-empty-tool' };
        yield { type: 'tool_use', id: 't1', name: 'run_command', input: { command: 'ls' } };
        yield { type: 'tool_result', id: 't1', output: 'ok', isError: false };
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await h.sendUserMessage('om_empty_tool', '只跑工具');
    await waitFor(
      () => h.channel.streamOpened === 1 && h.cardUpdates.some((card) => JSON.stringify(card).includes('已完成')),
      1500,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    const finalJson = JSON.stringify(h.cardUpdates[h.cardUpdates.length - 1]);
    expect(finalJson).toContain('已完成');
    expect(finalJson).toContain('未返回内容');
    expect(h.recalled).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it('claude card 模式尽早亮卡遇到空 resume 结果时撤回空卡并重试', async () => {
    let runCount = 0;
    const h = await createCardHarness({
      agentKind: 'claude',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      hasSession: async () => true,
      seedLegacySessionId: 'sess-stale-resume',
      runEvents: async function* () {
        runCount += 1;
        if (runCount === 1) {
          yield { type: 'done', terminationReason: 'normal' };
          return;
        }
        yield { type: 'system', sessionId: 'sess-stale-resume' };
        yield { type: 'text', delta: '重试后的正式回复' };
        yield { type: 'final_text', content: '重试后的正式回复' };
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await h.sendUserMessage('om_empty_resume', '继续');
    await waitFor(() => runCount === 2, 4000);
    await waitFor(() => h.cardUpdates.some((card) => JSON.stringify(card).includes('重试后的正式回复')), 4000);

    expect(h.recalled).toEqual(['om_stream_1']);
    expect(h.channel.streamOpened).toBe(2);
    expect(h.sent).toHaveLength(0);
  });

  it('非 Codex card 快路径在 500ms 内亮卡时不挂也不撤 Typing 表情', async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const h = await createCardHarness({
      agentKind: 'antigravity',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      workingReactionDeferMs: 500,
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-fast-card' };
        await turnGate;
        yield { type: 'text', delta: '快路径回复' };
        yield { type: 'final_text', content: '快路径回复' };
        yield { type: 'done', terminationReason: 'normal' };
      },
      onCleanup: () => releaseTurn(),
    });

    await h.sendUserMessage('om_fast_no_typing', '简单问下');
    await waitFor(() => h.channel.streamOpened === 1, 1500);
    releaseTurn();
    await waitFor(() => h.cardUpdates.some((card) => JSON.stringify(card).includes('快路径回复')), 1500);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.addedReactions).toHaveLength(0);
    expect(h.removedReactions).toHaveLength(0);
  });

  it('非 Codex card 超过延迟阈值仍未亮卡时补挂 Typing，亮卡后立即撤除且不重复清理', async () => {
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
    let prepareEntered!: () => void;
    const prepareStarted = new Promise<void>((resolve) => { prepareEntered = resolve; });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });

    const h = await createCardHarness({
      agentKind: 'antigravity',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      workingReactionDeferMs: 40,
      prepareRun: async () => {
        prepareEntered();
        await prepareGate;
      },
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-typing-card' };
        await turnGate;
        yield { type: 'text', delta: '完成' };
        yield { type: 'final_text', content: '完成' };
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await h.sendUserMessage('om_typing_early', '帮我看看');
    await prepareStarted;
    expect(h.addedReactions).toHaveLength(0);
    await waitFor(() => h.addedReactions.length === 1, 1000);
    expect(h.addedReactions).toEqual([{ messageId: 'om_typing_early', emojiType: 'Typing' }]);
    expect(h.removedReactions).toHaveLength(0);

    releasePrepare();
    await waitFor(() => h.channel.streamOpened === 1 && h.removedReactions.length === 1, 1500);
    expect(h.removedReactions).toEqual([{ messageId: 'om_typing_early', reactionId: 'r_1' }]);

    releaseTurn();
    await waitFor(() => h.cardUpdates.some((card) => JSON.stringify(card).includes('完成')), 1500);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.removedReactions).toHaveLength(1);
  });

  it('超过阈值补挂后 prepareRun 抛错仍清理 Typing；阈值内立即抛错不挂也不删', async () => {
    const slowFail = await createCardHarness({
      agentKind: 'antigravity',
      workingReactionDeferMs: 40,
      prepareRun: async () => {
        await new Promise((resolve) => setTimeout(resolve, 90));
        throw new Error('preflight boom slow');
      },
      runEvents: async function* () {
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await slowFail.sendUserMessage('om_typing_fail_slow', '会慢失败');
    await waitFor(() => slowFail.removedReactions.length === 1, 1500);
    expect(slowFail.addedReactions).toEqual([{ messageId: 'om_typing_fail_slow', emojiType: 'Typing' }]);
    expect(slowFail.removedReactions).toEqual([{ messageId: 'om_typing_fail_slow', reactionId: 'r_1' }]);

    const fastFail = await createCardHarness({
      agentKind: 'antigravity',
      workingReactionDeferMs: 60_000,
      prepareRun: async () => {
        throw new Error('preflight boom fast');
      },
      runEvents: async function* () {
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await fastFail.sendUserMessage('om_typing_fail_fast', '会快失败');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(fastFail.addedReactions).toHaveLength(0);
    expect(fastFail.removedReactions).toHaveLength(0);
  });

  it('非 Codex card 携带引用或附件时立即挂 Typing，亮卡后撤除', async () => {
    let releaseQuote!: () => void;
    const quoteGate = new Promise<void>((resolve) => { releaseQuote = resolve; });
    let quoteEntered!: () => void;
    const quoteStarted = new Promise<void>((resolve) => { quoteEntered = resolve; });
    const h = await createCardHarness({
      agentKind: 'antigravity',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      workingReactionDeferMs: 60_000,
      onFetchRawMessage: async (messageId) => {
        quoteEntered();
        await quoteGate;
        return [{ message_id: messageId }];
      },
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-quote-typing' };
        yield { type: 'text', delta: '引用已处理' };
        yield { type: 'final_text', content: '引用已处理' };
        yield { type: 'done', terminationReason: 'normal' };
      },
      onCleanup: () => releaseQuote(),
    });

    await h.sendUserMessage('om_quote_typing', '看这条', { replyToMessageId: 'om_quoted_target' });
    await quoteStarted;
    await waitFor(() => h.addedReactions.length === 1, 1000);
    expect(h.addedReactions).toEqual([{ messageId: 'om_quote_typing', emojiType: 'Typing' }]);
    releaseQuote();
    await waitFor(() => h.channel.streamOpened === 1 && h.removedReactions.length === 1, 1500);
  });

  it('Codex card 懒开卡即使无附件引用仍立即挂 Typing', async () => {
    let releasePrepare!: () => void;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
    let prepareEntered!: () => void;
    const prepareStarted = new Promise<void>((resolve) => { prepareEntered = resolve; });
    const h = await createCardHarness({
      agentKind: 'codex',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      workingReactionDeferMs: 60_000,
      prepareRun: async () => {
        prepareEntered();
        await prepareGate;
      },
      runEvents: async function* () {
        yield { type: 'system', threadId: 'thread-codex-typing' };
        yield { type: 'final_text', content: 'codex 回复' };
        yield { type: 'done', threadId: 'thread-codex-typing', terminationReason: 'normal' };
      },
      onCleanup: () => releasePrepare(),
    });

    await h.sendUserMessage('om_codex_typing', '帮我查');
    await prepareStarted;
    await waitFor(() => h.addedReactions.length === 1, 1000);
    expect(h.addedReactions).toEqual([{ messageId: 'om_codex_typing', emojiType: 'Typing' }]);
    releasePrepare();
    await waitFor(() => h.sent.some((item) => JSON.stringify(item).includes('codex 回复')), 1500);
    await waitFor(() => h.removedReactions.length === 1, 1500);
  });

  it('启用 CoT 时不额外挂载 Typing 表情', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't', expire: 7200 }));
      }
      if (url.includes('/complete/')) {
        return new Response(JSON.stringify({ code: 0 }));
      }
      if (url.includes('/message_cot')) {
        return new Response(JSON.stringify({ code: 0, data: { cot_id: 'cot_1', message_id: 'om_cot_1' } }));
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    try {
      const h = await createCardHarness({
        agentKind: 'antigravity',
        cotMessages: 'brief',
        runEvents: async function* () {
          yield { type: 'system', sessionId: 'sess-cot' };
          yield { type: 'text', delta: 'CoT 回复' };
          yield { type: 'final_text', content: 'CoT 回复' };
          yield { type: 'done', terminationReason: 'normal' };
        },
      });
      await h.sendUserMessage('om_cot_no_typing', '开 CoT');
      await waitFor(() => h.sent.some((item) => JSON.stringify(item).includes('CoT 回复')), 2000);
      expect(h.addedReactions).toHaveLength(0);
      expect(h.channel.streamOpened).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('antigravity card 开启工具显示时尽早亮卡、快路径不闪 Typing、终态折叠工具并保留正文', async () => {
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const h = await createCardHarness({
      agentKind: 'antigravity',
      showToolCalls: true,
      cotMessages: 'off',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-show-tools' };
        yield { type: 'tool_use', id: 'tool-vis-1', name: 'run_command', input: { command: 'echo ok' } };
        yield { type: 'tool_result', id: 'tool-vis-1', output: 'ok', isError: false };
        await turnGate;
        yield { type: 'final_text', content: '仅 final_text 也能展示' };
        yield { type: 'done', terminationReason: 'normal' };
      },
      onCleanup: () => releaseTurn(),
    });

    await h.sendUserMessage('om_tools_visible', '显示工具并回复');
    await waitFor(
      () =>
        h.channel.streamOpened === 1 &&
        h.cardUpdates.some((card) => JSON.stringify(card).includes('run_command')),
      2000,
    );

    releaseTurn();
    await waitFor(
      () => h.cardUpdates.some((card) => JSON.stringify(card).includes('仅 final_text 也能展示')),
      2000,
    );
    const finalJson = JSON.stringify(h.cardUpdates.at(-1));
    expect(finalJson).toContain('过程详情');
    expect(finalJson).toContain('仅 final_text 也能展示');
    expect(h.addedReactions).toHaveLength(0);
    expect(h.removedReactions).toHaveLength(0);
    expect(h.recalled).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it('非 Codex card 流式开卡超时被 abandon 后走兜底回复，并在流结束后后台撤回迟到卡片', async () => {
    const prevGrace = process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS;
    process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS = '30';
    let resolveDelayedStream!: (value: { messageId: string }) => void;
    const delayedStream = new Promise<{ messageId: string }>((resolve) => {
      resolveDelayedStream = resolve;
    });
    try {
      const h = await createCardHarness({
        agentKind: 'antigravity',
        silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
        onStream: () => delayedStream,
        runEvents: async function* () {
          yield { type: 'system', sessionId: 'sess-abandon-card' };
          yield { type: 'text', delta: '兜底正式答案' };
          yield { type: 'final_text', content: '兜底正式答案' };
          yield { type: 'done', terminationReason: 'normal' };
        },
      });

      await h.sendUserMessage('om_abandon_eager', '流卡超时');
      await waitFor(() => h.sent.some((item) => JSON.stringify(item).includes('兜底正式答案')), 2000);
      expect(h.channel.streamOpened).toBe(1);
      expect(h.recalled).toHaveLength(0);

      resolveDelayedStream({ messageId: 'om_late_stream_1' });
      await waitFor(() => h.recalled.includes('om_late_stream_1'), 1500);
    } finally {
      resolveDelayedStream({ messageId: 'om_late_stream_1' });
      if (prevGrace === undefined) delete process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS;
      else process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS = prevGrace;
    }
  });

  it('debounceMs 可按测试注入生效，无需等待默认 600ms 防抖窗口', async () => {
    const startedAt = Date.now();
    const h = await createCardHarness({
      agentKind: 'antigravity',
      silentWaitTimings: { initialMs: 60_000, intervalMs: 60_000 },
      runEvents: async function* () {
        yield { type: 'system', sessionId: 'sess-fast-debounce' };
        yield { type: 'text', delta: '快速合并响应' };
        yield { type: 'final_text', content: '快速合并响应' };
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await h.sendUserMessage('om_fast_debounce', '立即响应');
    await waitFor(() => h.cardUpdates.some((card) => JSON.stringify(card).includes('快速合并响应')), 400);
    expect(Date.now() - startedAt).toBeLessThan(400);
  });
});

interface CardHarnessOptions {
  agentKind: 'claude' | 'codex' | 'antigravity';
  silentWaitTimings?: { initialMs: number; intervalMs: number };
  workingReactionDeferMs?: number;
  cotMessages?: 'off' | 'brief';
  showToolCalls?: boolean;
  onStreamInitial?: (card: object) => void;
  onStream?: () => Promise<{ messageId: string }>;
  onFetchRawMessage?: (messageId: string) => Promise<Array<{ message_id?: unknown }>>;
  hasSession?: () => Promise<boolean>;
  seedLegacySessionId?: string;
  prepareRun?: () => Promise<void>;
  onCleanup?: () => void;
  runEvents: () => AsyncIterable<AgentEvent>;
}

async function createCardHarness(options: CardHarnessOptions) {
  const tmp = await createTmpProfile(`card-harness-${options.agentKind}-`);
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'] },
    ...(options.agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    ...(options.agentKind === 'antigravity' ? { antigravity: { binaryPath: '/usr/local/bin/agy' } } : {}),
    preferences: {
      messageReply: 'card',
      showToolCalls: options.showToolCalls ?? false,
      cotMessages: options.cotMessages ?? 'off',
    },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: { ...baseProfileConfig.workspaces, default: workspace },
  };
  const handlers: MessageHandlerMap = {};
  const cardUpdates: unknown[] = [];
  const sent: unknown[] = [];
  const recalled: string[] = [];
  const addedReactions: Array<{ messageId: string; emojiType: string }> = [];
  const removedReactions: Array<{ messageId: string; reactionId: string }> = [];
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
    async fetchRawMessage(messageId) {
      if (options.onFetchRawMessage) return options.onFetchRawMessage(messageId);
      return [{ message_id: messageId }];
    },
    async send(_chatId, content) {
      sent.push(content);
      return { messageId: `om_sent_${sent.length}` };
    },
    async updateCard() {},
    async stream(_chatId, input) {
      channel.streamOpened += 1;
      if (options.onStream) return options.onStream();
      const messageId = `om_stream_${channel.streamOpened}`;
      if (input.card) {
        options.onStreamInitial?.(input.card.initial);
        await input.card.producer({
          messageId,
          current: input.card.initial,
          async update(next) { cardUpdates.push(next); },
        });
      }
      return { messageId };
    },
    async recallMessage(messageId) { recalled.push(messageId); },
    async addReaction(messageId, emojiType) {
      addedReactions.push({ messageId, emojiType });
      return `r_${addedReactions.length}`;
    },
    async removeReaction(messageId, reactionId) {
      removedReactions.push({ messageId, reactionId });
    },
  };
  sdkMock.channel = channel;

  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
  if (options.seedLegacySessionId) {
    sessions.set('oc_dm', options.seedLegacySessionId, workspace);
  }

  const agent: AgentAdapter = {
    id: options.agentKind,
    displayName: options.agentKind,
    isAvailable: async () => true,
    ...(options.hasSession ? { hasSession: options.hasSession } : {}),
    ...(options.prepareRun ? { prepareRun: options.prepareRun } : {}),
    run(opts) {
      return {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: options.runEvents(),
      };
    },
  };

  const bridge = await startChannel({
    cfg: profileConfig,
    agent,
    sessions,
    sessionCatalog,
    workspaces: new WorkspaceStore(join(tmp.profile, 'workspaces.json')),
    deferInterruptedRunRecovery: true,
    debounceMs: 20,
    silentWaitTimings: options.silentWaitTimings,
    workingReactionDeferMs: options.workingReactionDeferMs,
    controls: {
      profile: options.agentKind,
      profileConfig,
      ownerRefreshState: 'unknown',
      async refreshOwner() {},
      async restart() {},
      async exit() {},
      configPath: join(tmp.profile, 'config.json'),
      cfg: profileConfig,
      processId: `proc_${options.agentKind}`,
    },
    appPaths: {
      profileDir: tmp.profile,
      mediaDir: join(tmp.profile, 'media'),
      secretsFile: join(tmp.profile, 'secrets.enc'),
      keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
    },
  });
  cleanups.push(async () => {
    options.onCleanup?.();
    await bridge.disconnect();
    await tmp.cleanup();
  });

  return {
    channel,
    cardUpdates,
    sent,
    recalled,
    addedReactions,
    removedReactions,
    async sendUserMessage(
      messageId: string,
      content: string,
      overrides: Partial<NormalizedMessage> = {},
    ) {
      await channel.handlers.message?.({
        messageId,
        chatId: 'oc_dm',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        content,
        rawContentType: 'text',
        resources: [],
        mentions: [],
        mentionAll: false,
        mentionedBot: false,
        createTime: Date.now(),
        ...overrides,
      });
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
