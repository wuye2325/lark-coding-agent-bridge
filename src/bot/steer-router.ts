import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { Controls } from '../commands';
import { getBusyMessageMode } from '../config/schema';
import { log } from '../core/logger';
import { acceptedImagePaths, renderAttachmentNotice } from '../media/batch';
import type { MediaCache } from '../media/cache';
import type { ActiveRuns } from './active-runs';
import type { ChatMode } from './chat-mode-cache';
import type { PendingQueue } from './pending-queue';
import { buildPrompt, replyQuoteTargetForMessage, STEER_INSTRUCTION } from './prompt-builder';
import { fetchQuotedContext, type QuotedContext } from './quote';
import { addSteerReaction } from './reaction';
import { isSlashPrefixedMessage, type SlashBotIdentity } from './slash-routing';

/** 按作用域 key 以 FIFO 串行执行异步任务，避免并发入队或插话重排。 */
export function enqueueScopeChain<T>(
  chains: Map<string, Promise<void>>,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

export interface SteerEligibilityInput {
  controls: Pick<Controls, 'cfg'>;
  matchedOpening: boolean;
  emsg: NormalizedMessage;
  botIdentity: SlashBotIdentity | undefined;
  activeRuns: Pick<ActiveRuns, 'get'>;
  scope: string;
}

function isSteerEligible(
  controls: Pick<Controls, 'cfg'>,
  matchedOpening: boolean,
  msg: NormalizedMessage,
  botIdentity: SlashBotIdentity | undefined,
): boolean {
  return (
    getBusyMessageMode(controls.cfg) === 'steer' &&
    !matchedOpening &&
    !isSlashPrefixedMessage(msg, botIdentity)
  );
}

function canSteerRun(
  run: ReturnType<Pick<ActiveRuns, 'get'>['get']>,
): run is NonNullable<ReturnType<Pick<ActiveRuns, 'get'>['get']>> & {
  run: { steer: NonNullable<NonNullable<ReturnType<Pick<ActiveRuns, 'get'>['get']>>['run']['steer']> };
} {
  return Boolean(run && !run.interrupted && run.run.steer);
}

/** 判定当前消息是否满足发起实时插话（steer）的前置条件。 */
export function shouldAttemptSteer(input: SteerEligibilityInput): boolean {
  return (
    isSteerEligible(input.controls, input.matchedOpening, input.emsg, input.botIdentity) &&
    canSteerRun(input.activeRuns.get(input.scope))
  );
}

export interface TryRouteSteerInput {
  channel: LarkChannel;
  controls: Pick<Controls, 'cfg' | 'profileConfig'>;
  activeRuns: Pick<ActiveRuns, 'get'>;
  pending: Pick<PendingQueue, 'has' | 'push'>;
  media: Pick<MediaCache, 'resolve'>;
  steerWrites: Map<string, Promise<void>>;
  scope: string;
  chatMode: ChatMode;
  emsg: NormalizedMessage;
  matchedOpening: boolean;
  debounceMs: number;
}

/**
 * 原生实时插话（steer）路由：在同作用域 `steerWrites` 链内串行完成附件/引用拉取、
 * Prompt 拼装、二次活跃校验、投递及失败兜底入队，确保快速连续消息绝不乱序或插队。
 */
export async function tryRouteSteer(input: TryRouteSteerInput): Promise<void> {
  const {
    channel,
    controls,
    activeRuns,
    pending,
    media,
    steerWrites,
    scope,
    chatMode,
    emsg,
    matchedOpening,
    debounceMs,
  } = input;

  await enqueueScopeChain(steerWrites, scope, async () => {
    const current =
      isSteerEligible(controls, matchedOpening, emsg, channel.botIdentity) && !pending.has(scope)
        ? activeRuns.get(scope)
        : undefined;
    if (canSteerRun(current)) {
      try {
        const steerResourceItems = emsg.resources.map((r) => ({
          messageId: emsg.messageId,
          resource: r,
        }));
        const steerAttachments = await media.resolve(steerResourceItems, {
          ...controls.profileConfig.attachments,
          cacheMaxBytes: undefined,
        });
        const steerAttachmentNotice = renderAttachmentNotice(steerAttachments);
        if (steerAttachmentNotice) {
          log.info('attachment', 'notice', { text: steerAttachmentNotice });
        }
        const quotes: QuotedContext[] = [];
        const quoteTarget = replyQuoteTargetForMessage(emsg, chatMode);
        if (quoteTarget) {
          const quoted = await fetchQuotedContext(channel, quoteTarget);
          if (quoted) {
            quotes.push(quoted);
            log.info('quote', 'fetched', {
              messageId: quoteTarget,
              type: quoted.rawContentType,
              contentChars: quoted.content.length,
            });
          }
        }
        const builtSteer = buildPrompt(
          [emsg],
          steerAttachments,
          quotes,
          [],
          channel.botIdentity,
          [STEER_INSTRUCTION],
          controls.profileConfig.agentKind,
        );
        const steerImages =
          controls.profileConfig.agentKind === 'codex' ||
          controls.profileConfig.agentKind === 'antigravity'
            ? acceptedImagePaths(steerAttachments)
            : [];
        const latest = activeRuns.get(scope);
        const accepted =
          latest === current &&
          canSteerRun(latest) &&
          !pending.has(scope) &&
          getBusyMessageMode(controls.cfg) === 'steer'
            ? await latest.run.steer(
                builtSteer.prompt,
                steerImages.length > 0 ? { images: steerImages } : undefined,
              )
            : false;
        if (accepted) {
          void addSteerReaction(channel, emsg.messageId);
          log.info('intake', 'steer', {
            scope,
            msgId: emsg.messageId,
            attachments: steerAttachments.length,
            quotes: quotes.length,
          });
          return;
        }
      } catch (err) {
        log.warn('intake', 'steer-failed', {
          scope,
          msgId: emsg.messageId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const size = pending.push(scope, emsg);
    log.info('intake', 'queued', { scope, queueSize: size, debounceMs });
  });
}
