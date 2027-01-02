import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { AgentAdapter } from '../agent/types';
import { tryHandleCommand, type Controls } from '../commands';
import { getReplyInThreadInGroup } from '../config/schema';
import { log, withTrace } from '../core/logger';
import type { MediaCache } from '../media/cache';
import { canUseDm, canUseGroup, requireMentionForChat } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { ActiveRuns } from './active-runs';
import type { ChatMode, ChatModeCache } from './chat-mode-cache';
import {
  findMatchingOpeningGroupThread,
  isOpeningNewGroupTopic,
  THREAD_MODE_REPROBE_COOLDOWN_MS,
  type LogThreadModeOverride,
  type OpeningGroupThread,
} from './opening-threads';
import { PendingQueue, type QueuedMessage } from './pending-queue';
import type { ProcessPool } from './process-pool';
import { replySendOpts } from './reply-send-opts';
import { commandSessionCatalogIdentity } from './session-catalog-identity';
import { shouldAttemptSteer, tryRouteSteer } from './steer-router';
import { lookupMessageThreadId } from './thread-id';

export const DEBOUNCE_MS = 600;

/**
 * `@larksuite/channel >= 0.4.1` 会将重试后仍拉取失败的合并转发归一化为该哨兵值，
 * 用于与真正空转发 `<forwarded_messages/>` 区分，避免误导 Agent 提示用户内容为空。
 */
const FORWARD_FETCH_FAILED_CONTENT = '<forwarded_messages status="fetch_failed"/>';

export function isForwardFetchFailed(msg: NormalizedMessage): boolean {
  return (
    msg.rawContentType === 'merge_forward' &&
    msg.content.trim() === FORWARD_FETCH_FAILED_CONTENT
  );
}

async function sendNonAllowedGroupHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
): Promise<void> {
  const text =
    '当前群尚未加入响应列表，所以 bot 不会处理消息。\n' +
    'Bot owner/管理员可在本群发 /invite group 加入白名单。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId });
  } catch {
    await channel.send(chatId, { text });
  }
}

async function sendForwardFetchFailedHint(
  channel: LarkChannel,
  chatId: string,
  sendOpts: { replyTo: string; replyInThread?: boolean },
): Promise<void> {
  const text =
    '这条合并转发的内容没能从飞书拉取到（上游超时/网络抖动，已自动重试仍失败），' +
    '所以我没收到里面的消息。麻烦稍后重新转发一次。';
  try {
    await channel.send(chatId, { text }, sendOpts);
  } catch {
    await channel.send(chatId, { text });
  }
}

export interface FlushBatchInput {
  pending: PendingQueue;
  scope: string;
  batch: QueuedMessage[];
  mode: ChatMode;
}

/** 创建带防抖合批与群话题模式覆盖逻辑的 `PendingQueue`（新开群话题不阻塞其他根消息）。 */
export function createDebouncedPendingQueue(input: {
  channel: LarkChannel;
  controls: Controls;
  chatModeCache: ChatModeCache;
  logThreadModeOverride: LogThreadModeOverride;
  debounceMs: number;
  onFlush: (flush: FlushBatchInput) => Promise<void>;
}): PendingQueue {
  const { channel, controls, chatModeCache, logThreadModeOverride, debounceMs, onFlush } = input;
  const pending = new PendingQueue(debounceMs, (scope, batch) => {
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    let queueBlocked = true;
    const releaseQueue = (): void => {
      if (!queueBlocked) return;
      queueBlocked = false;
      pending.unblock(scope);
    };
    void withTrace({ chatId: firstMsg.chatId }, async () => {
      log.info('flush', 'start', {
        scope,
        batchSize: batch.length,
        chatId: firstMsg.chatId,
        threadId: firstMsg.threadId,
        msgId: firstMsg.messageId,
      });
      try {
        const resolvedMode = await chatModeCache.resolve(channel, firstMsg.chatId);
        // 转换后的话题群可能仍被缓存为 group，消息自带 threadId 时以 threadId 为准。
        const mode = firstMsg.threadId ? 'topic' : resolvedMode;
        if (
          firstMsg.threadId &&
          resolvedMode !== 'topic' &&
          chatModeCache.invalidateIfStale(firstMsg.chatId, THREAD_MODE_REPROBE_COOLDOWN_MS)
        ) {
          logThreadModeOverride({
            chatId: firstMsg.chatId,
            resolvedMode,
            threadId: firstMsg.threadId,
          });
        }
        const lastMsg = batch[batch.length - 1];
        const openingNewGroupTopic = Boolean(
          lastMsg &&
          isOpeningNewGroupTopic(
            batch,
            replySendOpts({
              chatType: firstMsg.chatType,
              chatMode: mode,
              threadId: firstMsg.threadId,
              messageId: lastMsg.messageId,
              replyInThreadInGroup: getReplyInThreadInGroup(controls.cfg),
            }),
            firstMsg.threadId,
          ),
        );
        if (openingNewGroupTopic) {
          releaseQueue(); // 每条群根消息独立开启话题会话，不阻塞其他根消息。
        }
        await onFlush({ pending, scope, batch, mode });
      } catch (err) {
        log.fail('flush', err);
      } finally {
        releaseQueue();
        log.info('flush', 'end');
      }
    });
  });
  return pending;
}

