import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { AgentEvent } from '../agent/types';
import type { CallbackRegistryStore } from '../card/callback-registry';
import type { Controls } from '../commands';
import { log } from '../core/logger';
import type { LocalAttachment } from '../media/cache';
import { toPolicyAttachment } from '../media/attachment';
import type { AccessDecision } from '../policy/access';
import { evaluateRunPolicy, type RunPolicyAllow, type ScopeContext } from '../policy/run-policy';
import type { AgentCapability } from '../agent/capability';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { ChatMode } from './chat-mode-cache';
import type { PendingQueue } from './pending-queue';
import { recordRunSessionEvent } from './run-flow';
import { lookupMessageThreadId } from './thread-id';

export const THREAD_MODE_REPROBE_COOLDOWN_MS = 5 * 60_000;

export interface OpeningGroupThread {
  runScope: string;
  anchorMessageIds: Set<string>;
  linkedChildScopes: Set<string>;
  discoveredThreadId?: string;
  sessionReset?: boolean;
}

export type LogThreadModeOverride = (input: {
  chatId: string;
  resolvedMode: ChatMode;
  threadId: string;
}) => void;

export function createThreadModeOverrideLogger(): LogThreadModeOverride {
  const warnedChats = new Set<string>();
  return ({ chatId, resolvedMode, threadId }) => {
    const fields = { chatId, cachedMode: resolvedMode, threadId };
    if (warnedChats.has(chatId)) {
      log.info('chat', 'mode-overridden-by-thread', fields);
      return;
    }
    warnedChats.add(chatId);
    log.warn('chat', 'mode-overridden-by-thread', fields);
  };
}

/**
 * 新开群话题会把单轮运行隔离为独立新会话。卡片回调始终通过 CallbackRegistry
 * 命中既有会话，因此即便没有 `threadId` 也不得视为新开话题。
 */
export function isOpeningNewGroupTopic(
  batch: readonly NormalizedMessage[],
  sendOpts: { replyInThread?: true },
  threadId: string | undefined,
): boolean {
  return Boolean(
    sendOpts.replyInThread &&
      !threadId &&
      !batch.some((m) => m.rawContentType === 'card_action'),
  );
}

export function findMatchingOpeningGroupThread(
  entries: Set<OpeningGroupThread> | undefined,
  msg: NormalizedMessage,
): OpeningGroupThread | undefined {
  if (!entries || entries.size === 0) return undefined;
  if (msg.threadId) {
    for (const entry of entries) {
      if (entry.discoveredThreadId === msg.threadId) return entry;
    }
  }
  if (msg.rootId) {
    for (const entry of entries) {
      if (entry.anchorMessageIds.has(msg.rootId)) return entry;
    }
    return undefined;
  }
  if (entries.size === 1) {
    return entries.values().next().value;
  }
  return undefined;
}

export function registerOpeningGroupThread(
  openingGroupThreads: Map<string, Set<OpeningGroupThread>>,
  chatId: string,
  runScope: string,
  batch: readonly NormalizedMessage[],
): { entry: OpeningGroupThread; release(pending: Pick<PendingQueue, 'unblock'>): void } {
  const entry: OpeningGroupThread = {
    runScope,
    anchorMessageIds: new Set(batch.map((m) => m.messageId)),
    linkedChildScopes: new Set<string>(),
  };
  let entries = openingGroupThreads.get(chatId);
  if (!entries) {
    entries = new Set<OpeningGroupThread>();
    openingGroupThreads.set(chatId, entries);
  }
  entries.add(entry);
  return {
    entry,
    release(pending: Pick<PendingQueue, 'unblock'>): void {
      const current = openingGroupThreads.get(chatId);
      if (current) {
        current.delete(entry);
        if (current.size === 0) openingGroupThreads.delete(chatId);
      }
      for (const childScope of entry.linkedChildScopes) {
        pending.unblock(childScope);
      }
    },
  };
}

export interface OpenedTopicBinderInput {
  openingNewGroupTopic: boolean;
  openingEntry?: OpeningGroupThread;
  channel: LarkChannel;
  chatId: string;
  runScope: string;
  runId: string;
  anchorMessageId: string;
  scopeContext: ScopeContext;
  attachments: readonly LocalAttachment[];
  prompt: string;
  cwd: string;
  accessDecision: AccessDecision;
  capability: AgentCapability;
  controls: Pick<Controls, 'profileConfig'>;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  lastRunModelByScope: Map<string, string>;
  modelSelection: string;
  callbackRegistry?: CallbackRegistryStore;
}

