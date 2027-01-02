import type { LarkChannel } from '@larksuite/channel';
import type { AgentEvent } from '../agent/types';
import {
  finalizeIfRunning,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { log, reportMetric } from '../core/logger';
import type { RunHandle } from './active-runs';
import type { InterruptedRunStore } from './interrupted-runs';
import { addWorkingReaction, removeReaction } from './reaction';

const DEFAULT_STREAM_TERMINAL_GRACE_MS = 3000;
const REACTION_CLEANUP_GRACE_MS = 1000;
export const EAGER_CARD_TYPING_DEFER_MS = 500;

export interface WorkingReactionTracker {
  attachRun(runId: string): void;
  clear(): void;
}

/** 读取终态后等待已开启流式消息收尾的宽限窗口（可通过环境变量调整）。 */
function streamTerminalGraceMs(): number {
  const raw = process.env.LARK_CHANNEL_STREAM_TERMINAL_GRACE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_STREAM_TERMINAL_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    log.warn('stream', 'invalid-terminal-grace', { value: raw });
    return DEFAULT_STREAM_TERMINAL_GRACE_MS;
  }
  return parsed;
}

export interface LazyProgressStream {
  /** 镜像底层 `channel.stream(...)` Promise；未开流时保持 pending，便于与渲染循环竞态。 */
  readonly settled: Promise<unknown>;
  opened(): boolean;
  ensureOpen(): void;
  /** 一旦绕过该流发送了兜底回复即置为 true，避免迟到的 producer 重复渲染。 */
  abandoned(): boolean;
  abandon(): void;
}

/**
 * 延迟创建流式进度消息，仅在单轮运行出现值得展示的内容时开流，
 * 避免仅返回最终答复时产生空白占位卡再撤回的抖动。
 */
export function createLazyProgressStream(
  scope: string,
  mode: 'card' | 'markdown',
  open: () => Promise<unknown>,
): LazyProgressStream {
  let stream: Promise<unknown> | undefined;
  let givenUp = false;
  let settle!: (result: Promise<unknown>) => void;
  const settled = new Promise<unknown>((resolve, reject) => {
    settle = (result) => {
      result.then(resolve, reject);
    };
  });
  return {
    settled,
    opened: () => stream !== undefined,
    ensureOpen: () => {
      if (stream) return;
      log.info('outbound', 'progress-stream-open', { scope, mode });
      stream = open();
      settle(stream);
    },
    abandoned: () => givenUp,
    abandon: () => {
      givenUp = true;
    },
  };
}

/**
 * 判断经 `filterForPrefs` 投影后的状态是否值得开启流式进度消息：
 * 终态与仅含 footer 的运行态不开流；卡片模式允许因思考内容开流。
 */
export function shouldOpenProgressStream(state: RunState, mode: 'card' | 'markdown'): boolean {
  if (state.terminal !== 'running') return false;
  if (mode === 'card' && state.reasoning.content.trim() !== '') return true;
  return renderText({ ...state, footer: null }).trim() !== '';
}

export function recallAbandonedProgressStream(
  channel: Pick<LarkChannel, 'recallMessage'>,
  progress: LazyProgressStream,
  scope: string,
): boolean {
  if (!progress.opened() || !progress.abandoned()) return false;
  // 被弃用的流不会再渲染正文，但底层请求仍在途，改为后台清理以免阻塞主流程。
  void progress.settled.then(
    (result) => recallStreamedMessage(channel, result, scope),
    () => {},
  );
  return true;
}

/** 兜底撤回已开流但终态渲染为空的占位消息（`finalState` 须先经偏好过滤）。 */
export async function recallIfEmptyStreamedReply(
  channel: Pick<LarkChannel, 'recallMessage'>,
  progress: LazyProgressStream,
  finalState: RunState,
  scope: string,
): Promise<void> {
  if (!progress.opened()) return;
  if (recallAbandonedProgressStream(channel, progress, scope)) return;
  if (renderText(finalState).trim() !== '') return;
  const result = await progress.settled.catch(() => undefined);
  await recallStreamedMessage(channel, result, scope);
}