export interface IntakeDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  pending: PendingQueue;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
  logThreadModeOverride: LogThreadModeOverride;
  openingGroupThreads: Map<string, Set<OpeningGroupThread>>;
  executor: RunExecutor;
  pool: ProcessPool;
  media: MediaCache;
  steerWrites: Map<string, Promise<void>>;
  debounceMs: number;
}

/** 处理单条入站消息：补齐 `threadId`、鉴权与提及门禁、内建命令直通、新开话题关联、实时插话路由与入队。 */
export async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    sessionCatalog,
    workspaces,
    activeRuns,
    pending,
    msg,
    controls,
    chatModeCache,
    logThreadModeOverride,
    openingGroupThreads,
    executor,
    pool,
    media,
    steerWrites,
    debounceMs,
  } = deps;
  const preview = msg.content.length > 80 ? `${msg.content.slice(0, 80)}…` : msg.content;
  const resolvedMode = await chatModeCache.resolve(channel, msg.chatId);
  // 话题群首条开话题消息事件常缺失 thread_id，需按原始消息反查补齐以免串到群级作用域。
  let threadId = msg.threadId;
  if (!threadId && resolvedMode === 'topic') {
    threadId = await lookupMessageThreadId(channel, msg.messageId);
    if (threadId) {
      log.info('intake', 'thread-id-backfilled', {
        chatId: msg.chatId,
        msgId: msg.messageId,
        threadId,
      });
    }
  }
  const emsg: NormalizedMessage = threadId === msg.threadId ? msg : { ...msg, threadId };
  const chatMode = threadId ? 'topic' : resolvedMode;
  if (
    threadId &&
    resolvedMode !== 'topic' &&
    chatModeCache.invalidateIfStale(msg.chatId, THREAD_MODE_REPROBE_COOLDOWN_MS)
  ) {
    logThreadModeOverride({
      chatId: msg.chatId,
      resolvedMode,
      threadId,
    });
  }
  const scope = chatMode === 'topic' && threadId ? `${msg.chatId}:${threadId}` : msg.chatId;
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    resolvedMode,
    threadId,
    msgId: msg.messageId,
    sender: msg.senderId,
    preview,
    resources: msg.resources.length,
  });

  const accessDecision =
    msg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, msg.senderId)
      : canUseGroup(controls.profileConfig, controls, msg.chatId, msg.senderId);
  if (!accessDecision.ok) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
      reason: accessDecision.reason,
    });
    if (msg.chatType !== 'p2p' && accessDecision.reason === 'denied-chat' && msg.mentionedBot) {
      void sendNonAllowedGroupHint(channel, msg.chatId, msg.messageId).catch((err) =>
        log.warn('intake', 'non-allowed-hint-failed', { err: String(err) }),
      );
    }
    return;
  }

  // 群聊提及策略（私聊不受限；按群覆盖优先于全局默认；@全员 已由 SDK respondToMentionAll: false 过滤）。
  if (
    msg.chatType !== 'p2p' &&
    requireMentionForChat(controls.profileConfig, controls.cfg, msg.chatId) &&
    !msg.mentionedBot
  ) {
    log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
    return;
  }

  if (isForwardFetchFailed(emsg)) {
    log.warn('intake', 'forward-fetch-failed', {
      scope,
      msgId: emsg.messageId,
      chatType: emsg.chatType,
    });
    await sendForwardFetchFailedHint(
      channel,
      emsg.chatId,
      replySendOpts({
        chatType: emsg.chatType,
        chatMode,
        threadId,
        messageId: emsg.messageId,
        replyInThreadInGroup: getReplyInThreadInGroup(controls.cfg),
      }),
    ).catch((err) =>
      log.warn('intake', 'forward-fetch-failed-hint-failed', { err: String(err) }),
    );
    return;
  }

  const canFallbackToGroupScope = resolvedMode === 'group' && Boolean(threadId);
  const matchedOpening = canFallbackToGroupScope
    ? findMatchingOpeningGroupThread(openingGroupThreads.get(msg.chatId), emsg)
    : undefined;
  if (matchedOpening && threadId && !matchedOpening.discoveredThreadId) {
    matchedOpening.discoveredThreadId = threadId;
  }

  const commandContext: Parameters<typeof tryHandleCommand>[0] = {
    channel,
    msg: emsg,
    scope,
    chatMode,
    ...(canFallbackToGroupScope ? { fallbackGroupScope: msg.chatId } : {}),
    ...(matchedOpening
      ? {
          fallbackActiveGroupScope: matchedOpening.runScope,
          onFallbackSessionReset: () => {
            matchedOpening.sessionReset = true;
          },
        }
      : {}),
    sessions,
    workspaces,
    agent,
    activeRuns,
    sessionCatalog,
    sessionCatalogIdentity: await commandSessionCatalogIdentity({
      msg: emsg,
      scope,
      mode: chatMode,
      workspaces,
      controls,
      access: accessDecision,
    }),
    runExecutor: executor,
    processPool: pool,
    controls,
  };
  const handled = await tryHandleCommand(commandContext);
  if (handled) {
    const dropped = pending.cancel(scope);
    log.info('intake', 'command', { scope, droppedPending: dropped.length });
    return;
  }

  if (matchedOpening) {
    matchedOpening.linkedChildScopes.add(scope);
    pending.block(scope);
  }

  const attemptSteer = shouldAttemptSteer({
    controls,
    matchedOpening: Boolean(matchedOpening),
    emsg,
    botIdentity: channel.botIdentity,
    activeRuns,
    scope,
  });
  if (attemptSteer || steerWrites.has(scope)) {
    await tryRouteSteer({
      channel,
      controls,
      activeRuns,
      pending,
      media,
      steerWrites,
      scope,
      chatMode,
      emsg,
      matchedOpening: Boolean(matchedOpening),
      debounceMs,
    });
    return;
  }

  const size = pending.push(scope, emsg);
  log.info('intake', 'queued', { scope, queueSize: size, debounceMs });
}

