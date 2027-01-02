import { renderCard, renderCardWithOverflow } from '../card/run-renderer';
import { initialState, type RunState } from '../card/run-state';
import { log } from '../core/logger';
import {
  finalResultCardState,
  sendFinalReply,
  sendMarkdownChunks,
  withMissingFinalTextBlock,
  type OutboundDeliveryContext,
} from './outbound-delivery';
import {
  awaitRenderAwareStream,
  createLazyProgressStream,
  extractStreamMessageId,
  isStreamResultFailed,
  processAgentStream,
  recallAbandonedProgressStream,
  recallIfEmptyStreamedReply,
  recallStreamedMessage,
  shouldOpenProgressStream,
} from './stream-lifecycle';

/**
 * 交付 CardKit 2.0 流式卡片通道：
 * - 非 Codex（Claude / Antigravity）立即亮卡并在终态支持超预算溢出续发；
 * - Codex 维持懒加载过程卡，长静默时定时自动亮卡报时并在终态另发结果卡片。
 */
export async function deliverCardStream(ctx: OutboundDeliveryContext): Promise<void> {
  const eagerCardStream = ctx.agentKind !== 'codex';
  let latestState: RunState = initialState;
  let producerStarted = false;
  let progressStreamFailed = false;
  let cardStreamPatchFailed = false;
  let retriedEmptyResume = false;
  const initialCard = renderCard(initialState, ctx.renderOptionsForState(initialState));
  let lastCardJson: string | undefined = JSON.stringify(initialCard);
  let terminalCardOverflowChunks: string[] = [];
  let cardCtrl:
    | { update(next: object | ((current: object) => object)): Promise<void> }
    | undefined;
  const pushProgressCard = async (
    ctrl: { update(next: object | ((current: object) => object)): Promise<void> },
    state: RunState,
  ): Promise<void> => {
    const baseProjected = ctx.filterForPrefs(state);
    const projected = eagerCardStream ? withMissingFinalTextBlock(baseProjected) : baseProjected;
    const options = ctx.renderOptionsForState(state);
    let card: object;
    if (eagerCardStream && state.terminal !== 'running') {
      const rendered = renderCardWithOverflow(projected, options);
      card = rendered.card;
      terminalCardOverflowChunks = rendered.overflowChunks;
    } else {
      card = renderCard(projected, options);
      terminalCardOverflowChunks = [];
    }
    const serialized = JSON.stringify(card);
    if (serialized === lastCardJson) return;
    const previousCardJson = lastCardJson;
    lastCardJson = serialized;
    try {
      await ctrl.update(card);
    } catch (err) {
      if (lastCardJson === serialized) lastCardJson = previousCardJson;
      throw err;
    }
  };
  const progress = createLazyProgressStream(ctx.scope, 'card', () =>
    ctx.channel
      .stream(
        ctx.chatId,
        {
          card: {
            initial: initialCard,
            producer: async (ctrl) => {
              producerStarted = true;
              if (progress.abandoned()) return;
              ctx.workingReaction.clear();
              cardCtrl = ctrl;
              if (ctrl.messageId) {
                ctx.interruptedRuns?.updateRun(ctx.runId, { cardMessageId: ctrl.messageId });
              }
              await pushProgressCard(ctrl, latestState);
              await renderDone;
            },
          },
        },
        ctx.sendOpts,
      )
      .catch((err) => {
        progressStreamFailed = true;
        throw err;
      }),
  );
  const waitStartMs = Date.now();
  const silentInitialMs = ctx.silentWaitTimings?.initialMs ?? 10_000;
  const silentIntervalMs = ctx.silentWaitTimings?.intervalMs ?? 10_000;
  let silentWaitStopped = false;
  let silentWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const stopSilentWait = (): void => {
    silentWaitStopped = true;
    if (silentWaitTimer) {
      clearTimeout(silentWaitTimer);
      silentWaitTimer = undefined;
    }
  };
  const scheduleSilentWait = (delayMs: number): void => {
    if (silentWaitStopped || latestState.terminal !== 'running') return;
    silentWaitTimer = setTimeout(() => {
      silentWaitTimer = undefined;
      if (silentWaitStopped || latestState.terminal !== 'running') return;
      const elapsedSec = Math.max(1, Math.round((Date.now() - waitStartMs) / 1000));
      latestState = { ...latestState, silentWaitSeconds: elapsedSec };
      progress.ensureOpen();
      if (cardCtrl) {
        void pushProgressCard(cardCtrl, latestState).catch(() => {});
      }
      scheduleSilentWait(silentIntervalMs);
    }, delayMs);
    silentWaitTimer.unref?.();
  };
  scheduleSilentWait(silentInitialMs);
  if (eagerCardStream) progress.ensureOpen();
  const renderDone = processAgentStream(
    ctx.handle,
    ctx.eventStream,
    ctx.scope,
    ctx.idleTimeoutMs,
    ctx.recordSession,
    async (state) => {
      const projected = ctx.filterForPrefs(state);
      if (
        projected.terminal !== 'running' ||
        projected.blocks.length > 0 ||
        projected.reasoning.content.trim().length > 0
      ) {
        stopSilentWait();
      }
      await ctx.loadTerminalMetadata(state);
      latestState = state;
      if (!eagerCardStream && shouldOpenProgressStream(projected, 'card')) progress.ensureOpen();
      if (cardCtrl) {
        await pushProgressCard(cardCtrl, state);
      }
    },
    ctx.runTiming,
    { suppressIntermediateText: ctx.agentKind === 'codex', runUsage: ctx.runUsage },
  );
  try {
    await awaitRenderAwareStream({
      mode: 'card',
      progress,
      renderDone,
      producerStarted: () => producerStarted,
      fallback: async (state) => {
        if (await ctx.retryEmptyResumedRun(state)) {
          retriedEmptyResume = true;
          return;
        }
        if (!eagerCardStream) return;
        const sentMsgId = await sendFinalReply({
          channel: ctx.channel,
          chatId: ctx.chatId,
          scope: ctx.scope,
          state: withMissingFinalTextBlock(ctx.filterForPrefs(state)),
          replyMode: ctx.replyMode,
          sendOpts: ctx.sendOpts,
          cardRenderOptions: ctx.renderOptionsForState(state),
        });
        await ctx.tryBindOpenedTopic(sentMsgId);
      },
    });
  } catch (err) {
    if (eagerCardStream) throw err;
    progressStreamFailed = true;
    log.fail('stream', err, { mode: ctx.replyMode, step: 'progress-stream' });
  } finally {
    stopSilentWait();
  }
  if (retriedEmptyResume) return;
  const streamResult =
    progress.opened() && !progress.abandoned() && !progressStreamFailed
      ? await progress.settled.catch(() => undefined)
      : undefined;
  if (isStreamResultFailed(streamResult)) {
    progressStreamFailed = true;
    cardStreamPatchFailed = true;
    log.warn('stream', 'card-stream-failed', { scope: ctx.scope });
  }
  if (
    eagerCardStream &&
    ctx.canRetryEmptyResumedRun(latestState) &&
    (await ctx.retryEmptyResumedRun(latestState, async () => {
      if (progress.opened() && !progress.abandoned() && !progressStreamFailed) {
        await recallStreamedMessage(ctx.channel, streamResult, ctx.scope);
      }
    }))
  ) {
    return;
  }
  if (ctx.openingNewGroupTopic && progress.opened() && !progress.abandoned() && !progressStreamFailed) {
    await ctx.tryBindOpenedTopic(extractStreamMessageId(streamResult));
  }
  if (eagerCardStream) {
    recallAbandonedProgressStream(ctx.channel, progress, ctx.scope);
    if (cardStreamPatchFailed) {
      const sentMsgId = await sendFinalReply({
        channel: ctx.channel,
        chatId: ctx.chatId,
        scope: ctx.scope,
        state: withMissingFinalTextBlock(ctx.filterForPrefs(latestState)),
        replyMode: ctx.replyMode,
        sendOpts: ctx.sendOpts,
        cardRenderOptions: ctx.renderOptionsForState(latestState),
      });
      await ctx.tryBindOpenedTopic(sentMsgId);
    } else if (progress.opened() && !progress.abandoned() && !progressStreamFailed) {
      await sendMarkdownChunks(ctx.channel, ctx.chatId, terminalCardOverflowChunks, {
        scope: ctx.scope,
        replyMode: ctx.replyMode,
        sendOpts: ctx.sendOpts,
      });
    }
  } else {
    await recallIfEmptyStreamedReply(ctx.channel, progress, ctx.filterForPrefs(latestState), ctx.scope);
    if (
      progressStreamFailed ||
      !progress.opened() ||
      progress.abandoned() ||
      latestState.finalText?.trim()
    ) {
      const sentMsgId = await sendFinalReply({
        channel: ctx.channel,
        chatId: ctx.chatId,
        scope: ctx.scope,
        state: finalResultCardState(progress, latestState, progressStreamFailed),
        replyMode: ctx.replyMode,
        sendOpts: ctx.sendOpts,
        cardRenderOptions: ctx.renderOptionsForState(latestState),
      });
      await ctx.tryBindOpenedTopic(sentMsgId);
    }
  }
}
