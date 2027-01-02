import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import type { AgentEvent } from '../../../src/agent/types';
import { initialState, type RunState } from '../../../src/card/run-state';
import type { RunCardRenderOptions } from '../../../src/card/run-renderer';
import type { RunHandle } from '../../../src/bot/active-runs';
import type { InterruptedRunStore } from '../../../src/bot/interrupted-runs';
import { createWorkingReactionTracker } from '../../../src/bot/stream-lifecycle';
import {
  cotResultState,
  finalPlainReplyState,
  resultCardAgentName,
  sendFinalReply,
  withMissingFinalTextBlock,
  type OutboundDeliveryContext,
} from '../../../src/bot/outbound-delivery';
import { deliverCardStream } from '../../../src/bot/card-delivery';

afterEach(() => {
  vi.useRealTimers();
});

function makeCardRenderOptions(): RunCardRenderOptions {
  return {
    cwd: '/tmp/ws',
    agentName: '🤖 Claude Code',
    workspaceName: 'ws',
    writtenFiles: [],
    showToolDetails: true,
    signTerminalAction: (prompt) => `sig:${prompt}`,
  };
}

function makeHandle(): RunHandle {
  return {
    run: {
      runId: 'run_1',
      stop: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(true),
      events: (async function* () {})(),
    },
    interrupted: false,
  } as RunHandle;
}

describe('outbound-delivery helpers', () => {
  it('maps each AgentKind to its result card display name', () => {
    expect(resultCardAgentName('claude')).toBe('🤖 Claude Code');
    expect(resultCardAgentName('codex')).toBe('🤖 Codex');
    expect(resultCardAgentName('antigravity')).toBe('🤖 Antigravity');
  });

  it('appends missing finalText block only on terminal states when absent from streamed text', () => {
    const running: RunState = { ...initialState, finalText: '最终答复' };
    expect(withMissingFinalTextBlock(running)).toBe(running);

    const alreadyIncluded: RunState = {
      ...initialState,
      terminal: 'done',
      finalText: '答案',
      blocks: [{ kind: 'text', content: '完整答案', streaming: false }],
    };
    expect(withMissingFinalTextBlock(alreadyIncluded)).toBe(alreadyIncluded);

    const missing: RunState = {
      ...initialState,
      terminal: 'done',
      finalText: '补充答案',
      blocks: [{ kind: 'text', content: '前文', streaming: false }],
    };
    expect(withMissingFinalTextBlock(missing).blocks).toEqual([
      { kind: 'text', content: '前文', streaming: false },
      { kind: 'text', content: '补充答案', streaming: false },
    ]);
  });

  it('keeps final-answer-only projection for cot and plain reply states', () => {
    const state: RunState = {
      ...initialState,
      terminal: 'done',
      finalText: '最终',
      blocks: [
        { kind: 'tool', tool: { id: 't1', name: 'Bash', input: {}, status: 'done' } },
        { kind: 'text', content: '过程', streaming: false },
      ],
    };
    expect(cotResultState(state).blocks.every((b) => b.kind !== 'tool')).toBe(true);
    expect(cotResultState({ ...state, finalText: '   ' }).blocks).toEqual([]);
    expect(finalPlainReplyState(state, 'codex').blocks.every((b) => b.kind !== 'tool')).toBe(true);
  });

  it('skips empty plain replies, still sends empty cards, and rejects missing receipts', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'om_ok' });
    const channel = { send } as unknown as Pick<LarkChannel, 'send'>;
    const base = {
      channel,
      chatId: 'oc_chat',
      scope: 'oc_chat',
      sendOpts: { replyTo: 'om_1' },
      cardRenderOptions: makeCardRenderOptions(),
    };

    const skipped = await sendFinalReply({
      ...base,
      state: { ...initialState, terminal: 'done' },
      replyMode: 'text',
    });
    expect(skipped).toBeUndefined();
    expect(send).not.toHaveBeenCalled();

    const cardMsgId = await sendFinalReply({
      ...base,
      state: { ...initialState, terminal: 'done' },
      replyMode: 'card',
    });
    expect(cardMsgId).toBe('om_ok');
    expect(send).toHaveBeenCalledTimes(1);

    send.mockResolvedValueOnce({ messageId: '' });
    await expect(
      sendFinalReply({
        ...base,
        state: {
          ...initialState,
          terminal: 'done',
          blocks: [{ kind: 'text', content: '正文', streaming: false }],
        },
        replyMode: 'markdown',
      }),
    ).rejects.toThrow('missing message receipt');
  });

  it('defers working reaction on fast paths and clears timer without adding or removing', async () => {
    vi.useFakeTimers();
    const addReaction = vi.fn().mockResolvedValue('r_1');
    const removeReaction = vi.fn().mockResolvedValue(undefined);
    const updateRun = vi.fn();
    const channel = { addReaction, removeReaction } as unknown as Pick<
      LarkChannel,
      'addReaction' | 'removeReaction'
    >;
    const interruptedRuns = { updateRun } as unknown as InterruptedRunStore;

    const fast = createWorkingReactionTracker({
      channel,
      messageId: 'om_fast',
      enabled: true,
      deferMs: 500,
      interruptedRuns,
    });
    fast.attachRun('run_fast');
    await vi.advanceTimersByTimeAsync(200);
    fast.clear();
    await vi.advanceTimersByTimeAsync(500);
    expect(addReaction).not.toHaveBeenCalled();
    expect(removeReaction).not.toHaveBeenCalled();

    const slow = createWorkingReactionTracker({
      channel,
      messageId: 'om_slow',
      enabled: true,
      deferMs: 50,
      interruptedRuns,
    });
    slow.attachRun('run_slow');
    await vi.advanceTimersByTimeAsync(60);
    expect(addReaction).toHaveBeenCalledTimes(1);
    expect(updateRun).toHaveBeenCalledWith('run_slow', { typingReactionId: 'r_1' });
    slow.clear();
    await vi.advanceTimersByTimeAsync(10);
    expect(updateRun).toHaveBeenCalledWith('run_slow', { typingReactionId: undefined });
    expect(removeReaction).toHaveBeenCalledWith('om_slow', 'r_1');
  });
});

