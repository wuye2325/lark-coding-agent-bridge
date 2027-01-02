import type { LarkChannel } from '@larksuite/channel';
import type { AgentEvent } from '../agent/types';
import { renderCardWithOverflow, type RunCardRenderOptions } from '../card/run-renderer';
import { initialState, type Block, type RunState } from '../card/run-state';
import {
  renderProgressMarkdown,
  renderTerminalMarkdownChunks,
  renderText,
} from '../card/text-renderer';
import type { AgentKind } from '../config/profile-schema';
import type { getCotMessages, getMessageReplyMode } from '../config/schema';
import { log } from '../core/logger';
import type { RunHandle } from './active-runs';
import {
  consumeCotEvents,
  CotClient,
  CotPublisher,
  finalAnswerOnlyState,
} from './cot';
import type { InterruptedRunStore } from './interrupted-runs';
import {
  awaitRenderAwareStream,
  createLazyProgressStream,
  extractStreamMessageId,
  isStreamResultFailed,
  processAgentStream,
  recallIfEmptyStreamedReply,
  shouldOpenProgressStream,
  type LazyProgressStream,
  type WorkingReactionTracker,
} from './stream-lifecycle';

export type ReplyMode = ReturnType<typeof getMessageReplyMode>;
export type CotMessagesMode = ReturnType<typeof getCotMessages>;

export interface OutboundDeliveryContext {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  runId: string;
  agentKind: AgentKind;
  replyMode: ReplyMode;
  cotMessages: CotMessagesMode;
  cotEnabled: boolean;
  cotClient: CotClient;
  originMessageId: string;
  originContent: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  handle: RunHandle;
  eventStream: AsyncIterable<AgentEvent>;
  subscribeEvents: () => AsyncIterable<AgentEvent>;
  idleTimeoutMs: number | undefined;
  recordSession: (event: AgentEvent) => void;
  runTiming: { durationMs?: number };
  runUsage: { contextUsed?: number; contextWindow?: number };
  filterForPrefs: (state: RunState) => RunState;
  loadTerminalMetadata: (state: RunState) => Promise<void>;
  renderOptionsForState: (state: RunState) => RunCardRenderOptions;
  workingReaction: WorkingReactionTracker;
  interruptedRuns?: InterruptedRunStore;
  silentWaitTimings?: { initialMs: number; intervalMs: number };
  openingNewGroupTopic: boolean;
  tryBindOpenedTopic: (replyMessageId?: string, opts?: { allowAnchorLookup?: boolean }) => Promise<void>;
  canRetryEmptyResumedRun: (state: RunState) => boolean;
  retryEmptyResumedRun: (state: RunState, beforeRetry?: () => Promise<void>) => Promise<boolean>;
}

export function resultCardAgentName(agentKind: AgentKind): string {
  switch (agentKind) {
    case 'claude':
      return '🤖 Claude Code';
    case 'codex':
      return '🤖 Codex';
    case 'antigravity':
      return '🤖 Antigravity';
  }
}

export function finalResultCardState(
  progress: LazyProgressStream,
  state: RunState,
  progressStreamFailed = false,
): RunState {
  const answerState = finalAnswerOnlyState(state);
  if (progressStreamFailed || !progress.opened() || progress.abandoned()) return answerState;
  return {
    ...answerState,
    blocks: state.finalText?.trim()
      ? [{ kind: 'text', content: state.finalText, streaming: false }]
      : [],
  };
}

export function finalPlainReplyState(state: RunState, agentKind: string): RunState {
  return agentKind === 'codex' || state.finalText?.trim()
    ? finalAnswerOnlyState(state)
    : state;
}

export function withMissingFinalTextBlock(state: RunState): RunState {
  const finalText = state.finalText?.trim();
  if (state.terminal === 'running' || !finalText) return state;
  const streamedText = state.blocks
    .filter((block): block is Extract<Block, { kind: 'text' }> => block.kind === 'text')
    .map((block) => block.content)
    .join('');
  if (streamedText.includes(finalText)) return state;
  return {
    ...state,
    blocks: [...state.blocks, { kind: 'text', content: state.finalText!, streaming: false }],
  };
}