export async function recallStreamedMessage(
  channel: Pick<LarkChannel, 'recallMessage'>,
  streamResult: unknown,
  scope: string,
): Promise<void> {
  const receipt = streamResult as { messageId?: unknown; chunkIds?: unknown } | undefined;
  const chunkIds = Array.isArray(receipt?.chunkIds)
    ? receipt.chunkIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const messageId = typeof receipt?.messageId === 'string' ? receipt.messageId : undefined;
  const messageIds = [...new Set([...chunkIds, ...(messageId ? [messageId] : [])])];
  for (const id of messageIds) {
    try {
      await channel.recallMessage(id);
      log.info('outbound', 'recall-empty', { scope, messageId: id });
    } catch (err) {
      log.warn('outbound', 'recall-empty-failed', {
        scope,
        messageId: id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function extractStreamMessageId(streamResult: unknown): string | undefined {
  const receipt = streamResult as { messageId?: unknown } | undefined;
  return typeof receipt?.messageId === 'string' && receipt.messageId.trim()
    ? receipt.messageId
    : undefined;
}

export function isStreamResultFailed(streamResult: unknown): boolean {
  return (streamResult as { failed?: unknown } | undefined)?.failed === true;
}

/** 统一判断进度流是否仍处于可用状态（已开流、未弃用、未失败）。 */
export function isProgressStreamActive(progress: LazyProgressStream, streamFailed: boolean): boolean {
  return progress.opened() && !progress.abandoned() && !streamFailed;
}

/** 统一收尾进度流：等待活跃流结果、判失败打日志，并在新开群话题时尝试绑定线程。 */
export async function settleProgressStream(input: {
  progress: LazyProgressStream;
  streamFailed: boolean;
  scope: string;
  failLogEvent: 'card-stream-failed' | 'markdown-stream-failed';
  openingNewGroupTopic: boolean;
  tryBindOpenedTopic: (replyMessageId?: string) => Promise<void>;
}): Promise<{ streamResult: unknown; streamFailed: boolean }> {
  let failed = input.streamFailed;
  const streamResult = isProgressStreamActive(input.progress, failed)
    ? await input.progress.settled.catch(() => undefined)
    : undefined;
  if (isStreamResultFailed(streamResult)) {
    failed = true;
    log.warn('stream', input.failLogEvent, { scope: input.scope });
  }
  if (input.openingNewGroupTopic && isProgressStreamActive(input.progress, failed)) {
    await input.tryBindOpenedTopic(extractStreamMessageId(streamResult));
  }
  return { streamResult, streamFailed: failed };
}

/** 消费 Agent 事件流并规约为 `RunState`，每次状态变化回调 `flush`（工具在途期间暂停既有 `idleTimeout`，区别于『无进展超时』）。 */
export async function processAgentStream(
  handle: RunHandle,
  events: AsyncIterable<AgentEvent>,
  scope: string,
  idleTimeoutMs: number | undefined,
  recordSession: (event: AgentEvent) => void,
  flush: (state: RunState) => Promise<void>,
  timing?: { durationMs?: number },
  options: {
    suppressIntermediateText?: boolean;
    runUsage?: { contextUsed?: number; contextWindow?: number };
  } = {},
): Promise<RunState> {
  const runStart = Date.now();
  let state: RunState = initialState;
  const flushWithTiming = async (): Promise<void> => {
    if (timing) timing.durationMs = Date.now() - runStart;
    await flush(state);
  };

  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlightTools = new Set<string>();
  const armOrPauseIdle = (): void => {
    if (!idleTimeoutMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (inFlightTools.size > 0) return;
    timer = setTimeout(() => {
      idleFired = true;
      handle.interrupted = true;
      log.warn('agent', 'idle-timeout', { scope, idleTimeoutMs });
      void handle.run.stop().catch(() => {});
    }, idleTimeoutMs);
  };
  armOrPauseIdle();

  try {
    for await (const evt of events) {
      if (handle.interrupted) break;

      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', { tool: evt.name, inFlight: inFlightTools.size });
      } else if (evt.type === 'tool_result') {
        inFlightTools.delete(evt.id);
        log.info('agent', 'tool-done', { inFlight: inFlightTools.size });
      }
      armOrPauseIdle();

      if (evt.type === 'system' || (evt.type === 'error' && evt.missingSessionId)) {
        recordSession(evt);
        if (evt.type === 'system') continue;
      }
      if (evt.type === 'usage') {
        recordUsageMetrics(evt, options.runUsage);
        continue;
      }
      if (options.suppressIntermediateText && evt.type === 'text') continue;

      const prevTerminal = state.terminal;
      const prevFooter = state.footer;
      state = reduce(state, evt);
      if (state.footer !== prevFooter || state.terminal !== prevTerminal) {
        log.info('card', 'transition', { footer: state.footer, terminal: state.terminal });
      }
      await flushWithTiming();
      if (state.terminal !== 'running') break; // 部分 CLI 在终态后不会立即关闭 stdout，避免 for-await 永久挂起。
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  // 若终态事件先于超时或中断到达，保留真实终态不被覆盖。
  if (state.terminal === 'running') {
    if (idleFired) {
      state = markIdleTimeout(state, Math.round(idleTimeoutMs! / 60_000));
    } else if (handle.interrupted) {
      state = markInterrupted(state);
    } else {
      state = finalizeIfRunning(state);
    }
  }
  log.info('card', 'final', { scope, terminal: state.terminal, interrupted: handle.interrupted });
  reportMetric('run_e2e_ms', Date.now() - runStart, { terminal: state.terminal });
  await flushWithTiming();
  if (handle.interrupted) {
    await handle.run.stop();
  }
  return state;
}

function recordUsageMetrics(
  evt: Extract<AgentEvent, { type: 'usage' }>,
  runUsage?: { contextUsed?: number; contextWindow?: number },
): void {
  const { costUsd, inputTokens, outputTokens, lastRequestContextTokens, contextWindowTokens } = evt;
  if (runUsage) {
    if (lastRequestContextTokens !== undefined && lastRequestContextTokens > 0) {
      runUsage.contextUsed = lastRequestContextTokens;
    }
    if (contextWindowTokens !== undefined && contextWindowTokens > 0) {
      runUsage.contextWindow = contextWindowTokens;
    }
  }
  const contextUsed = runUsage?.contextUsed ?? lastRequestContextTokens;
  const contextWindow = runUsage?.contextWindow ?? contextWindowTokens;
  const contextPct =
    contextUsed && contextWindow && contextWindow > 0
      ? Math.round((contextUsed / contextWindow) * 100)
      : undefined;
  if (
    costUsd !== undefined ||
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    lastRequestContextTokens !== undefined ||
    contextWindowTokens !== undefined
  ) {
    log.info('agent', 'usage', {
      ...(costUsd !== undefined ? { costUsd: Number(costUsd.toFixed(4)) } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(contextPct !== undefined ? { contextPct } : {}),
    });
    if (costUsd !== undefined) reportMetric('cost_usd', costUsd);
    if (inputTokens !== undefined) reportMetric('tokens_in', inputTokens);
    if (outputTokens !== undefined) reportMetric('tokens_out', outputTokens);
  }
}

export async function awaitRenderAwareStream(input: {
  mode: 'card' | 'markdown';
  progress: LazyProgressStream;
  renderDone: Promise<RunState>;
  producerStarted: () => boolean;
  fallback: (state: RunState) => Promise<void>;
}): Promise<void> {
  const streamResult = input.progress.settled.then(
    (value) => ({ kind: 'stream' as const, ok: true as const, value }),
    (err) => ({ kind: 'stream' as const, ok: false as const, err }),
  );
  const renderResult = input.renderDone.then(
    (state) => ({ kind: 'render' as const, ok: true as const, state }),
    (err) => ({ kind: 'render' as const, ok: false as const, err }),
  );
  const first = await Promise.race([streamResult, renderResult]);
  if (!first.ok) {
    if (first.kind === 'stream') {
      log.fail('stream', first.err, { mode: input.mode, step: 'stream' });
      const rendered = await renderResult;
      if (!rendered.ok) throw rendered.err;
      await runFallbackReply(input.mode, rendered.state, input.fallback);
      return;
    }
    throw first.err;
  }

  if (first.kind === 'stream') {
    const rendered = await renderResult;
    if (!rendered.ok) throw rendered.err;
    if (!input.producerStarted() && !isStreamResultFailed(first.value)) {
      await runFallbackReply(input.mode, rendered.state, input.fallback);
    }
    return;
  }

  if (!input.progress.opened()) {
    log.info('outbound', 'progress-stream-skipped', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  const graceMs = streamTerminalGraceMs(); // 开卡涉及多次 API 往返，终态后给流留出收尾宽限以避免重复回复。
  const terminal = await Promise.race([
    streamResult,
    delay(graceMs).then(() => undefined),
  ]);

  if (!terminal) {
    log.warn('stream', 'terminal-grace-expired', {
      mode: input.mode,
      graceMs,
      producerStarted: input.producerStarted(),
    });
    input.progress.abandon();
    void streamResult.then((result) => {
      if (!result.ok) {
        log.fail('stream', result.err, { mode: input.mode, step: 'stream-terminal-late' });
      }
    });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  if (!terminal.ok) {
    log.fail('stream', terminal.err, { mode: input.mode, step: 'stream' });
    input.progress.abandon();
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  if (!input.producerStarted() && !isStreamResultFailed(terminal.value)) {
    await runFallbackReply(input.mode, first.state, input.fallback);
  }
}

async function runFallbackReply(
  mode: 'card' | 'markdown',
  state: RunState,
  fallback: (state: RunState) => Promise<void>,
): Promise<void> {
  try {
    await fallback(state);
  } catch (err) {
    log.fail('stream', err, { mode, step: 'fallback' });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 管理运行中「敲键盘」消息表情回复的延迟挂载、持久化关联与优雅清理。 */
export function createWorkingReactionTracker(input: {
  channel: Pick<LarkChannel, 'addReaction' | 'removeReaction'>;
  messageId: string;
  enabled: boolean;
  deferMs?: number;
  interruptedRuns?: InterruptedRunStore;
}): WorkingReactionTracker {
  let cleared = false;
  let activeRunId: string | undefined;
  let reactionPromise: Promise<string | undefined> | undefined;
  let deferTimer: ReturnType<typeof setTimeout> | undefined;
  const persistReactionId = (runId: string, promise: Promise<string | undefined>): void => {
    if (!input.interruptedRuns) return;
    void promise.then((reactionId) => {
      if (reactionId && !cleared) {
        input.interruptedRuns?.updateRun(runId, { typingReactionId: reactionId });
      }
    });
  };
  const startReaction = (): void => {
    if (cleared || reactionPromise) return;
    const promise = addWorkingReaction(input.channel as LarkChannel, input.messageId);
    reactionPromise = promise;
    if (activeRunId) persistReactionId(activeRunId, promise);
  };
  if (input.enabled) {
    const deferMs = input.deferMs ?? 0;
    if (deferMs > 0) {
      deferTimer = setTimeout(() => {
        deferTimer = undefined;
        startReaction();
      }, deferMs);
      deferTimer.unref?.();
    } else {
      startReaction();
    }
  }
  return {
    attachRun(runId: string): void {
      activeRunId = runId;
      if (!reactionPromise || cleared) return;
      persistReactionId(runId, reactionPromise);
    },
    clear(): void {
      if (cleared) return;
      cleared = true;
      if (deferTimer) {
        clearTimeout(deferTimer);
        deferTimer = undefined;
      }
      if (activeRunId && reactionPromise) {
        input.interruptedRuns?.updateRun(activeRunId, { typingReactionId: undefined });
      }
      scheduleWorkingReactionCleanup(input.channel, input.messageId, reactionPromise);
    },
  };
}

function scheduleWorkingReactionCleanup(
  channel: Pick<LarkChannel, 'removeReaction'>,
  messageId: string,
  reactionPromise: Promise<string | undefined> | undefined,
): void {
  if (!reactionPromise) return;
  void (async () => {
    const reactionResult = reactionPromise.then((reactionId) => ({ ok: true as const, reactionId }), (err) => ({ ok: false as const, err }));
    const settled = await Promise.race([reactionResult, delay(REACTION_CLEANUP_GRACE_MS).then(() => undefined)]);
    if (!settled) {
      log.warn('reaction', 'cleanup-deferred', { messageId, graceMs: REACTION_CLEANUP_GRACE_MS });
      void reactionResult.then((result) => {
        if (!result.ok || !result.reactionId) return;
        void removeReaction(channel as LarkChannel, messageId, result.reactionId);
      });
      return;
    }
    if (!settled.ok || !settled.reactionId) return;
    await removeReaction(channel as LarkChannel, messageId, settled.reactionId);
  })();
}
