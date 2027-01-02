import { describe, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import type { AgentEvent } from '../../../src/agent/types';
import { initialState, type RunState } from '../../../src/card/run-state';
import type { RunHandle } from '../../../src/bot/active-runs';
import {
  awaitRenderAwareStream,
  createLazyProgressStream,
  extractStreamMessageId,
  isStreamResultFailed,
  processAgentStream,
  recallAbandonedProgressStream,
  recallIfEmptyStreamedReply,
  shouldOpenProgressStream,
} from '../../../src/bot/stream-lifecycle';

function makeHandle(overrides: Partial<RunHandle> = {}): RunHandle {
  return {
    run: {
      runId: 'run_1',
      stop: vi.fn().mockResolvedValue(undefined),
      waitForExit: vi.fn().mockResolvedValue(true),
      events: (async function* () {})(),
    },
    interrupted: false,
    ...overrides,
  } as RunHandle;
}

async function* eventsFrom(items: AgentEvent[]): AsyncIterable<AgentEvent> {
  for (const item of items) {
    yield item;
  }
}

describe('stream-lifecycle', () => {
  describe('shouldOpenProgressStream', () => {
    it('does not open for terminal states or footer-only running states', () => {
      const footerOnly: RunState = { ...initialState, footer: 'thinking' };
      const doneState: RunState = {
        ...initialState,
        terminal: 'done',
        blocks: [{ kind: 'text', content: '已完成', streaming: false }],
      };

      expect(shouldOpenProgressStream(footerOnly, 'card')).toBe(false);
      expect(shouldOpenProgressStream(footerOnly, 'markdown')).toBe(false);
      expect(shouldOpenProgressStream(doneState, 'card')).toBe(false);
      expect(shouldOpenProgressStream(doneState, 'markdown')).toBe(false);
    });

    it('opens on running reasoning only in card mode and on visible text in both modes', () => {
      const reasoningOnly: RunState = {
        ...initialState,
        reasoning: { content: '分析问题', active: true },
      };
      const withText: RunState = {
        ...initialState,
        blocks: [{ kind: 'text', content: '正在输出', streaming: true }],
      };

      expect(shouldOpenProgressStream(reasoningOnly, 'card')).toBe(true);
      expect(shouldOpenProgressStream(reasoningOnly, 'markdown')).toBe(false);
      expect(shouldOpenProgressStream(withText, 'card')).toBe(true);
      expect(shouldOpenProgressStream(withText, 'markdown')).toBe(true);
    });
  });

  describe('createLazyProgressStream and recall helpers', () => {
    it('opens at most once and tracks abandoned state and stream receipt helpers', async () => {
      const open = vi.fn().mockResolvedValue({ messageId: 'om_stream', chunkIds: ['c1', 'om_stream'] });
      const progress = createLazyProgressStream('oc_chat', 'card', open);

      expect(progress.opened()).toBe(false);
      expect(progress.abandoned()).toBe(false);

      progress.ensureOpen();
      progress.ensureOpen();
      expect(progress.opened()).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);

      const settled = await progress.settled;
      expect(extractStreamMessageId(settled)).toBe('om_stream');
      expect(extractStreamMessageId({ messageId: '   ' })).toBeUndefined();
      expect(isStreamResultFailed({ failed: true })).toBe(true);
      expect(isStreamResultFailed({ failed: false })).toBe(false);

      const recallMessage = vi.fn().mockResolvedValue(undefined);
      const channel = { recallMessage } as unknown as Pick<LarkChannel, 'recallMessage'>;

      expect(recallAbandonedProgressStream(channel, progress, 'oc_chat')).toBe(false);
      progress.abandon();
      expect(progress.abandoned()).toBe(true);
      expect(recallAbandonedProgressStream(channel, progress, 'oc_chat')).toBe(true);

      await vi.waitFor(() => {
        expect(recallMessage).toHaveBeenCalledTimes(2);
      });
      expect(recallMessage).toHaveBeenCalledWith('c1');
      expect(recallMessage).toHaveBeenCalledWith('om_stream');
    });

    it('recalls opened streamed replies only when final rendered text is empty', async () => {
      const recallMessage = vi.fn().mockResolvedValue(undefined);
      const channel = { recallMessage } as unknown as Pick<LarkChannel, 'recallMessage'>;

      const nonEmpty = createLazyProgressStream('oc_chat', 'markdown', async () => ({ messageId: 'om_keep' }));
      nonEmpty.ensureOpen();
      await recallIfEmptyStreamedReply(
        channel,
        nonEmpty,
        {
          ...initialState,
          terminal: 'done',
          blocks: [{ kind: 'text', content: '有效正文', streaming: false }],
        },
        'oc_chat',
      );
      expect(recallMessage).not.toHaveBeenCalled();

      const empty = createLazyProgressStream('oc_chat', 'markdown', async () => ({ messageId: 'om_empty' }));
      empty.ensureOpen();
      await recallIfEmptyStreamedReply(channel, empty, { ...initialState, terminal: 'done' }, 'oc_chat');
      expect(recallMessage).toHaveBeenCalledWith('om_empty');
    });
  });

  describe('processAgentStream', () => {
    it('reduces events, suppresses intermediate text when configured, and records usage and session events', async () => {
      const handle = makeHandle();
      const recordSession = vi.fn();
      const flush = vi.fn().mockResolvedValue(undefined);
      const timing: { durationMs?: number } = {};
      const runUsage: { contextUsed?: number; contextWindow?: number } = {};

      const finalState = await processAgentStream(
        handle,
        eventsFrom([
          { type: 'system', sessionId: 'sess_1' },
          { type: 'text', delta: '中间过程说明' },
          {
            type: 'usage',
            inputTokens: 100,
            outputTokens: 20,
            lastRequestContextTokens: 500,
            contextWindowTokens: 1000,
          },
          { type: 'final_text', content: '最终答复' },
          { type: 'done', terminationReason: 'normal' },
        ]),
        'oc_chat',
        undefined,
        recordSession,
        flush,
        timing,
        { suppressIntermediateText: true, runUsage },
      );

      expect(recordSession).toHaveBeenCalledWith({ type: 'system', sessionId: 'sess_1' });
      expect(finalState.terminal).toBe('done');
      expect(finalState.finalText).toBe('最终答复');
      expect(finalState.blocks).toEqual([]);
      expect(runUsage).toEqual({ contextUsed: 500, contextWindow: 1000 });
      expect(typeof timing.durationMs).toBe('number');
      // system、被抑制的中间 text 与 usage 均不触发 flush；仅 final_text、done 与收尾触发。
      expect(flush).toHaveBeenCalledTimes(3);
    });

    it('pauses idle timeout while a tool is in flight and stops when idle after tool completes', async () => {
      vi.useFakeTimers();
      try {
        const stop = vi.fn().mockResolvedValue(undefined);
        const handle = makeHandle({
          run: {
            runId: 'run_idle',
            stop,
            waitForExit: vi.fn().mockResolvedValue(true),
            events: (async function* () {})(),
          },
        });
        let releaseTool!: () => void;
        let releasePostTool!: () => void;
        const toolGate = new Promise<void>((resolve) => {
          releaseTool = resolve;
        });
        const postToolGate = new Promise<void>((resolve) => {
          releasePostTool = resolve;
        });
        stop.mockImplementation(async () => {
          releasePostTool();
        });

        async function* stalledAfterTool(): AsyncIterable<AgentEvent> {
          yield { type: 'tool_use', id: 't1', name: 'shell', input: { cmd: 'sleep' } };
          await toolGate;
          yield { type: 'tool_result', id: 't1', output: 'ok', isError: false };
          await postToolGate;
        }

        const promise = processAgentStream(
          handle,
          stalledAfterTool(),
          'oc_chat',
          100,
          vi.fn(),
          async () => {},
        );

        await vi.advanceTimersByTimeAsync(500);
        expect(stop).not.toHaveBeenCalled();
        expect(handle.interrupted).toBe(false);

        releaseTool();
        await vi.advanceTimersByTimeAsync(150);
        const state = await promise;
        expect(stop).toHaveBeenCalled();
        expect(handle.interrupted).toBe(true);
        expect(state.terminal).toBe('idle_timeout');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('awaitRenderAwareStream', () => {
    it('falls back immediately when no progress stream was opened', async () => {
      const progress = createLazyProgressStream('oc_chat', 'card', async () => ({ messageId: 'om_never' }));
      const fallback = vi.fn().mockResolvedValue(undefined);
      const doneState: RunState = { ...initialState, terminal: 'done', finalText: '直接答复' };

      await awaitRenderAwareStream({
        mode: 'card',
        progress,
        renderDone: Promise.resolve(doneState),
        producerStarted: () => false,
        fallback,
      });

      expect(fallback).toHaveBeenCalledWith(doneState);
    });

    it('abandons a hung stream after terminal grace expires and runs fallback', async () => {
      const prevGrace = process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS;
      process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS = '20';
      try {
        const progress = createLazyProgressStream('oc_chat', 'card', () => new Promise(() => {}));
        progress.ensureOpen();
        const fallback = vi.fn().mockResolvedValue(undefined);
        const doneState: RunState = { ...initialState, terminal: 'done', finalText: '兜底答复' };

        await awaitRenderAwareStream({
          mode: 'card',
          progress,
          renderDone: Promise.resolve(doneState),
          producerStarted: () => false,
          fallback,
        });

        expect(progress.abandoned()).toBe(true);
        expect(fallback).toHaveBeenCalledWith(doneState);
      } finally {
        if (prevGrace === undefined) delete process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS;
        else process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS = prevGrace;
      }
    });

    it('falls back when stream finishes before the producer starts', async () => {
      const progress = createLazyProgressStream('oc_chat', 'markdown', async () => ({ messageId: 'om_early' }));
      progress.ensureOpen();
      const fallback = vi.fn().mockResolvedValue(undefined);
      const doneState: RunState = { ...initialState, terminal: 'done', finalText: '补发' };

      await awaitRenderAwareStream({
        mode: 'markdown',
        progress,
        renderDone: Promise.resolve(doneState),
        producerStarted: () => false,
        fallback,
      });

      expect(fallback).toHaveBeenCalledWith(doneState);
    });
  });
});