export interface ReactionIntakeEvent {
  messageId: string;
  action: string;
  emojiType: string;
  operator: { openId: string };
  actionTime?: number;
}

/** 处理入站消息表情回复事件，按目标消息串行反查并校验权限后推入防抖队列。 */
export async function handleReactionIntake(input: {
  evt: ReactionIntakeEvent;
  reactionIntakes: Map<string, Promise<void>>;
  channel: LarkChannel;
  appId: string;
  controls: Controls;
  chatModeCache: ChatModeCache;
  pending: PendingQueue;
}): Promise<void> {
  const { evt, reactionIntakes, channel, appId, controls, chatModeCache, pending } = input;
  const previous = reactionIntakes.get(evt.messageId) ?? Promise.resolve();
  const task = previous
    .then(() =>
      withTrace({ msgId: evt.messageId }, async () => {
        const result = await channel.rawClient.im.v1.message.get({
          path: { message_id: evt.messageId },
        });
        const target = result.data?.items?.[0];
        const chatId = target?.chat_id;
        const senderId = target?.sender?.id;
        if (
          !chatId ||
          !senderId ||
          (senderId !== channel.botIdentity?.openId && senderId !== appId)
        ) {
          log.info('reaction', 'skip-target', { messageId: evt.messageId, senderId });
          return;
        }
        const mode = await chatModeCache.resolve(channel, chatId);
        const access =
          mode === 'p2p'
            ? canUseDm(controls.profileConfig, controls, evt.operator.openId)
            : canUseGroup(controls.profileConfig, controls, chatId, evt.operator.openId);
        if (!access.ok) {
          log.info('reaction', 'denied', { messageId: evt.messageId, reason: access.reason });
          return;
        }
        const threadId = target.thread_id;
        const scope = threadId ? `${chatId}:${threadId}` : chatId;
        pending.push(scope, {
          messageId: evt.messageId,
          chatId,
          chatType: mode === 'p2p' ? 'p2p' : 'group',
          threadId,
          senderId: evt.operator.openId,
          content: `[reaction] ${JSON.stringify({
            action: evt.action,
            emojiType: evt.emojiType,
            operatorOpenId: evt.operator.openId,
            messageId: evt.messageId,
          })}`,
          rawContentType: 'reaction',
          resources: [],
          mentions: [],
          mentionAll: false,
          mentionedBot: false,
          createTime: evt.actionTime ?? Date.now(),
        });
        log.info('reaction', 'enqueued', { scope, action: evt.action, emojiType: evt.emojiType });
        if (evt.action === 'added') {
          // DONE 是飞书的勾选类表情；这里仅表示输入已接受。
          void channel.addReaction(evt.messageId, 'DONE').catch((err) =>
            log.warn('reaction', 'ack-failed', { messageId: evt.messageId, err: String(err) }),
          );
        }
      }),
    )
    .catch((err) => log.fail('reaction', err));
  reactionIntakes.set(evt.messageId, task);
  try {
    await task;
  } finally {
    if (reactionIntakes.get(evt.messageId) === task) reactionIntakes.delete(evt.messageId);
  }
}