export function cotResultState(state: RunState): RunState {
  const answerState = finalAnswerOnlyState(state);
  return state.finalText?.trim() ? answerState : { ...answerState, blocks: [] };
}

function requireMessageReceipt(result: { messageId?: string }, type: string): void {
  if (!result.messageId?.trim()) {
    throw new Error(`final ${type} reply missing message receipt`);
  }
}

function outboundLogFields(
  input: {
    scope?: string;
    replyMode: ReplyMode;
    sendOpts?: { replyTo?: string; replyInThread?: boolean };
  },
  type: string,
  body: string,
  result?: { messageId?: string },
): Record<string, unknown> {
  return {
    type,
    scope: input.scope,
    mode: input.replyMode,
    chars: body.length,
    messageId: result?.messageId,
    replyTo: input.sendOpts?.replyTo,
    replyInThread: input.sendOpts?.replyInThread === true,
  };
}

export async function sendMarkdownChunks(
  channel: Pick<LarkChannel, 'send'>,
  chatId: string,
  chunks: readonly string[],
  meta: {
    scope?: string;
    replyMode: ReplyMode;
    sendOpts: { replyTo: string; replyInThread?: boolean };
  },
): Promise<void> {
  for (const chunk of chunks) {
    const result = await channel.send(chatId, { markdown: chunk }, meta.sendOpts);
    requireMessageReceipt(result, 'markdown');
    log.info('outbound', 'sent', outboundLogFields(meta, 'markdown', chunk, result));
  }
}