export interface OpenedTopicBinder {
  observeSystemEvent(evt: Extract<AgentEvent, { type: 'system' }>): void;
  getBoundTopic(): { threadId: string; scope: string; policy: RunPolicyAllow } | undefined;
  tryBind(replyMessageId?: string, opts?: { allowAnchorLookup?: boolean }): Promise<void>;
}

/** 跟踪新开群话题在回复或锚点查询后拿到的真实 `threadId`，并回绑会话、目录与回调作用域。 */
export function createOpenedTopicBinder(input: OpenedTopicBinderInput): OpenedTopicBinder {
  let observedSystemEvent: Extract<AgentEvent, { type: 'system' }> | undefined;
  let boundTopic: { threadId: string; scope: string; policy: RunPolicyAllow } | undefined;
  const policyAttachments = input.attachments.map(toPolicyAttachment);

  const tryBind = async (
    replyMessageId?: string,
    opts?: { allowAnchorLookup?: boolean },
  ): Promise<void> => {
    if (!input.openingNewGroupTopic || input.openingEntry?.sessionReset) return;
    if (boundTopic) {
      if (observedSystemEvent) {
        recordRunSessionEvent({
          scopeId: boundTopic.scope,
          sessions: input.sessions,
          sessionCatalog: input.sessionCatalog,
          capability: input.capability,
          policy: boundTopic.policy,
          event: observedSystemEvent,
        });
      }
      return;
    }
    let resolvedThreadId = input.openingEntry?.discoveredThreadId;
    if (!resolvedThreadId && replyMessageId) {
      resolvedThreadId = await lookupMessageThreadId(input.channel, replyMessageId);
    }
    if (!resolvedThreadId && opts?.allowAnchorLookup) {
      resolvedThreadId = await lookupMessageThreadId(input.channel, input.anchorMessageId);
    }
    if (!resolvedThreadId) return;
    const topicScope = `${input.chatId}:${resolvedThreadId}`;
    const topicPolicy = evaluateRunPolicy({
      scope: { ...input.scopeContext, threadId: resolvedThreadId },
      attachments: policyAttachments,
      prompt: input.prompt,
      requestedCwd: input.cwd,
      cwdRealpath: input.cwd,
      access: input.accessDecision,
      capability: input.capability,
      profileConfig: input.controls.profileConfig,
      now: Date.now(),
      codexHome: input.controls.profileConfig.codex?.codexHome,
      inheritCodexHome: input.controls.profileConfig.codex?.inheritCodexHome,
    });
    if (!topicPolicy.ok) return;
    if (input.workspaces.cwdFor(input.chatId) && !input.workspaces.cwdFor(topicScope)) {
      input.workspaces.setCwd(topicScope, input.cwd);
    }
    const groupIdle = input.sessions.getIdleTimeoutMinutes(input.chatId);
    if (groupIdle !== undefined && input.sessions.getIdleTimeoutMinutes(topicScope) === undefined) {
      input.sessions.setIdleTimeoutMinutes(topicScope, groupIdle);
    }
    input.lastRunModelByScope.set(topicScope, input.modelSelection);
    if (observedSystemEvent) {
      recordRunSessionEvent({
        scopeId: topicScope,
        sessions: input.sessions,
        sessionCatalog: input.sessionCatalog,
        capability: input.capability,
        policy: topicPolicy,
        event: observedSystemEvent,
      });
    }
    if (input.callbackRegistry) {
      await input.callbackRegistry
        .rebindRunScope(input.runId, topicScope, topicPolicy.policyFingerprint)
        .catch((err) => {
          log.warn('callback-registry', 'rebind-topic-scope-failed', {
            scope: topicScope,
            runId: input.runId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
    }
    boundTopic = { threadId: resolvedThreadId, scope: topicScope, policy: topicPolicy };
    if (input.openingEntry) input.openingEntry.discoveredThreadId = resolvedThreadId;
    log.info('session', 'topic-bound', {
      fromScope: input.runScope,
      scope: topicScope,
      threadId: resolvedThreadId,
      ...(observedSystemEvent?.sessionId ? { sessionId: observedSystemEvent.sessionId } : {}),
      ...(observedSystemEvent?.threadId ? { agentThreadId: observedSystemEvent.threadId } : {}),
    });
  };

  return {
    observeSystemEvent(evt) {
      observedSystemEvent = evt;
    },
    getBoundTopic: () => boundTopic,
    tryBind,
  };
}