describe('deliverCardStream', () => {
  it('opens eager CardKit stream immediately for non-Codex and skips duplicate card JSON updates', async () => {
    const updates: object[] = [];
    let streamOpenedResolve!: () => void;
    const streamOpened = new Promise<void>((resolve) => {
      streamOpenedResolve = resolve;
    });
    let releaseFirstEvent!: () => void;
    const firstEventGate = new Promise<void>((resolve) => {
      releaseFirstEvent = resolve;
    });
    const stream = vi.fn().mockImplementation(async (_chatId, payload) => {
      streamOpenedResolve();
      await payload.card.producer({
        messageId: 'om_card',
        update: async (next: object) => {
          updates.push(next);
        },
      });
      return { messageId: 'om_card' };
    });
    const send = vi.fn().mockResolvedValue({ messageId: 'om_sent' });
    const recallMessage = vi.fn().mockResolvedValue(undefined);
    const workingClear = vi.fn();
    const updateRun = vi.fn();

    const ctx: OutboundDeliveryContext = {
      channel: { stream, send, recallMessage } as unknown as LarkChannel,
      chatId: 'oc_chat',
      scope: 'oc_chat',
      runId: 'run_1',
      agentKind: 'antigravity',
      replyMode: 'card',
      cotMessages: 'off',
      cotClient: {} as OutboundDeliveryContext['cotClient'],
      originMessageId: 'om_1',
      originContent: '你好',
      sendOpts: { replyTo: 'om_1' },
      handle: makeHandle(),
      eventStream: (async function* (): AsyncIterable<AgentEvent> {
        await firstEventGate;
        yield { type: 'text', delta: '完成' };
        yield { type: 'text', delta: '' };
        yield { type: 'final_text', content: '完成' };
        yield { type: 'done', terminationReason: 'normal' };
      })(),
      subscribeEvents: () => (async function* () {})(),
      idleTimeoutMs: undefined,
      recordSession: vi.fn(),
      runTiming: {},
      runUsage: {},
      filterForPrefs: (state) => state,
      loadTerminalMetadata: vi.fn().mockResolvedValue(undefined),
      renderOptionsForState: () => makeCardRenderOptions(),
      workingReaction: { attachRun: vi.fn(), clear: workingClear },
      interruptedRuns: { updateRun } as unknown as InterruptedRunStore,
      openingNewGroupTopic: false,
      tryBindOpenedTopic: vi.fn().mockResolvedValue(undefined),
      canRetryEmptyResumedRun: () => false,
      retryEmptyResumedRun: vi.fn().mockResolvedValue(false),
    };

    const runPromise = deliverCardStream(ctx);
    await streamOpened;
    // 首事件尚未发出即已亮卡，证明非 Codex 为立即亮卡。
    expect(stream).toHaveBeenCalledTimes(1);

    releaseFirstEvent();
    await runPromise;

    expect(workingClear).toHaveBeenCalledTimes(1);
    expect(updateRun).toHaveBeenCalledWith('run_1', { cardMessageId: 'om_card' });
    const serialized = updates.map((card) => JSON.stringify(card));
    expect(new Set(serialized).size).toBe(serialized.length);
    expect(serialized[serialized.length - 1]).toContain('完成');
    expect(send).not.toHaveBeenCalled();
  });
});