export async function sendCotDegradedNotice(input: {
  channel: Pick<LarkChannel, 'send'>;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  reason: string;
}): Promise<void> {
  log.warn('cot', 'degraded', {
    scope: input.scope,
    reason: input.reason,
    replyInThread: input.sendOpts.replyInThread === true,
  });
  try {
    await input.channel.send(
      input.chatId,
      { markdown: 'COT 过程消息更新失败，已停止展示过程；最终答案仍会继续发送。' },
      input.sendOpts,
    );
  } catch (err) {
    log.warn('cot', 'degraded-notice-failed', {
      scope: input.scope,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function sendFinalReply(input: {
  channel: Pick<LarkChannel, 'send'>;
  chatId: string;
  scope: string;
  state: RunState;
  replyMode: ReplyMode;
  forceCard?: boolean;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: RunCardRenderOptions;
}): Promise<string | undefined> {
  const body = renderText(input.state);

  // 纯文字没有正文时跳过；结果卡片仍需保留状态与统计。
  if (!body.trim() && input.replyMode !== 'card' && !input.forceCard) {
    log.info('outbound', 'skip-empty', { scope: input.scope, mode: input.replyMode });
    return undefined;
  }

  if (input.replyMode === 'card' || input.forceCard) {
    const { card, overflowChunks } = renderCardWithOverflow(input.state, input.cardRenderOptions);
    const result = await input.channel.send(input.chatId, { card }, input.sendOpts);
    requireMessageReceipt(result, 'card');
    log.info('outbound', 'sent', outboundLogFields(input, 'card', body, result));
    await sendMarkdownChunks(input.channel, input.chatId, overflowChunks, input);
    return result.messageId;
  }
  if (input.replyMode === 'markdown') {
    if (body.trim()) {
      const result = await input.channel.send(input.chatId, { markdown: body }, input.sendOpts);
      requireMessageReceipt(result, 'markdown');
      log.info('outbound', 'sent', outboundLogFields(input, 'markdown', body, result));
      return result.messageId;
    }
  } else if (body.trim()) {
    const result = await input.channel.send(input.chatId, { markdown: body }, input.sendOpts);
    requireMessageReceipt(result, 'text');
    log.info('outbound', 'sent', outboundLogFields(input, 'text', body, result));
    return result.messageId;
  }
  return undefined;
}

/** 交付 CoT 过程消息通道；若创建阶段已禁用则返回 `'fallback'` 交由既有回复方式接管。 */
export async function deliverCotRun(
  ctx: OutboundDeliveryContext,
): Promise<'delivered' | 'retried' | 'fallback'> {
  const cotPublisher = new CotPublisher({
    client: ctx.cotClient,
    chatId: ctx.chatId,
    // message_cot 无 thread_id 接收类型，只能借 originMessageId 落入对应话题。
    originMessageId: ctx.originMessageId,
    runId: ctx.runId,
    scope: ctx.scope,
    inputPreview: ctx.originContent,
  });
  await cotPublisher.start();
  if (cotPublisher.disabled) {
    log.warn('cot', 'fallback-existing-reply', { reason: 'create-disabled' });
    return 'fallback';
  }
  if (cotPublisher.ref) {
    ctx.interruptedRuns?.updateRun(ctx.runId, { cot: cotPublisher.ref });
  }
  const cotDone = consumeCotEvents(ctx.subscribeEvents(), cotPublisher, {
    detail: ctx.cotMessages,
  });
  const finalState = await processAgentStream(
    ctx.handle,
    ctx.eventStream,
    ctx.scope,
    ctx.idleTimeoutMs,
    ctx.recordSession,
    async () => {},
    ctx.runTiming,
    { suppressIntermediateText: ctx.agentKind === 'codex', runUsage: ctx.runUsage },
  );
  await ctx.loadTerminalMetadata(finalState);
  await cotDone;
  if (cotPublisher.degradedReason) {
    await sendCotDegradedNotice({
      channel: ctx.channel,
      chatId: ctx.chatId,
      scope: ctx.scope,
      sendOpts: ctx.sendOpts,
      reason: cotPublisher.degradedReason,
    });
  }
  if (await ctx.retryEmptyResumedRun(finalState)) return 'retried';
  await sendFinalReply({
    channel: ctx.channel,
    chatId: ctx.chatId,
    scope: ctx.scope,
    state: cotResultState(finalState),
    replyMode: ctx.replyMode,
    forceCard: ctx.replyMode !== 'text',
    sendOpts: ctx.sendOpts,
    cardRenderOptions: ctx.renderOptionsForState(finalState),
  });
  return 'delivered';
}

/** 交付流式 Markdown 卡片通道，完整保留控屏、溢出续发、弃流撤回与空恢复重试。 */
export async function deliverMarkdownStream(ctx: OutboundDeliveryContext): Promise<void> {
  let latestState: RunState = initialState;
  let producerStarted = false;
  let progressStreamFailed = false;
  let markdownCtrl: { setContent(markdown: string): Promise<void> } | undefined;
  let lastStreamedMarkdown: string | undefined;
  let terminalOverflowChunks: string[] = [];
  const pushProgressMarkdown = async (
    ctrl: { setContent(markdown: string): Promise<void> },
    state: RunState,
  ): Promise<void> => {
    const projected = withMissingFinalTextBlock(ctx.filterForPrefs(state));
    let rendered: string;
    if (state.terminal !== 'running') {
      const chunks = renderTerminalMarkdownChunks(projected);
      rendered = chunks[0] ?? '';
      terminalOverflowChunks = chunks.slice(1);
    } else {
      rendered = renderProgressMarkdown(projected);
      terminalOverflowChunks = [];
    }
    if (rendered === lastStreamedMarkdown) return;
    lastStreamedMarkdown = rendered;
    await ctrl.setContent(rendered);
  };
  const progress = createLazyProgressStream(ctx.scope, ctx.replyMode as 'markdown', () =>
    ctx.channel
      .stream(
        ctx.chatId,
        {
          markdown: async (ctrl) => {
            producerStarted = true;
            if (progress.abandoned()) return;
            ctx.workingReaction.clear();
            markdownCtrl = ctrl;
            await pushProgressMarkdown(ctrl, latestState);
            await renderDone;
          },
        },
        ctx.sendOpts,
      )
      .catch((err) => {
        progressStreamFailed = true;
        throw err;
      }),
  );
  const renderDone = processAgentStream(
    ctx.handle,
    ctx.eventStream,
    ctx.scope,
    ctx.idleTimeoutMs,
    ctx.recordSession,
    async (state) => {
      await ctx.loadTerminalMetadata(state);
      latestState = state;
      if (shouldOpenProgressStream(ctx.filterForPrefs(state), 'markdown')) progress.ensureOpen();
      if (markdownCtrl) {
        await pushProgressMarkdown(markdownCtrl, state);
      }
    },
    ctx.runTiming,
    { suppressIntermediateText: ctx.agentKind === 'codex', runUsage: ctx.runUsage },
  );
  try {
    await awaitRenderAwareStream({
      mode: 'markdown',
      progress,
      renderDone,
      producerStarted: () => producerStarted,
      fallback: async () => {},
    });
  } catch (err) {
    progressStreamFailed = true;
    log.fail('stream', err, { mode: ctx.replyMode, step: 'progress-stream' });
  }
  const streamResult =
    progress.opened() && !progress.abandoned() && !progressStreamFailed
      ? await progress.settled.catch(() => undefined)
      : undefined;
  if (isStreamResultFailed(streamResult)) {
    progressStreamFailed = true;
    log.warn('stream', 'markdown-stream-failed', { scope: ctx.scope });
  }
  if (ctx.openingNewGroupTopic && progress.opened() && !progress.abandoned() && !progressStreamFailed) {
    await ctx.tryBindOpenedTopic(extractStreamMessageId(streamResult));
  }
  const filteredFinalState = ctx.filterForPrefs(latestState);
  const finalMarkdownState = withMissingFinalTextBlock(filteredFinalState);
  await recallIfEmptyStreamedReply(ctx.channel, progress, finalMarkdownState, ctx.scope);
  if (await ctx.retryEmptyResumedRun(latestState)) return;
  const streamSurvived =
    progress.opened() &&
    !progress.abandoned() &&
    !progressStreamFailed &&
    renderText(finalMarkdownState).trim() !== '';
  if (streamSurvived) {
    await sendMarkdownChunks(ctx.channel, ctx.chatId, terminalOverflowChunks, {
      scope: ctx.scope,
      replyMode: ctx.replyMode,
      sendOpts: ctx.sendOpts,
    });
  } else {
    const sentMsgId = await sendFinalReply({
      channel: ctx.channel,
      chatId: ctx.chatId,
      scope: ctx.scope,
      state: finalPlainReplyState(filteredFinalState, ctx.agentKind),
      replyMode: ctx.replyMode,
      forceCard: false,
      sendOpts: ctx.sendOpts,
      cardRenderOptions: ctx.renderOptionsForState(latestState),
    });
    await ctx.tryBindOpenedTopic(sentMsgId);
  }
}

/** 交付纯文本通道：运行期不发送中间消息，终态一次发普通 markdown（msg_type=post）。 */
export async function deliverTextRun(ctx: OutboundDeliveryContext): Promise<void> {
  const finalState = await processAgentStream(
    ctx.handle,
    ctx.eventStream,
    ctx.scope,
    ctx.idleTimeoutMs,
    ctx.recordSession,
    async () => {},
    ctx.runTiming,
    { suppressIntermediateText: ctx.agentKind === 'codex', runUsage: ctx.runUsage },
  );
  await ctx.loadTerminalMetadata(finalState);
  if (await ctx.retryEmptyResumedRun(finalState)) return;
  const sentMsgId = await sendFinalReply({
    channel: ctx.channel,
    chatId: ctx.chatId,
    scope: ctx.scope,
    state: finalPlainReplyState(ctx.filterForPrefs(finalState), ctx.agentKind),
    replyMode: ctx.replyMode,
    sendOpts: ctx.sendOpts,
    cardRenderOptions: ctx.renderOptionsForState(finalState),
  });
  await ctx.tryBindOpenedTopic(sentMsgId);
}
