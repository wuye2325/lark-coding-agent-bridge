import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import { log } from '../../../src/core/logger.js';
import type {
  AgentRunHandle,
  AgentRunOptions,
  BotCleanupFn,
  BotFakeChannel,
} from '../../helpers/bot-channel-harness.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as BotFakeChannel | undefined,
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

import {
  runCleanups,
  startBotBridgeHarness,
  waitFor,
} from '../../helpers/bot-channel-harness.js';

const cleanups: BotCleanupFn[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await runCleanups(cleanups);
});

describe('流式卡片长静默报时与终态上下文占比端到端验证', () => {
  it('首字静默触发自动亮卡报时，输出后撤掉计时，终态卡片底部展示上下文占比', async () => {
    let releaseFirstOutput!: () => void;
    const firstOutputGate = new Promise<void>((resolve) => {
      releaseFirstOutput = resolve;
    });
    const h = await createCardHarness({
      tmpPrefix: 'silent-wait-context-',
      processId: 'proc_silent_wait',
      agentKind: 'claude',
      silentWaitTimings: { initialMs: 30, intervalMs: 30 },
      customRun: (_opts, _runIdx, base) => ({
        ...base,
        stop: async () => {
          releaseFirstOutput();
        },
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
      }),
      onCleanup: () => releaseFirstOutput(),
    });

    await h.sendUserMessage('om_wait_user_1', '帮我想一个方案');

    // 等静默计时器自动打开卡片并刷新计时文案
    await waitFor(
      () =>
        h.channel.streamOpened === 1 &&
        h.streamCardUpdates.some((card) => JSON.stringify(card).includes('🧠 正在思考 · ')),
      4000,
    );

    // 放行模型输出
    releaseFirstOutput();
    await waitFor(
      () => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('上下文 16% (32K/200K)')),
      4000,
    );

    const finalCardJson = JSON.stringify(h.streamCardUpdates[h.streamCardUpdates.length - 1]);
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
      () => h.channel.streamOpened === 1 && h.streamCardUpdates.length > 0,
      600,
    );
    expect(JSON.stringify(h.streamCardUpdates[h.streamCardUpdates.length - 1])).toContain('🧰 正在调用工具');

    releaseFinal();
    await waitFor(() => h.sent.some((item) => JSON.stringify(item.content).includes('工具完成后的回答')), 4000);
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
      await waitFor(() => h.streamCardUpdates.some((card) => JSON.stringify(card).includes(`完成-${agentKind}`)), 4000);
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
      () => h.channel.streamOpened === 1 && h.streamCardUpdates.some((card) => JSON.stringify(card).includes('已完成')),
      1500,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    const finalJson = JSON.stringify(h.streamCardUpdates[h.streamCardUpdates.length - 1]);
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
    await waitFor(() => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('重试后的正式回复')), 4000);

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
    await waitFor(() => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('快路径回复')), 1500);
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
    await waitFor(() => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('完成')), 1500);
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
    await waitFor(() => h.sent.some((item) => JSON.stringify(item.content).includes('codex 回复')), 1500);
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
      await waitFor(() => h.sent.some((item) => JSON.stringify(item.content).includes('CoT 回复')), 2000);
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
        h.streamCardUpdates.some((card) => JSON.stringify(card).includes('run_command')),
      2000,
    );

    releaseTurn();
    await waitFor(
      () => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('仅 final_text 也能展示')),
      2000,
    );
    const finalJson = JSON.stringify(h.streamCardUpdates.at(-1));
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
      await waitFor(() => h.sent.some((item) => JSON.stringify(item.content).includes('兜底正式答案')), 2000);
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
    await waitFor(() => h.streamCardUpdates.some((card) => JSON.stringify(card).includes('快速合并响应')), 400);
    expect(Date.now() - startedAt).toBeLessThan(400);
  });
});

interface CardHarnessOptions {
  tmpPrefix?: string;
  processId?: string;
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
  runEvents?: () => AsyncIterable<AgentEvent>;
  customRun?: (
    opts: AgentRunOptions,
    runIdx: number,
    base: AgentRunHandle,
  ) => AgentRunHandle;
}

async function createCardHarness(options: CardHarnessOptions) {
  return startBotBridgeHarness({
    tmpPrefix: options.tmpPrefix ?? `card-harness-${options.agentKind}-`,
    processId: options.processId ?? `proc_${options.agentKind}`,
    agentKind: options.agentKind,
    deferInterruptedRunRecovery: true,
    debounceMs: 20,
    silentWaitTimings: options.silentWaitTimings,
    workingReactionDeferMs: options.workingReactionDeferMs,
    preferences: {
      messageReply: 'card',
      showToolCalls: options.showToolCalls ?? false,
      cotMessages: options.cotMessages ?? 'off',
    },
    seedLegacySession: options.seedLegacySessionId
      ? { scopeId: 'oc_dm', sessionId: options.seedLegacySessionId }
      : undefined,
    cleanups,
    attachChannel: (channel) => {
      sdkMock.channel = channel;
    },
    onStreamInitial: options.onStreamInitial,
    onStream: options.onStream,
    onFetchRawMessage: options.onFetchRawMessage,
    hasSession: options.hasSession,
    prepareRun: options.prepareRun,
    onCleanup: options.onCleanup,
    runEvents: options.runEvents,
    customRun: options.customRun,
  });
}
