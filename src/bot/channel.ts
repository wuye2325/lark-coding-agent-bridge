import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuite/channel';
import { createLarkChannel } from '@larksuite/channel';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { capabilityForProfile } from '../agent/capability';
import { modelLabel, normalizeModelSelection, resolveModelArg } from '../agent/models';
import { modelCatalogOptions, resolveAvailableModels } from '../agent/claude-models';
import {
  buildAgentPrompt,
  buildAntigravitySlashDelta,
  buildSlashCommandPrompt,
  type AgentPromptBundle,
  type BridgePromptInteractiveCard,
  type BridgePromptMention,
  type BridgePromptQuotedMessage,
  type BridgePromptTopicMessage,
} from '../agent/prompt';
import { defaultCommandCatalog, type CommandCatalogProvider } from '../agent/command-catalog';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import type { AgentKind } from '../config/profile-schema';
import { handleCardAction } from '../card/dispatcher';
import { CallbackAuth } from '../card/callback-auth';
import { CallbackNonceStore } from '../card/callback-store';
import { CallbackRegistryStore } from '../card/callback-registry';
import { TerminalActionAuth } from '../card/terminal-action-auth';
import type { TerminalActionDeclaration } from '../card/terminal-actions';
import {
  firstToolErrorFromState,
  renderCard,
  renderCardWithOverflow,
  writtenFilesFromState,
  type RunCardRenderOptions,
} from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  type Block,
  type RunState,
} from '../card/run-state';
import {
  renderProgressMarkdown,
  renderTerminalMarkdownChunks,
  renderText,
  STREAM_MAX_ELEMENT_CHARS,
} from '../card/text-renderer';
import {
  BUILTIN_COMMAND_NAMES,
  cancelPendingSlashScopeGrants,
  tryHandleCommand,
  type Controls,
} from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
  getBusyMessageMode,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getReplyInThreadInGroup,
  getRunIdleTimeoutMs,
  getRunNoProgressTimeoutMs,
  getRunResponseSilenceTimeoutMs,
  getShowToolCalls,
  getTerminalActionsMode,
} from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { log, reportMetric, withTrace } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import {
  toPolicyAttachment,
  toPromptAttachment,
} from '../media/attachment';
import { canUseDm, canUseGroup, requireMentionForChat } from '../policy/access';
import { resolveWorkingDirectory } from '../policy/workspace';
import {
  acceptedImagePaths,
  batchInstructions,
  landAttachmentBatch,
  renderAttachmentNotice,
  type LandedBatch,
} from '../media/batch';
import { MeetingManager } from '../meeting/manager';
import type { VcRequestClient } from '../meeting/api';
import { attachMeetingAgent, summarizeEndedMeeting } from '../meeting/orchestrator';
import { evaluateRunPolicy, type RunPolicyAllow, type ScopeContext } from '../policy/run-policy';
import { createOwnerRefreshController } from '../policy/owner';
import { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import {
  captureGitWorkspaceSnapshot,
  diffGitWorkspaceSnapshot,
  mergeWrittenFiles,
} from '../workspace/git-change-tracker';
import { ActiveRuns, type RunHandle } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { InterruptedRunStore, recoverInterruptedRuns } from './interrupted-runs';
import { recordRunSessionEvent, startRunFlow } from './run-flow';
import { commandSessionCatalogIdentity } from './session-catalog-identity';
import { startKeepalive } from './keepalive';
import { PendingQueue, type QueuedMessage } from './pending-queue';
import { ProcessPool } from './process-pool';
import { fetchQuotedContext, fetchTopicContext, type QuotedContext } from './quote';
import { extractRunTopic, stripAttachmentRefs } from './run-topic';
import { replySendOpts } from './reply-send-opts';
import { lookupMessageThreadId } from './thread-id';
import { addSteerReaction, addWorkingReaction, removeReaction } from './reaction';
import { fetchKnownChats } from './lark-info';
import { startSlashCommandSync } from './slash-commands';
import {
  checkBlockedCliCommand,
  classifySlashBatch,
  formatCodexSkillUserText,
  formatSlashCommandText,
  isRegisteredBuiltinCommand,
  isSlashPrefixedMessage,
  senderTypeOf,
} from './slash-routing';
import { resolveAppPaths, type AppPaths } from '../config/app-paths';
import {
  consumeCotEvents,
  CotClient,
  CotPublisher,
  finalAnswerOnlyState,
} from './cot';

const DEBOUNCE_MS = 600;
const DEFAULT_STREAM_TERMINAL_GRACE_MS = 3000;
const REACTION_CLEANUP_GRACE_MS = 1000;
const EAGER_CARD_TYPING_DEFER_MS = 500;

/**
 * How long to wait for an already-open progress stream to finish after the
 * agent reached a terminal state. Opening/updating a Feishu card is a network
 * round trip that can be much slower than the agent itself; a short window
 * turns a slow card into a lost final answer. Deployments on slow links can
 * raise this without a code change.
 */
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

const BRIDGE_AGENT_INSTRUCTIONS = [
  '你在 bridge 进程中运行，普通 lark-cli 会继承 LARK_CHANNEL=1 并进入 bridge-bound 模式。',
  '不要 unset LARK_CHANNEL / LARK_CHANNEL_HOME / LARK_CHANNEL_PROFILE / LARKSUITE_CLI_CONFIG_DIR，也不要用 env -u LARK_CHANNEL 绕回本机普通配置。',
  'Codex bridge 默认使用 danger-full-access 对齐 Claude bridge 的 bypassPermissions 行为，因此 lark-cli 应能像用户本机终端一样访问 keychain。',
  '如果提示 lark-channel context detected but not bound，停止当前操作并请用户重启 bridge 或运行 bridge doctor/preflight；不要改用普通 profile，不要自行 bind，也不要直接读取 config.json 里的账号或密钥。',
];

const CODEX_REPLY_ROUTING_INSTRUCTION =
  '过程说明只通过 assistant 中间输出交给 Bridge 投递到 COT；COT 关闭或不可用时由 Bridge 省略。' +
  '不得调用 lark-cli、HTTP 或消息工具发送过程说明。需要用户回答的澄清问题、授权请求和最终结果仍正常回复。';

const CODEX_COT_PROGRESS_INSTRUCTION =
  '本轮启用了 COT。开始处理时，先通过 assistant 中间输出提供一条简短、面向用户的进度说明，由 Bridge 展示在 COT 气泡中，概括正在核对或准备采取的动作；' +
  '不要输出内部推理，也不要复述用户问题。若任务有多步或调用工具，只在关键状态变化时再更新；最后仍需正常回答用户。';

const STEER_INSTRUCTION =
  '这是一条在任务执行过程中的实时插话（steer）。请结合当前进度调整方向，不要把它当成一个全新的独立任务重新开始。';

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

const SUPPRESSED_ENDPOINT_API_ERRORS = [
  {
    code: 99991672,
    urlPart: '/open-apis/wiki/v2/spaces/get_node',
  },
];

function codeFromObj(m: unknown): number | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const top = (m as { code?: unknown }).code;
  if (typeof top === 'number') return top;
  const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof nested === 'number' ? nested : undefined;
}

function urlFromObj(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const configUrl = (m as { config?: { url?: unknown } })?.config?.url;
  if (typeof configUrl === 'string') return configUrl;
  const requestPath = (m as { request?: { path?: unknown } })?.request?.path;
  return typeof requestPath === 'string' ? requestPath : undefined;
}

function isSuppressedSdkMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.some(isSuppressedSdkMessage);
  const code = codeFromObj(msg);
  if (code === undefined) return false;
  if (SUPPRESSED_API_ERROR_CODES.has(code)) return true;
  const url = urlFromObj(msg);
  return SUPPRESSED_ENDPOINT_API_ERRORS.some(
    (rule) => code === rule.code && url?.includes(rule.urlPart),
  );
}

export function shouldSuppressSdkErrorLog(args: unknown[]): boolean {
  return args.some(isSuppressedSdkMessage);
}

function buildQuietLogger(): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  return {
    error: (...args: unknown[]) => {
      if (shouldSuppressSdkErrorLog(args)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => log.warn('sdk', 'warn', { args: stringifyArgs(args) }),
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

export interface BridgeChannel {
  channel: LarkChannel;
  recoverInterruptedRuns(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
  commandCatalog?: CommandCatalogProvider;
  deferInterruptedRunRecovery?: boolean;
  /** 测试注入用：覆盖流式卡片长静默报时节奏（默认首次 10s，间隔 10s）。 */
  silentWaitTimings?: { initialMs: number; intervalMs: number };
  /** 测试注入用：覆盖非 Codex 立即亮卡快路径延迟挂「敲键盘」阈值（默认 500ms）。 */
  workingReactionDeferMs?: number;
  /** 测试注入用：覆盖入站消息防抖合并窗口（默认 DEBOUNCE_MS = 600ms）。 */
  debounceMs?: number;
  appPaths?: Pick<AppPaths, 'secretsFile' | 'keystoreSaltFile' | 'mediaDir'> &
    Partial<Pick<AppPaths, 'profileDir' | 'slashCommandsStateFile'>>;
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, sessionCatalog, workspaces, controls } = deps;
  const commandCatalog = deps.commandCatalog ?? defaultCommandCatalog;
  controls.commandCatalog ??= commandCatalog;
  const activeRuns = new ActiveRuns();
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg, deps.appPaths);
  const bootId = randomUUID();
  const stateDir =
    deps.appPaths?.profileDir ??
    (deps.appPaths?.mediaDir ? dirname(deps.appPaths.mediaDir) : undefined);
  const interruptedRuns = stateDir
    ? new InterruptedRunStore(join(stateDir, 'active-runs.json'))
    : undefined;
  await interruptedRuns?.load();
  const callbackNonceStore = deps.appPaths?.mediaDir
    ? new CallbackNonceStore(join(dirname(deps.appPaths.mediaDir), 'callback-nonces.json'))
    : undefined;
  await callbackNonceStore?.load();
  const callbackRegistry = deps.appPaths?.mediaDir
    ? new CallbackRegistryStore(join(dirname(deps.appPaths.mediaDir), 'callback-registry.json'))
    : undefined;
  await callbackRegistry?.endAllRuns();
  const executor = new RunExecutor({
    agent, pool, activeRuns, callbackRegistry,
    noProgressTimeoutMs: () => getRunNoProgressTimeoutMs(controls.cfg),
    responseSilenceTimeoutMs: () => getRunResponseSilenceTimeoutMs(controls.cfg),
  });
  const callbackAuth = callbackNonceStore
    ? new CallbackAuth({
        keys: [{ version: 1, secret: appSecret }],
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const terminalActionAuth = new TerminalActionAuth({ secret: appSecret });
  const activePolicyFingerprints = new Map<string, string>();
  // Per-scope record of the model used on the last run, so a `/config` model
  // switch can inject a one-time "model changed" note into the next (resumed)
  // prompt. In-memory only: on restart the first run re-seeds silently.
  const lastRunModelByScope = new Map<string, string>();
  const openingGroupThreads = new Map<string, Set<OpeningGroupThread>>();
  const cotClient = new CotClient({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    appSecret,
  });
  const threadModeOverrideWarnedChats = new Set<string>();
  const logThreadModeOverride: LogThreadModeOverride = ({ chatId, resolvedMode, threadId }) => {
    const fields = { chatId, cachedMode: resolvedMode, threadId };
    if (threadModeOverrideWarnedChats.has(chatId)) {
      log.info('chat', 'mode-overridden-by-thread', fields);
      return;
    }
    threadModeOverrideWarnedChats.add(chatId);
    log.warn('chat', 'mode-overridden-by-thread', fields);
  };

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain:
      cfg.accounts.app.tenant === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn',
    source: 'lark-channel-bridge',
    logger: buildQuietLogger(),
    policy: {
      dmMode: 'open',
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    safety: {
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    outbound: {
      streamThrottleMs: 400,
      streamMaxElementChars: STREAM_MAX_ELEMENT_CHARS,
      streamInitialText: '正在思考…',
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Per-request REST timeout — without a cap a slow API can hang the
    // event-handling thread.
    httpTimeoutMs: 30_000,
    // Route WS + REST through HTTPS_PROXY / HTTP_PROXY when set (no-op otherwise).
    respectProxyEnv: true,
  };

  const channel = createLarkChannel(opts);
  const media = new MediaCache(channel, deps.appPaths?.mediaDir);

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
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
        // Feishu/Lark converted topic groups may still resolve as `group` from
        // the chat info API/cache, while message events already carry threadId.
        // Treat threadId as authoritative for IM messages so scope and replies
        // stay isolated per topic.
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
          // Each group-root message opens an independent topic session, so do
          // not block unrelated root messages behind this run.
          releaseQueue();
        }
        await runAgentBatch({
          channel,
          executor,
          sessions,
          sessionCatalog,
          workspaces,
          media,
          commandCatalog,
          ...(deps.appPaths?.profileDir ? { profileDir: deps.appPaths.profileDir } : {}),
          batch,
          controls,
          cotClient,
          interruptedRuns,
          bootId,
          silentWaitTimings: deps.silentWaitTimings,
          workingReactionDeferMs: deps.workingReactionDeferMs,
          callbackAuth,
          callbackRegistry,
          terminalActionAuth,
          activePolicyFingerprints,
          lastRunModelByScope,
          openingGroupThreads,
          pending,
          scope,
          mode,
        });
      } catch (err) {
        log.fail('flush', err);
      } finally {
        releaseQueue();
        log.info('flush', 'end');
      }
    });
  });

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  // 只在反查与入队期间保留同一目标消息的处理链，防止并发请求重排事件。
  const reactionIntakes = new Map<string, Promise<void>>();
  const messageIntakes = new Map<string, Promise<void>>();
  const steerWrites = new Map<string, Promise<void>>();

  channel.on({
    message: async (msg) => {
      const runIntake = () =>
        withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
          intakeMessage({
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
          }),
        ).catch((err) => log.fail('intake', err));

      const mayBeCommand = isRegisteredBuiltinCommand(
        msg,
        channel.botIdentity,
        BUILTIN_COMMAND_NAMES,
      );
      if (mayBeCommand) {
        await runIntake();
        return;
      }
      const intakeKey = msg.threadId ? `${msg.chatId}:${msg.threadId}` : msg.chatId;
      await enqueueScopeChain(messageIntakes, intakeKey, runIntake);
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: async (evt) => {
      return withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        return handleCardAction({
          channel,
          evt,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          agent,
          processPool: pool,
          runExecutor: executor,
          controls,
          pending,
          chatModeCache,
          callbackAuth,
          terminalActionAuth,
          callbackPolicyFingerprintForScope: (scope) => activePolicyFingerprints.get(scope),
          openingRunScopesForChat: (cid) =>
            [...(openingGroupThreads.get(cid) ?? [])].map((entry) => entry.runScope),
          callbackRegistry,
        });
      }).catch((err) => log.fail('cardAction', err));
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({
          channel,
          evt,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          executor,
          controls,
        }).catch((err) => log.fail('comment', err));
      }).catch((err) => log.fail('comment', err));
    },
    reaction: async (evt) => {
      const previous = reactionIntakes.get(evt.messageId) ?? Promise.resolve();
      const task = previous.then(() => withTrace({ msgId: evt.messageId }, async () => {
        const result = await channel.rawClient.im.v1.message.get({
          path: { message_id: evt.messageId },
        });
        const target = result.data?.items?.[0];
        const chatId = target?.chat_id;
        const senderId = target?.sender?.id;
        if (
          !chatId || !senderId ||
          (senderId !== channel.botIdentity?.openId && senderId !== cfg.accounts.app.id)
        ) {
          log.info('reaction', 'skip-target', { messageId: evt.messageId, senderId });
          return;
        }
        const mode = await chatModeCache.resolve(channel, chatId);
        const access = mode === 'p2p'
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
      })).catch((err) => log.fail('reaction', err));
      reactionIntakes.set(evt.messageId, task);
      try {
        await task;
      } finally {
        if (reactionIntakes.get(evt.messageId) === task) reactionIntakes.delete(evt.messageId);
      }
    },
    reconnecting: () => {
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      reportMetric('ws_reconnect', 1, { kind: 'ws' });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ 已连续重连 3 次,网络可能不稳。');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ 已连续重连 10 次,建议在飞书发 /reconnect 或重启 bot。');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  // In-meeting agent. Created before connect() so the `vc.bot.*` handlers are
  // installed on the event dispatcher before any push can arrive; sessions are
  // only created later (on /meeting join or an invite), so the late-bound
  // botOpenId getter is resolved by then.
  const meetingConfig = () => controls.profileConfig.meeting;
  let meetingManager: MeetingManager | undefined;
  if (meetingConfig().enabled) {
    meetingManager = new MeetingManager({
      client: channel.rawClient as unknown as VcRequestClient,
      config: meetingConfig,
      botOpenId: () => channel.botIdentity?.openId,
      channel,
      // Meeting over: optionally summarize to IM (config-gated inside).
      onEnded: (session) =>
        void summarizeEndedMeeting({
          session,
          channel,
          controls,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
          ...(deps.appPaths?.profileDir ? { profileDir: deps.appPaths.profileDir } : {}),
        }).catch((err) => log.warn('meeting', 'summary-failed', { err: String(err) })),
      onSession: (session) =>
        attachMeetingAgent({
          session,
          channel,
          controls,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
          ...(deps.appPaths?.profileDir ? { profileDir: deps.appPaths.profileDir } : {}),
        }),
    });
    meetingManager.attachPush();
    controls.meeting = meetingManager;
  }

  await channel.connect();
  const ownerRefresh = createOwnerRefreshController({
    controls,
    source: channel,
    appId: cfg.accounts.app.id,
  });
  await ownerRefresh.start();
  const knownChatsRefresh = startKnownChatsRefreshTimer(channel, controls);
  const slashSyncAbort = new AbortController();
  const profilePaths = resolveAppPaths({
    rootDir: dirname(controls.configPath),
    profile: controls.profile,
  });
  void startSlashCommandSync({
    channel,
    appId: cfg.accounts.app.id,
    profileConfig: controls.profileConfig,
    profileDir: deps.appPaths?.profileDir ?? profilePaths.profileDir,
    stateFile: deps.appPaths?.slashCommandsStateFile ?? profilePaths.slashCommandsStateFile,
    commandCatalog,
    signal: slashSyncAbort.signal,
  });
  let recoveryPromise: Promise<void> | undefined;
  const recoverInterrupted = (): Promise<void> => {
    if (!interruptedRuns) return Promise.resolve();
    recoveryPromise ??= recoverInterruptedRuns({
      store: interruptedRuns,
      currentBootId: bootId,
      channel,
      cotClient,
    })
      .then(() => undefined)
      .catch((err) => {
        log.fail('interrupted-runs', err, { step: 'recover' });
      });
    return recoveryPromise;
  };
  if (!deps.deferInterruptedRunRecovery) {
    void recoverInterrupted();
  }

  const identity = channel.botIdentity;
  // Late-bind the bot's own IM identity into the agent adapter so the system
  // prompt can state "this open_id is you" with the real value. Covers both
  // initial start and credential-swap reconnects (both go through here).
  if (identity?.openId) {
    agent.setBotIdentity?.({
      openId: identity.openId,
      ...(identity.name ? { name: identity.name } : {}),
    });
  }
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('正在监听消息。按 Ctrl+C 退出。\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  });

  return {
    channel,
    recoverInterruptedRuns: recoverInterrupted,
    disconnect: async () => {
      activeRuns.pauseNewRuns('bridge-disconnect');
      await interruptedRuns?.markBootInterrupted(bootId).catch((err) => {
        log.fail('disconnect', err, { step: 'mark-interrupted-runs' });
      });
      ownerRefresh.stop();
      knownChatsRefresh.stop();
      slashSyncAbort.abort();
      cancelPendingSlashScopeGrants(controls.profile);
      keepalive.stop();
      // Stop meeting timers but stay in the meetings: /reconnect tears the
      // channel down and rebuilds it, and auto-leaving every meeting on a
      // reconnect would be surprising.
      meetingManager?.dispose();
      controls.meeting = undefined;
      pending.cancelAll();
      const [disconnectResult, stopAllResult, ...flushResults] = await Promise.allSettled([
        channel.disconnect(),
        activeRuns.stopAll(),
        sessions.flush(),
        sessionCatalog?.flush(),
        callbackNonceStore?.flush(),
        workspaces.flush(),
        interruptedRuns?.flush(),
      ]);
      await callbackRegistry?.close().catch((err) => {
        log.fail('disconnect', err, { step: 'callback-registry-close' });
      });
      if (stopAllResult.status === 'rejected') {
        log.fail('disconnect', stopAllResult.reason, { step: 'stopAll' });
      }
      for (const [idx, result] of flushResults.entries()) {
        if (result.status === 'rejected') {
          log.fail('disconnect', result.reason, { step: `flush-${idx}` });
        }
      }
      if (disconnectResult.status === 'rejected') {
        throw disconnectResult.reason;
      }
    },
  };
}

function startKnownChatsRefreshTimer(
  channel: LarkChannel,
  controls: Controls,
): { stop(): void } {
  const intervalMs = 30 * 60 * 1000;
  const refresh = async (): Promise<void> => {
    const chats = await fetchKnownChats(channel);
    if (chats.length > 0) {
      controls.knownChats = chats;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), intervalMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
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

/**
 * The SDK (@larksuite/channel >= 0.4.1) normalizes a merge_forward whose
 * sub-messages it could not fetch — after its own retries — to this exact
 * sentinel, rather than the empty `<forwarded_messages/>` it emits for a
 * genuinely empty forward. Distinguishing the two is the whole point of that
 * fix: pre-0.4.1 a transient Feishu 5xx/timeout on `im.v1.message.get` was
 * silently indistinguishable from empty, so the agent saw an empty forward and
 * replied "转发内容是空的，请重新转发一次".
 */
const FORWARD_FETCH_FAILED_CONTENT = '<forwarded_messages status="fetch_failed"/>';

/** True when a message is a merge_forward the SDK failed to fetch (see above). */
function isForwardFetchFailed(msg: NormalizedMessage): boolean {
  return (
    msg.rawContentType === 'merge_forward' &&
    msg.content.trim() === FORWARD_FETCH_FAILED_CONTENT
  );
}

/**
 * Opening a new topic isolates the run as a fresh session. Card-action
 * callbacks always target an existing session via CallbackRegistry, so they
 * must never be treated as a new topic opener even when no threadId exists.
 */
function isOpeningNewGroupTopic(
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

const THREAD_MODE_REPROBE_COOLDOWN_MS = 5 * 60_000;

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

interface OpeningGroupThread {
  runScope: string;
  anchorMessageIds: Set<string>;
  linkedChildScopes: Set<string>;
  discoveredThreadId?: string;
  sessionReset?: boolean;
}

function findMatchingOpeningGroupThread(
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

interface IntakeDeps {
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

type LogThreadModeOverride = (input: {
  chatId: string;
  resolvedMode: ChatMode;
  threadId: string;
}) => void;

async function intakeMessage(deps: IntakeDeps): Promise<void> {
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
  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const resolvedMode = await chatModeCache.resolve(channel, msg.chatId);
  // Feishu delivers a sizable fraction of topic-group message events without a
  // `thread_id` (notably the message that opens a new topic). We route topic
  // replies (`replyInThread`) and isolate per-topic session scope off it, so a
  // missing one makes the reply escape into a brand-new topic AND collapses the
  // scope to the chat level. When getChatMode says this is a topic group but
  // the event dropped `thread_id`, backfill it from the raw message — the same
  // recovery the card-click path uses.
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
  // Carry the (possibly backfilled) threadId on the message so the batched
  // flush — which reads `firstMsg.threadId` for reply routing and topic scope —
  // sees it.
  const emsg: NormalizedMessage = threadId === msg.threadId ? msg : { ...msg, threadId };
  // Some groups are converted into topic groups after creation. In that state
  // getChatMode can lag behind the message event shape, so threadId is the
  // stronger signal for topic-scoped sessions and reply routing.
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
  const scope = chatMode === 'topic' && threadId
    ? `${msg.chatId}:${threadId}`
    : msg.chatId;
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

  // Group-mention policy. p2p is always unrestricted; in groups (regular and
  // topic) we drop messages that don't @bot when the user has opted into the
  // quiet-by-default behavior. A per-chat override (set from /config's group
  // picker) takes priority over the global setting, so one group can respond
  // to everything while others stay @-only (or vice versa). Slash commands are
  // NOT exempt — the user chose strict mode so the group stays uniformly quiet
  // unless mentioned. @全员 is already filtered by SDK
  // (`respondToMentionAll: false`), so any event reaching here is either
  // targeted or undirected chatter.
  if (
    msg.chatType !== 'p2p' &&
    requireMentionForChat(controls.profileConfig, controls.cfg, msg.chatId) &&
    !msg.mentionedBot
  ) {
    log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
    return;
  }

  // A merge_forward whose sub-messages the SDK could not fetch (transient
  // upstream failure, already retried inside @larksuite/channel) arrives as the
  // fetch_failed sentinel. Feeding it to the agent would read as an empty
  // forward, so surface a recoverable hint and skip the run — the user can
  // resend once the upstream recovers.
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

  // Native real-time steering: when a run is already active on this exact
  // scope and the adapter supports steer(), inject non-slash follow-up
  // messages directly into the running turn. Serialize the full per-scope
  // steer preparation + delivery + fallback push so rapid messages (e.g. an
  // attachment download followed by plain text) never reorder, and never jump
  // ahead of messages already queued in `pending`.
  const shouldAttemptSteer =
    getBusyMessageMode(controls.cfg) === 'steer' &&
    !matchedOpening &&
    !isSlashPrefixedMessage(emsg, channel.botIdentity) &&
    Boolean(activeRuns.get(scope)?.run.steer);
  if (shouldAttemptSteer || steerWrites.has(scope)) {
    await enqueueScopeChain(steerWrites, scope, async () => {
      const current =
        getBusyMessageMode(controls.cfg) === 'steer' &&
        !matchedOpening &&
        !isSlashPrefixedMessage(emsg, channel.botIdentity) &&
        !pending.has(scope)
          ? activeRuns.get(scope)
          : undefined;
      if (current && !current.interrupted && current.run.steer) {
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
            latest &&
            latest === current &&
            !latest.interrupted &&
            latest.run.steer &&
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
    return;
  }

  const size = pending.push(scope, emsg);
  log.info('intake', 'queued', { scope, queueSize: size, debounceMs });
}

interface RunBatchDeps {
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  media: MediaCache;
  commandCatalog: CommandCatalogProvider;
  /** Profile state dir, used to locate an isolated Codex home. */
  profileDir?: string;
  batch: QueuedMessage[];
  controls: Controls;
  cotClient: CotClient;
  interruptedRuns?: InterruptedRunStore;
  bootId?: string;
  silentWaitTimings?: { initialMs: number; intervalMs: number };
  workingReactionDeferMs?: number;
  callbackAuth?: CallbackAuth;
  callbackRegistry?: CallbackRegistryStore;
  terminalActionAuth: TerminalActionAuth;
  activePolicyFingerprints: Map<string, string>;
  lastRunModelByScope: Map<string, string>;
  openingGroupThreads: Map<string, Set<OpeningGroupThread>>;
  pending: PendingQueue;
  scope: string;
  mode: ChatMode;
  emptyResumeRetryAttempted?: boolean;
}

async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    executor,
    sessions,
    sessionCatalog,
    workspaces,
    media,
    commandCatalog,
    batch: rawBatch,
    controls,
    cotClient,
    interruptedRuns,
    bootId,
    silentWaitTimings,
    callbackAuth,
    callbackRegistry,
    terminalActionAuth,
    activePolicyFingerprints,
    lastRunModelByScope,
    openingGroupThreads,
    pending,
    scope,
    mode,
  } = deps;
  if (rawBatch.length === 0) return;

  const slashClassification = classifySlashBatch(rawBatch, channel.botIdentity);
  let batch = rawBatch;
  if (slashClassification.kind === 'split-and-slash') {
    batch = slashClassification.currentBatch;
    for (const deferred of slashClassification.deferredMessages) {
      pending.push(scope, deferred);
    }
    log.info('flush', 'slash-batch-split', {
      scope,
      currentSize: batch.length,
      deferredSize: slashClassification.deferredMessages.length,
      command: slashClassification.slash.rawCommand,
    });
  }

  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;
  let runTopic = extractRunTopic(batch);
  const emptyResumeRetryAttempted = deps.emptyResumeRetryAttempted === true;

  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;
  const sendOpts = replySendOpts({
    chatType: firstMsg.chatType,
    chatMode: mode,
    threadId,
    messageId: lastMsg.messageId,
    replyInThreadInGroup: getReplyInThreadInGroup(controls.cfg),
  });

  let resolvedSlash: ResolvedSlashCommand | undefined;
  if (slashClassification.kind !== 'text') {
    const gated = await gateSlashCommand({
      channel,
      chatId,
      sendOpts,
      scope,
      slash: slashClassification.slash,
      mergedArgs: slashClassification.mergedArgs,
      commandCatalog,
      controls,
      workspaces,
      profileDir: deps.profileDir,
    });
    if (gated.blocked) return;
    resolvedSlash = gated.resolved;
  }

  const openingNewGroupTopic = isOpeningNewGroupTopic(batch, sendOpts, threadId);
  const cotMessages = getCotMessages(controls.cfg);
  const cotEnabled = cotMessages !== 'off' && !openingNewGroupTopic;
  if (cotMessages !== 'off' && openingNewGroupTopic) {
    log.info('cot', 'skip-opening-group-topic', { scope, messageId: lastMsg.messageId });
  }
  const agentKind = controls.profileConfig.agentKind;
  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = [
    ...new Set(
      batch
        .map((m) => replyQuoteTargetForMessage(m, mode))
        .filter((id): id is string => Boolean(id) && !batchIds.has(id!)),
    ),
  ];
  const hasExistingTopicSession =
    Boolean(sessions.getRaw(scope)) ||
    Boolean(
      sessionCatalog?.entries().some(
        (entry) =>
          entry.scopeId === scope &&
          entry.status === 'active' &&
          entry.agentId === agentKind,
      ),
    );
  const needsTopicContextFetch = mode === 'topic' && Boolean(threadId) && !hasExistingTopicSession;
  const hasPreCardFetch =
    resourceItems.length > 0 || quoteTargets.length > 0 || needsTopicContextFetch;
  const initialEagerCard = getMessageReplyMode(controls.cfg) === 'card' && agentKind !== 'codex';
  // 无附件/引用且预计立即亮卡时延迟 500ms 再挂「敲键盘」，避免快路径闪一下就撤；
  // 有前置拉取或非立即亮卡模式仍立即挂载，CoT 开启时由 CoT 气泡承担。
  const workingReaction = createWorkingReactionTracker({
    channel,
    messageId: lastMsg.messageId,
    enabled: !(emptyResumeRetryAttempted || cotEnabled || lastMsg.rawContentType === 'reaction'),
    deferMs:
      initialEagerCard && !hasPreCardFetch
        ? (deps.workingReactionDeferMs ?? EAGER_CARD_TYPING_DEFER_MS)
        : 0,
    interruptedRuns,
  });

  try {
  const attachments = await media.resolve(resourceItems, controls.profileConfig.attachments);
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
    for (const attachment of attachments) {
      log.info('attachment', 'decision', {
        decision: attachment.decision,
        kind: attachment.kind,
        hash: attachment.hash,
        size: attachment.size,
        sourceMessageId: attachment.sourceMessageId,
        reason: attachment.rejectionReason,
      });
    }
  }

  // Dropped attachments are never silent. Empty when everything was accepted.
  const attachmentNotice = renderAttachmentNotice(attachments);
  if (attachmentNotice) log.info('attachment', 'notice', { text: attachmentNotice });

  // Collect any reply-quote targets in the batch (deduped above before pre-card reaction gating).
  const quotes: QuotedContext[] = [];
  for (const targetId of quoteTargets) {
    const q = await fetchQuotedContext(channel, targetId);
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  // Topic upstream context. When the bot is pulled into a topic for the FIRST
  // time (no session yet for this scope), the topic's earlier messages — the
  // root question that may never have @-mentioned the bot, plus prior replies —
  // live nowhere the agent can see them. Fetch them so it isn't blind to what
  // the user is pointing at. An already-engaged topic keeps that history in its
  // resumed session, so we skip the fetch there.
  let topicContext: QuotedContext[] = [];
  if (needsTopicContextFetch && threadId) {
    const exclude = new Set([...batchIds, ...quoteTargets]);
    topicContext = await fetchTopicContext(channel, threadId, {
      maxMessages: 40,
      excludeIds: exclude,
    });
    if (topicContext.length > 0) {
      log.info('topic', 'context-fetched', {
        scope,
        threadId,
        count: topicContext.length,
      });
    }
  }

  // Detect a model switch since this scope's last run. When resuming an
  // existing conversation the transcript still claims the old model, so tell
  // the (now-switched) agent its model changed — otherwise it keeps echoing
  // the previously-announced model. Only fires when a prior model was seen
  // for this scope (never on the first run) and the selection actually
  // changed. `requestedModel` (the `--model` value, or undefined for default)
  // is reused below to log requested-vs-actual against the init event.
  // Group replies thread under the triggering message — see replySendOpts.
  // Follow-ups in a topic opened this way get their own scope and pull the
  // thread as context, same as any topic-group conversation.
  const runScope = openingNewGroupTopic ? `${chatId}:opening:${lastMsg.messageId}` : scope;
  const openingEntry: OpeningGroupThread | undefined = openingNewGroupTopic
    ? {
        runScope,
        anchorMessageIds: new Set(batch.map((m) => m.messageId)),
        linkedChildScopes: new Set<string>(),
      }
    : undefined;
  if (openingEntry) {
    let entries = openingGroupThreads.get(chatId);
    if (!entries) {
      entries = new Set<OpeningGroupThread>();
      openingGroupThreads.set(chatId, entries);
    }
    entries.add(openingEntry);
  }
  const releaseOpeningEntry = (): void => {
    if (!openingEntry) return;
    const entries = openingGroupThreads.get(chatId);
    if (entries) {
      entries.delete(openingEntry);
      if (entries.size === 0) openingGroupThreads.delete(chatId);
    }
    for (const childScope of openingEntry.linkedChildScopes) {
      pending.unblock(childScope);
    }
  };

  try {
  const availableModels = resolveAvailableModels(
    agentKind,
    modelCatalogOptions(controls.profileConfig, deps.profileDir),
  );
  const modelPref = controls.profileConfig.preferences.model;
  const modelSelection = normalizeModelSelection(agentKind, modelPref, availableModels);
  const requestedModel = resolveModelArg(agentKind, modelPref, availableModels);
  const prevModel = openingNewGroupTopic ? undefined : lastRunModelByScope.get(scope);
  const modelSwitched = prevModel !== undefined && prevModel !== modelSelection;
  if (!openingNewGroupTopic) {
    lastRunModelByScope.set(scope, modelSelection);
  }
  let attachmentBatch: LandedBatch | undefined;
  try {
    const wsReq = workspaces.cwdFor(scope) ?? controls.profileConfig.workspaces.default ?? '';
    const ws = wsReq ? await resolveWorkingDirectory(wsReq) : undefined;
    if (ws?.ok) {
      attachmentBatch = await landAttachmentBatch(attachments, ws.cwdRealpath, controls.profileConfig.attachments);
      if (attachmentBatch) {
        log.info('attachment', 'batch-landed', {
          dir: attachmentBatch.dir,
          count: attachmentBatch.count,
          linked: attachmentBatch.items.filter((i) => i.linked).length,
        });
      }
    }
  } catch (err) {
    log.warn('attachment', 'batch-failed', { err: String(err) });
    attachmentBatch = undefined;
  }

  const extraInstructions = [
    ...(modelSwitched
      ? [
          `用户刚把本会话使用的模型切换为「${modelLabel(agentKind, modelPref, availableModels)}」。` +
            '之前的对话里可能提到别的模型,请以当前模型为准;若被问到你用的是什么模型,据此回答。',
        ]
      : []),
    ...(attachmentBatch ? batchInstructions(attachmentBatch) : []),
    ...(agentKind === 'codex' ? [CODEX_REPLY_ROUTING_INSTRUCTION] : []),
    ...(agentKind === 'codex' && cotEnabled ? [CODEX_COT_PROGRESS_INSTRUCTION] : []),
  ];

  const builtPrompt = buildPrompt(
    batch,
    attachments,
    quotes,
    topicContext,
    channel.botIdentity,
    extraInstructions.length > 0 ? extraInstructions : undefined,
    agentKind,
    resolvedSlash,
  );
  const { prompt, appendSystemPrompt, skills } = builtPrompt;
  log.info('prompt', 'built', {
    promptChars: prompt.length,
    promptMode: builtPrompt.mode,
    quotes: quotes.length,
    topicContext: topicContext.length,
    ...(modelSwitched ? { modelSwitchedTo: modelSelection } : {}),
  });

  log.info('flush', 'reply-target', {
    scope,
    mode,
    chatId,
    threadId,
    replyTo: sendOpts.replyTo,
    replyInThread: sendOpts.replyInThread === true,
  });

  const accessDecision =
    firstMsg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, firstMsg.senderId)
      : canUseGroup(controls.profileConfig, controls, firstMsg.chatId, firstMsg.senderId);
  const scopeContext: ScopeContext = {
    source: 'im',
    chatId,
    actorId: firstMsg.senderId,
    ...(threadId ? { threadId } : {}),
  };
  const capability = capabilityForProfile(controls.profileConfig);
  const policyAttachments = attachments.map(toPolicyAttachment);
  const preRunCwd = workspaces.cwdFor(scope) ?? controls.profileConfig.workspaces.default ?? '';
  const preRunGitSnapshot = preRunCwd
    ? await captureGitWorkspaceSnapshot(preRunCwd).catch(() => undefined)
    : undefined;
  const flow = await startRunFlow({
    scopeId: runScope,
    workspaceScopeId: scope,
    freshSession: openingNewGroupTopic,
    scope: scopeContext,
    prompt,
    attachments: policyAttachments,
    access: accessDecision,
    capability,
    profileConfig: controls.profileConfig,
    ...(deps.profileDir ? { profileDir: deps.profileDir } : {}),
    sessions,
    sessionCatalog,
    workspaces,
    executor,
    now: Date.now(),
    onSessionReset: async (message) => {
      await channel.send(chatId, { markdown: message }, sendOpts);
    },
    stopGraceMs: getAgentStopGraceMs(controls.cfg),
    ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
    ...(skills && skills.length > 0 ? { skills } : {}),
    observability: {
      profile: controls.profile,
      agent: capability.agentId,
      source: 'im',
      stage: 'submit',
    },
  });
  if (!flow.ok) {
    log.info('run-flow', 'rejected', { scope: runScope, code: flow.rejectReason.code });
    log.warn('policy', 'denied', {
      scope: runScope,
      source: 'im',
      code: flow.rejectReason.code,
    });
    await channel.send(chatId, { markdown: flow.rejectReason.userVisible }, sendOpts);
    return;
  }

  const { execution, cwdRealpath: cwd } = flow;
  activePolicyFingerprints.set(runScope, flow.policy.policyFingerprint);
  const handle = execution.handle;
  const eventStream = execution.subscribe();
  if (flow.resumeFrom) {
    log.info('session', 'resume', { scope: runScope, sessionId: flow.resumeFrom, cwd });
  } else {
    log.info('session', 'fresh', { scope: runScope, cwd });
  }
  let observedSystemEvent: Extract<AgentEvent, { type: 'system' }> | undefined;
  let boundTopic:
    | { threadId: string; scope: string; policy: RunPolicyAllow }
    | undefined;
  const recordSession = (evt: AgentEvent): void => {
    if (evt.type === 'system' && (evt.sessionId || evt.threadId)) {
      observedSystemEvent = evt;
    }
    if (openingNewGroupTopic) {
      if (boundTopic && !openingEntry?.sessionReset) {
        recordRunSessionEvent({
          scopeId: boundTopic.scope,
          sessions,
          sessionCatalog,
          capability,
          policy: boundTopic.policy,
          event: evt,
        });
      }
    } else {
      recordRunSessionEvent({
        scopeId: scope,
        sessions,
        sessionCatalog,
        capability,
        policy: flow.policy,
        event: evt,
      });
    }
    if (evt.type === 'system' && evt.sessionId) {
      log.info('session', 'set', { scope: boundTopic?.scope ?? runScope, sessionId: evt.sessionId });
    }
    // Ground truth for "which model is actually running": claude reports the
    // model it loaded in its init event. Logging requested-vs-actual reveals
    // whether the --model pin took effect or claude silently fell back (e.g.
    // an id this claude build/account doesn't recognize).
    if (evt.type === 'system' && evt.model) {
      log.info('session', 'model', {
        requested: requestedModel ?? 'default',
        actual: evt.model,
      });
    }
    if (evt.type === 'system' && evt.threadId) {
      log.info('session', 'set-thread', { scope: boundTopic?.scope ?? runScope, threadId: evt.threadId });
    }
  };
  const tryBindOpenedTopic = async (
    replyMessageId?: string,
    opts?: { allowAnchorLookup?: boolean },
  ): Promise<void> => {
    if (!openingNewGroupTopic || openingEntry?.sessionReset) return;
    if (boundTopic) {
      if (observedSystemEvent) {
        recordRunSessionEvent({
          scopeId: boundTopic.scope,
          sessions,
          sessionCatalog,
          capability,
          policy: boundTopic.policy,
          event: observedSystemEvent,
        });
      }
      return;
    }
    let resolvedThreadId = openingEntry?.discoveredThreadId;
    if (!resolvedThreadId && replyMessageId) {
      resolvedThreadId = await lookupMessageThreadId(channel, replyMessageId);
    }
    if (!resolvedThreadId && opts?.allowAnchorLookup) {
      resolvedThreadId = await lookupMessageThreadId(channel, lastMsg.messageId);
    }
    if (!resolvedThreadId) return;
    const topicScope = `${chatId}:${resolvedThreadId}`;
    const topicPolicy = evaluateRunPolicy({
      scope: { ...scopeContext, threadId: resolvedThreadId },
      attachments: policyAttachments,
      prompt,
      requestedCwd: cwd,
      cwdRealpath: cwd,
      access: accessDecision,
      capability,
      profileConfig: controls.profileConfig,
      now: Date.now(),
      codexHome: controls.profileConfig.codex?.codexHome,
      inheritCodexHome: controls.profileConfig.codex?.inheritCodexHome,
    });
    if (!topicPolicy.ok) return;
    if (workspaces.cwdFor(chatId) && !workspaces.cwdFor(topicScope)) {
      workspaces.setCwd(topicScope, cwd);
    }
    const groupIdle = sessions.getIdleTimeoutMinutes(chatId);
    if (groupIdle !== undefined && sessions.getIdleTimeoutMinutes(topicScope) === undefined) {
      sessions.setIdleTimeoutMinutes(topicScope, groupIdle);
    }
    lastRunModelByScope.set(topicScope, modelSelection);
    if (observedSystemEvent) {
      recordRunSessionEvent({
        scopeId: topicScope,
        sessions,
        sessionCatalog,
        capability,
        policy: topicPolicy,
        event: observedSystemEvent,
      });
    }
    if (callbackRegistry) {
      await callbackRegistry
        .rebindRunScope(execution.runId, topicScope, topicPolicy.policyFingerprint)
        .catch((err) => {
          log.warn('callback-registry', 'rebind-topic-scope-failed', {
            scope: topicScope,
            runId: execution.runId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
    }
    boundTopic = { threadId: resolvedThreadId, scope: topicScope, policy: topicPolicy };
    if (openingEntry) openingEntry.discoveredThreadId = resolvedThreadId;
    log.info('session', 'topic-bound', {
      fromScope: runScope,
      scope: topicScope,
      threadId: resolvedThreadId,
      ...(observedSystemEvent?.sessionId ? { sessionId: observedSystemEvent.sessionId } : {}),
      ...(observedSystemEvent?.threadId ? { agentThreadId: observedSystemEvent.threadId } : {}),
    });
  };

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  const replyMode = getMessageReplyMode(controls.cfg);
  log.info('flush', 'reply-mode', { mode: replyMode });
  const terminalActionsMode = getTerminalActionsMode(controls.cfg);
  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  const filterForPrefs = (state: RunState): RunState => {
    if (getShowToolCalls(controls.cfg)) return state;
    return { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') };
  };
  const buildCardRenderOptions = (): RunCardRenderOptions => {
    const terminalScope = boundTopic?.scope ?? (openingNewGroupTopic ? chatId : scope);
    return {
      ...(callbackAuth
        ? {
            signCallback: (action: string) =>
              callbackAuth.sign({
                runId: execution.runId,
                scope: runScope,
                chatId,
                operatorOpenId: firstMsg.senderId,
                action,
                policyFingerprint: flow.policy.policyFingerprint,
                ttlMs: 24 * 60 * 60 * 1000,
              }),
          }
        : {}),
      signTerminalAction: (prompt, label) =>
        terminalActionAuth.sign({
          chatId,
          scope: terminalScope,
          prompt,
          ...(label !== undefined ? { label } : {}),
        }),
    };
  };
  let terminalActionDeclaration: TerminalActionDeclaration | undefined;
  let terminalActionDeclarationLoaded = false;
  const loadTerminalActionDeclaration = async (state: RunState): Promise<void> => {
    if (state.terminal !== 'done' || terminalActionDeclarationLoaded) return;
    terminalActionDeclarationLoaded = true;
    try {
      terminalActionDeclaration = await execution.getTerminalActions();
    } catch (err) {
      log.fail('terminal-action', err, { scope, step: 'read-run-declaration' });
      terminalActionDeclaration = { actions: [] };
    }
  };
  let runTopicLoaded = false;
  const loadRunTopic = async (state: RunState): Promise<void> => {
    if (state.terminal === 'running' || runTopicLoaded) return;
    runTopicLoaded = true;
    try {
      runTopic = (await execution.getRunTopic()) ?? runTopic;
    } catch (err) {
      log.fail('run-topic', err, { scope, step: 'read-run-declaration' });
    }
  };
  let gitWrittenFiles: string[] = [];
  let gitWrittenFilesLoaded = false;
  const loadGitWrittenFiles = async (state: RunState): Promise<void> => {
    if (state.terminal === 'running' || gitWrittenFilesLoaded || !preRunGitSnapshot) return;
    gitWrittenFilesLoaded = true;
    try {
      gitWrittenFiles = await diffGitWorkspaceSnapshot(preRunGitSnapshot);
    } catch (err) {
      log.warn('workspace', 'git-change-diff-failed', {
        scope,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const loadTerminalMetadata = async (state: RunState): Promise<void> => {
    await loadTerminalActionDeclaration(state);
    await loadRunTopic(state);
    await loadGitWrittenFiles(state);
  };
  const runTiming: { durationMs?: number } = {};
  const runUsage: { contextUsed?: number; contextWindow?: number } = {};
  const renderOptionsForState = (state: RunState): RunCardRenderOptions => ({
    ...buildCardRenderOptions(),
    ...(runTopic ? { runTopic } : {}),
    terminalActionsMode,
    ...(terminalActionDeclaration ? { terminalActions: terminalActionDeclaration } : {}),
    cwd,
    agentName: resultCardAgentName(controls.profileConfig.agentKind),
    workspaceName: basename(cwd),
    ...(runTiming.durationMs !== undefined ? { durationMs: runTiming.durationMs } : {}),
    ...(runUsage.contextUsed !== undefined && runUsage.contextUsed > 0
      ? {
          contextUsage: {
            used: runUsage.contextUsed,
            ...(runUsage.contextWindow !== undefined && runUsage.contextWindow > 0
              ? { limit: runUsage.contextWindow }
              : {}),
          },
        }
      : {}),
    writtenFiles: mergeWrittenFiles(writtenFilesFromState(state), gitWrittenFiles, cwd),
    showToolDetails: getShowToolCalls(controls.cfg),
    ...(getShowToolCalls(controls.cfg) ? { firstToolError: firstToolErrorFromState(state) } : {}),
  });

  const canRetryEmptyResumedRun = (state: RunState): boolean => !(
    emptyResumeRetryAttempted ||
    capability.agentId !== 'claude' ||
    !flow.resumeFrom ||
    state.terminal !== 'done' ||
    state.finalText?.trim() ||
    state.blocks.length > 0 ||
    state.reasoning.content.trim()
  );
  const retryEmptyResumedRun = async (
    state: RunState,
    beforeRetry?: () => Promise<void>,
  ): Promise<boolean> => {
    if (!canRetryEmptyResumedRun(state)) {
      return false;
    }
    log.warn('run', 'empty-resume-retry', { scope });
    try {
      // Claude may finish a resumed turn while settling work left open by /stop.
      const exited = await execution.run.waitForExit(2500);
      if (!exited) await execution.stop();
    } catch (err) {
      log.warn('run', 'empty-resume-retry-wait-failed', {
        scope,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    await beforeRetry?.();
    await runAgentBatch({ ...deps, emptyResumeRetryAttempted: true });
    return true;
  };

  if (interruptedRuns && bootId) {
    const nowMs = Date.now();
    interruptedRuns.beginRun({
      runId: execution.runId,
      bootId,
      chatId,
      originMessageId: lastMsg.messageId,
      ...(sendOpts.replyInThread ? { replyInThread: true } : {}),
      ...(runTopic ? { runTopic } : {}),
      workspaceName: basename(cwd),
      agentName: resultCardAgentName(controls.profileConfig.agentKind),
      startedAt: nowMs,
      updatedAt: nowMs,
      status: 'running',
    });
    workingReaction.attachRun(execution.runId);
  }

  try {
    if (cotEnabled) {
      const cotPublisher = new CotPublisher({
        client: cotClient,
        chatId,
        // The CoT bubble follows this origin message's thread. In a topic the
        // triggering message is itself in-topic, so the bubble lands in the
        // topic; message_cot has no thread_id receive type, so origin is the
        // only lever we have (see CotClient.create).
        originMessageId: lastMsg.messageId,
        runId: execution.runId,
        scope,
        inputPreview: lastMsg.content,
      });
      await cotPublisher.start();
      if (!cotPublisher.disabled) {
        if (cotPublisher.ref) {
          interruptedRuns?.updateRun(execution.runId, { cot: cotPublisher.ref });
        }
        const cotDone = consumeCotEvents(execution.subscribe(), cotPublisher, {
          detail: cotMessages,
        });
        const finalState = await processAgentStream(
          handle,
          eventStream,
          scope,
          idleTimeoutMs,
          recordSession,
          async () => {},
          runTiming,
          { suppressIntermediateText: agentKind === 'codex', runUsage },
        );
        await loadTerminalMetadata(finalState);
        await cotDone;
        if (cotPublisher.degradedReason) {
          await sendCotDegradedNotice({
            channel,
            chatId,
            scope,
            sendOpts,
            reason: cotPublisher.degradedReason,
          });
        }
        if (await retryEmptyResumedRun(finalState)) return;
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: cotResultState(finalState),
          replyMode,
          forceCard: replyMode !== 'text',
          sendOpts,
          cardRenderOptions: renderOptionsForState(finalState),
        });
        return;
      }
      log.warn('cot', 'fallback-existing-reply', { reason: 'create-disabled' });
    }

    if (replyMode === 'card') {
      const eagerCardStream = agentKind !== 'codex';
      let latestState: RunState = initialState;
      let producerStarted = false;
      let progressStreamFailed = false;
      let cardStreamPatchFailed = false;
      let retriedEmptyResume = false;
      const initialCard = renderCard(initialState, renderOptionsForState(initialState));
      let lastCardJson: string | undefined = JSON.stringify(initialCard);
      let terminalCardOverflowChunks: string[] = [];
      let cardCtrl:
        | { update(next: object | ((current: object) => object)): Promise<void> }
        | undefined;
      const pushProgressCard = async (
        ctrl: { update(next: object | ((current: object) => object)): Promise<void> },
        state: RunState,
      ): Promise<void> => {
        const baseProjected = filterForPrefs(state);
        const projected = eagerCardStream ? withMissingFinalTextBlock(baseProjected) : baseProjected;
        const options = renderOptionsForState(state);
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
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            card: {
              initial: initialCard,
              producer: async (ctrl) => {
                producerStarted = true;
                if (progress.abandoned()) return;
                workingReaction.clear();
                cardCtrl = ctrl;
                if (ctrl.messageId) {
                  interruptedRuns?.updateRun(execution.runId, { cardMessageId: ctrl.messageId });
                }
                await pushProgressCard(ctrl, latestState);
                await renderDone;
              },
            },
          },
          sendOpts,
        ).catch((err) => {
          progressStreamFailed = true;
          throw err;
        }),
      );
      const waitStartMs = Date.now();
      const silentInitialMs = silentWaitTimings?.initialMs ?? 10_000;
      const silentIntervalMs = silentWaitTimings?.intervalMs ?? 10_000;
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
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          const projected = filterForPrefs(state);
          if (
            projected.terminal !== 'running' ||
            projected.blocks.length > 0 ||
            projected.reasoning.content.trim().length > 0
          ) {
            stopSilentWait();
          }
          await loadTerminalMetadata(state);
          latestState = state;
          if (!eagerCardStream && shouldOpenProgressStream(projected, 'card')) progress.ensureOpen();
          if (cardCtrl) {
            await pushProgressCard(cardCtrl, state);
          }
        },
        runTiming,
        { suppressIntermediateText: agentKind === 'codex', runUsage },
      );
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async (state) => {
            if (await retryEmptyResumedRun(state)) {
              retriedEmptyResume = true;
              return;
            }
            if (!eagerCardStream) return;
            const sentMsgId = await sendFinalReply({
              channel,
              chatId,
              scope,
              state: withMissingFinalTextBlock(filterForPrefs(state)),
              replyMode,
              sendOpts,
              cardRenderOptions: renderOptionsForState(state),
            });
            await tryBindOpenedTopic(sentMsgId);
          },
        });
      } catch (err) {
        if (eagerCardStream) throw err;
        progressStreamFailed = true;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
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
        log.warn('stream', 'card-stream-failed', { scope });
      }
      if (
        eagerCardStream &&
        canRetryEmptyResumedRun(latestState) &&
        (await retryEmptyResumedRun(latestState, async () => {
          if (progress.opened() && !progress.abandoned() && !progressStreamFailed) {
            await recallStreamedMessage(channel, streamResult, scope);
          }
        }))
      ) {
        return;
      }
      if (openingNewGroupTopic && progress.opened() && !progress.abandoned() && !progressStreamFailed) {
        await tryBindOpenedTopic(extractStreamMessageId(streamResult));
      }
      if (eagerCardStream) {
        recallAbandonedProgressStream(channel, progress, scope);
        if (cardStreamPatchFailed) {
          const sentMsgId = await sendFinalReply({
            channel,
            chatId,
            scope,
            state: withMissingFinalTextBlock(filterForPrefs(latestState)),
            replyMode,
            sendOpts,
            cardRenderOptions: renderOptionsForState(latestState),
          });
          await tryBindOpenedTopic(sentMsgId);
        } else if (progress.opened() && !progress.abandoned() && !progressStreamFailed) {
          await sendMarkdownChunks(channel, chatId, terminalCardOverflowChunks, {
            scope,
            replyMode,
            sendOpts,
          });
        }
      } else {
        await recallIfEmptyStreamedReply(channel, progress, filterForPrefs(latestState), scope);
        if (
          progressStreamFailed ||
          !progress.opened() ||
          progress.abandoned() ||
          latestState.finalText?.trim()
        ) {
          const sentMsgId = await sendFinalReply({
            channel,
            chatId,
            scope,
            state: finalResultCardState(progress, latestState, progressStreamFailed),
            replyMode,
            sendOpts,
            cardRenderOptions: renderOptionsForState(latestState),
          });
          await tryBindOpenedTopic(sentMsgId);
        }
      }
    } else if (replyMode === 'markdown') {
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
        const projected = withMissingFinalTextBlock(filterForPrefs(state));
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
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            markdown: async (ctrl) => {
              producerStarted = true;
              if (progress.abandoned()) return;
              workingReaction.clear();
              markdownCtrl = ctrl;
              await pushProgressMarkdown(ctrl, latestState);
              await renderDone;
            },
          },
          sendOpts,
        ).catch((err) => {
          progressStreamFailed = true;
          throw err;
        }),
      );
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          await loadTerminalMetadata(state);
          latestState = state;
          if (shouldOpenProgressStream(filterForPrefs(state), 'markdown')) progress.ensureOpen();
          if (markdownCtrl) {
            await pushProgressMarkdown(markdownCtrl, state);
          }
        },
        runTiming,
        { suppressIntermediateText: agentKind === 'codex', runUsage },
      );
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async () => {},
        });
      } catch (err) {
        progressStreamFailed = true;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
      }
      const streamResult =
        progress.opened() && !progress.abandoned() && !progressStreamFailed
          ? await progress.settled.catch(() => undefined)
          : undefined;
      if (isStreamResultFailed(streamResult)) {
        progressStreamFailed = true;
        log.warn('stream', 'markdown-stream-failed', { scope });
      }
      if (openingNewGroupTopic && progress.opened() && !progress.abandoned() && !progressStreamFailed) {
        await tryBindOpenedTopic(extractStreamMessageId(streamResult));
      }
      const filteredFinalState = filterForPrefs(latestState);
      const finalMarkdownState = withMissingFinalTextBlock(filteredFinalState);
      await recallIfEmptyStreamedReply(channel, progress, finalMarkdownState, scope);
      if (await retryEmptyResumedRun(latestState)) return;
      const streamSurvived =
        progress.opened() &&
        !progress.abandoned() &&
        !progressStreamFailed &&
        renderText(finalMarkdownState).trim() !== '';
      if (streamSurvived) {
        await sendMarkdownChunks(channel, chatId, terminalOverflowChunks, {
          scope,
          replyMode,
          sendOpts,
        });
      } else {
        const sentMsgId = await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalPlainReplyState(filteredFinalState, controls.profileConfig.agentKind),
          replyMode,
          forceCard: false,
          sendOpts,
          cardRenderOptions: renderOptionsForState(latestState),
        });
        await tryBindOpenedTopic(sentMsgId);
      }
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      const finalState = await processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async () => {},
        runTiming,
        { suppressIntermediateText: agentKind === 'codex', runUsage },
      );
      await loadTerminalMetadata(finalState);
      if (await retryEmptyResumedRun(finalState)) return;
      const sentMsgId = await sendFinalReply({
        channel,
        chatId,
        scope,
        state: finalPlainReplyState(filterForPrefs(finalState), controls.profileConfig.agentKind),
        replyMode,
        sendOpts,
        cardRenderOptions: renderOptionsForState(finalState),
      });
      await tryBindOpenedTopic(sentMsgId);
    }
  } catch (err) {
    log.fail('stream', err);
  } finally {
    if (openingNewGroupTopic && !boundTopic && !openingEntry?.sessionReset) {
      await tryBindOpenedTopic(undefined, { allowAnchorLookup: true }).catch((err) => {
        log.warn('session', 'topic-bind-finally-failed', {
          scope: runScope,
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
    activePolicyFingerprints.delete(runScope);
    void interruptedRuns?.clearRun(execution.runId).catch((err) => {
      log.warn('interrupted-runs', 'clear-failed', {
        runId: execution.runId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }
  } finally {
    releaseOpeningEntry();
  }
  } finally {
    workingReaction.clear();
  }
}

interface LazyProgressStream {
  /**
   * Mirrors the underlying `channel.stream(...)` promise, and stays pending
   * forever while no stream has been opened — so callers can race it against
   * the render loop exactly as if the stream had been created up front.
   */
  readonly settled: Promise<unknown>;
  opened(): boolean;
  ensureOpen(): void;
  /**
   * True once the reply went out without this stream. A producer that starts
   * after that must render nothing, or the user gets the same answer twice.
   */
  abandoned(): boolean;
  abandon(): void;
}

/**
 * Wrap a progress stream so the user-visible message is only created once the
 * run has something worth showing (see `shouldOpenProgressStream`).
 *
 * The SDK starts a stream eagerly: `channel.stream(...)` sends a card before
 * the producer runs, and finishes it with a "(no content)" placeholder when the
 * producer never supplied any text. A Codex round that only produces a final
 * answer (delivered separately by `sendFinalReply`) used to hit exactly that:
 * an empty card sat in the chat for seconds until `recall-empty` cleaned it up.
 */
function createLazyProgressStream(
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
 * Is there anything in this state that will still be on screen when the run
 * ends? Footer status lines ("正在思考…") don't count: the terminal event drops
 * them, so a stream opened for a footer alone can still finish empty — which is
 * the placeholder-then-recall churn we're avoiding.
 *
 * Terminal states don't count either. By then the stream has nothing left to
 * stream, and whatever the run produced goes out as a normal reply
 * (`sendFinalReply`, or the stream fallback) instead of a card that would be
 * created only to be finished a moment later.
 *
 * `state` must already be `filterForPrefs`-projected, and emptiness is measured
 * with `renderText` in both reply modes so it matches the rule
 * `recallIfEmptyStreamedReply` applies: a stream we open is one that survives.
 * Card mode also opens on running reasoning so the collapsed thinking panel is
 * visible mid-run (and recalled/removed once the run reaches a terminal state).
 */
function shouldOpenProgressStream(state: RunState, mode: 'card' | 'markdown'): boolean {
  if (state.terminal !== 'running') return false;
  if (mode === 'card' && state.reasoning.content.trim() !== '') return true;
  return renderText({ ...state, footer: null }).trim() !== '';
}

function finalResultCardState(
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

function finalPlainReplyState(state: RunState, agentKind: string): RunState {
  return agentKind === 'codex' || state.finalText?.trim()
    ? finalAnswerOnlyState(state)
    : state;
}

function withMissingFinalTextBlock(state: RunState): RunState {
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

function recallAbandonedProgressStream(
  channel: LarkChannel,
  progress: LazyProgressStream,
  scope: string,
): boolean {
  if (!progress.opened() || !progress.abandoned()) return false;
  // An abandoned stream renders nothing, so whatever message it eventually
  // posts is empty by construction. It is still in flight (that is why we gave
  // up on it), so clean up in the background instead of blocking the run on it.
  void progress.settled.then(
    (result) => recallStreamedMessage(channel, result, scope),
    () => {},
  );
  return true;
}

/**
 * Backstop for a progress stream that was opened on real content and still
 * ended up empty — e.g. `/config` hiding tool calls mid-run, which retroactively
 * empties a tool-only render. The SDK fills such a card with its "(no content)"
 * placeholder, so recall it instead of leaving noise in the chat.
 *
 * `finalState` must already be `filterForPrefs`-projected (what the user sees).
 */
async function recallIfEmptyStreamedReply(
  channel: LarkChannel,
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

async function recallStreamedMessage(
  channel: LarkChannel,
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

function extractStreamMessageId(streamResult: unknown): string | undefined {
  const receipt = streamResult as { messageId?: unknown } | undefined;
  return typeof receipt?.messageId === 'string' && receipt.messageId.trim()
    ? receipt.messageId
    : undefined;
}

function isStreamResultFailed(streamResult: unknown): boolean {
  return (streamResult as { failed?: unknown } | undefined)?.failed === true;
}

async function sendFinalReply(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  state: RunState;
  replyMode: ReturnType<typeof getMessageReplyMode>;
  forceCard?: boolean;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: RunCardRenderOptions;
}): Promise<string | undefined> {
  const body = renderText(input.state);

  // 纯文字没有正文时跳过；结果卡仍需保留状态与统计。
  if (!body.trim() && input.replyMode !== 'card' && !input.forceCard) {
    log.info('outbound', 'skip-empty', { scope: input.scope, mode: input.replyMode });
    return undefined;
  }

  if (input.replyMode === 'card' || input.forceCard) {
    const { card, overflowChunks } = renderCardWithOverflow(input.state, input.cardRenderOptions);
    const result = await input.channel.send(
      input.chatId,
      { card },
      input.sendOpts,
    );
    requireMessageReceipt(result, 'card');
    log.info('outbound', 'sent', outboundLogFields(input, 'card', body, result));
    await sendMarkdownChunks(input.channel, input.chatId, overflowChunks, input);
    return result.messageId;
  } else if (input.replyMode === 'markdown') {
    if (body.trim()) {
      const result = await input.channel.send(
        input.chatId,
        { markdown: body },
        input.sendOpts,
      );
      requireMessageReceipt(result, 'markdown');
      log.info('outbound', 'sent', outboundLogFields(input, 'markdown', body, result));
      return result.messageId;
    }
  } else if (body.trim()) {
    const result = await input.channel.send(
      input.chatId,
      { markdown: body },
      input.sendOpts,
    );
    requireMessageReceipt(result, 'text');
    log.info('outbound', 'sent', outboundLogFields(input, 'text', body, result));
    return result.messageId;
  }
  return undefined;
}

function cotResultState(state: RunState): RunState {
  const answerState = finalAnswerOnlyState(state);
  return state.finalText?.trim() ? answerState : { ...answerState, blocks: [] };
}

function requireMessageReceipt(result: { messageId?: string }, type: string): void {
  if (!result.messageId?.trim()) {
    throw new Error(`final ${type} reply missing message receipt`);
  }
}

async function sendMarkdownChunks(
  channel: LarkChannel,
  chatId: string,
  chunks: readonly string[],
  meta: {
    scope?: string;
    replyMode: ReturnType<typeof getMessageReplyMode>;
    sendOpts: { replyTo: string; replyInThread?: boolean };
  },
): Promise<void> {
  for (const chunk of chunks) {
    const result = await channel.send(chatId, { markdown: chunk }, meta.sendOpts);
    requireMessageReceipt(result, 'markdown');
    log.info('outbound', 'sent', outboundLogFields(meta, 'markdown', chunk, result));
  }
}

async function sendCotDegradedNotice(input: {
  channel: LarkChannel;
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

function outboundLogFields(
  input: {
    scope?: string;
    replyMode: ReturnType<typeof getMessageReplyMode>;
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

/**
 * Drive the agent's event stream into a stateful RunState, calling `flush`
 * on every state transition. Used by both card and markdown reply modes —
 * the only difference between the two is what `flush` does with the state.
 */
async function processAgentStream(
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

  // Idle watchdog: claude going silent for `idleTimeoutMs` is treated as
  // "presumed hung", we stop() and surface a timeout marker on the card.
  //
  // BUT — claude can legitimately be silent for a long time when it's
  // waiting on a long-running tool call (e.g. `lark-cli` printing an
  // OAuth URL and blocking until the user clicks authorize). In that
  // case there's no event stream activity from claude itself, only the
  // tool subprocess running. We track which tool_use ids haven't matched
  // a tool_result yet, and pause the watchdog whenever the set is
  // non-empty.
  //
  // The watchdog re-arms when:
  //  - a tool_result drains the in-flight set to zero, OR
  //  - any non-tool event arrives while the set is empty.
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
      void handle.run.stop().catch(() => {
        /* stop errors are non-fatal */
      });
    }, idleTimeoutMs);
  };
  armOrPauseIdle();

  try {
    for await (const evt of events) {
      if (handle.interrupted) break;

      // Track tool flight before re-arming the idle timer so the arm step
      // sees the correct set size. tool_use opens a window; tool_result
      // closes it. Other event types are bookkept after the if/else.
      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', {
          tool: evt.name,
          inFlight: inFlightTools.size,
        });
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
        const {
          costUsd,
          inputTokens,
          outputTokens,
          lastRequestContextTokens,
          contextWindowTokens,
        } = evt;
        if (options.runUsage) {
          if (lastRequestContextTokens !== undefined && lastRequestContextTokens > 0) {
            options.runUsage.contextUsed = lastRequestContextTokens;
          }
          if (contextWindowTokens !== undefined && contextWindowTokens > 0) {
            options.runUsage.contextWindow = contextWindowTokens;
          }
        }
        const contextUsed = options.runUsage?.contextUsed ?? lastRequestContextTokens;
        const contextWindow = options.runUsage?.contextWindow ?? contextWindowTokens;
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
      // Stop iterating as soon as we have a terminal state. Some claude
      // versions don't close stdout immediately after the result event, which
      // would leave the for-await waiting forever otherwise.
      if (state.terminal !== 'running') break;
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  // If state already reached a terminal event (done/error/etc.) before the
  // watchdog or interrupt could land, don't clobber it — that real terminal
  // wins. This avoids "claude finished but flush was slow → timer fired
  // mid-flush → user sees 'idle_timeout' on a successful run".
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

async function awaitRenderAwareStream(input: {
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

  // Nothing durable ever showed up, so no progress message was opened at all
  // (the common Codex final-only round). Whatever the run ended with still has
  // to reach the user as a standalone reply.
  if (!input.progress.opened()) {
    log.info('outbound', 'progress-stream-skipped', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  // The run ended before the stream did. Opening a card costs two API round
  // trips, so give the stream a grace window rather than replying immediately
  // — an immediate fallback would post the same answer twice once the stream
  // catches up.
  const graceMs = streamTerminalGraceMs();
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
    // Never return silently here: the stream may be stuck in a network call
    // and the user would be left with a half-rendered card and no answer.
    // Abandon it so a producer that has not started yet renders nothing, send
    // the final state as a normal reply, and recall the abandoned message if
    // it ever settles (an in-flight update may still land before that).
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
    // A failed progress stream must not swallow the answer. Abandon whatever
    // the stream may still render and deliver the terminal state normally.
    log.fail('stream', terminal.err, { mode: input.mode, step: 'stream' });
    input.progress.abandon();
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  if (!input.producerStarted() && !isStreamResultFailed(terminal.value)) {
    await runFallbackReply(input.mode, first.state, input.fallback);
  }
}

function createWorkingReactionTracker(input: {
  channel: LarkChannel;
  messageId: string;
  enabled: boolean;
  deferMs?: number;
  interruptedRuns?: InterruptedRunStore;
}): { attachRun(runId: string): void; clear(): void } {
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
    const promise = addWorkingReaction(input.channel, input.messageId);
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

function scheduleWorkingReactionCleanup(
  channel: LarkChannel,
  messageId: string,
  reactionPromise: Promise<string | undefined> | undefined,
): void {
  if (!reactionPromise) return;

  void (async () => {
    const reactionResult = reactionPromise.then(
      (reactionId) => ({ ok: true as const, reactionId }),
      (err) => ({ ok: false as const, err }),
    );
    const settled = await Promise.race([
      reactionResult,
      delay(REACTION_CLEANUP_GRACE_MS).then(() => undefined),
    ]);

    if (!settled) {
      log.warn('reaction', 'cleanup-deferred', {
        messageId,
        graceMs: REACTION_CLEANUP_GRACE_MS,
      });
      void reactionResult.then((result) => {
        if (!result.ok || !result.reactionId) return;
        void removeReaction(channel, messageId, result.reactionId);
      });
      return;
    }

    if (!settled.ok || !settled.reactionId) return;
    await removeReaction(channel, messageId, settled.reactionId);
  })();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueScopeChain<T>(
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

export interface ResolvedSlashCommand {
  canonicalName: string;
  args: string;
  separator: string;
  skillPath?: string;
  degradedFallback?: boolean;
}

/**
 * Resolve and gate Agent slash commands after debouncing so preceding
 * attachments in the same window are never orphaned and unknown commands
 * stop at 0 tokens before downloading media or fetching quotes.
 */
async function gateSlashCommand(input: {
  channel: LarkChannel;
  chatId: string;
  sendOpts: ReturnType<typeof replySendOpts>;
  scope: string;
  slash: { rawCommand: string; name: string; separator: string };
  mergedArgs: string;
  commandCatalog: CommandCatalogProvider;
  controls: Controls;
  workspaces: WorkspaceStore;
  profileDir?: string;
}): Promise<{ blocked: true } | { blocked: false; resolved?: ResolvedSlashCommand }> {
  const { channel, chatId, sendOpts, scope, slash, mergedArgs, commandCatalog, controls, workspaces, profileDir } = input;
  const blockedMsg = checkBlockedCliCommand(slash.name);
  if (blockedMsg) {
    log.info('slash', 'blocked-cli-command', { scope, command: slash.rawCommand });
    await channel.send(chatId, { markdown: blockedMsg }, sendOpts);
    return { blocked: true };
  }
  const agentKind = controls.profileConfig.agentKind;
  const wsReq = workspaces.cwdFor(scope) ?? controls.profileConfig.workspaces.default ?? '';
  const ws = wsReq ? await resolveWorkingDirectory(wsReq) : undefined;
  // Do NOT fall back to degraded passthrough when workspace itself is invalid;
  // let startRunFlow surface the workspace error at 0 tokens.
  if (!ws?.ok) {
    return { blocked: false };
  }
  const lookup = await commandCatalog.resolveCommand({
    agentKind,
    cwd: ws.cwdRealpath,
    commandName: slash.name,
    ...(agentKind === 'codex' && controls.profileConfig.codex?.binaryPath
      ? { binaryPath: controls.profileConfig.codex.binaryPath }
      : {}),
    ...(agentKind === 'antigravity' && controls.profileConfig.antigravity?.binaryPath
      ? { binaryPath: controls.profileConfig.antigravity.binaryPath }
      : {}),
    ...(controls.profileConfig.codex?.codexHome
      ? { codexHome: controls.profileConfig.codex.codexHome }
      : {}),
    ...(controls.profileConfig.codex?.inheritCodexHome !== undefined
      ? { inheritCodexHome: controls.profileConfig.codex.inheritCodexHome }
      : {}),
    ...(profileDir ? { profileStateDir: profileDir } : {}),
  });
  if (lookup.status === 'disabled') {
    log.info('slash', 'disabled-skill', { scope, command: slash.rawCommand });
    const agentLabel =
      agentKind === 'codex' ? 'Codex' : agentKind === 'antigravity' ? 'Antigravity' : 'Claude';
    await channel.send(
      chatId,
      { markdown: `技能 \`/${lookup.canonicalName}\` 当前在 ${agentLabel} 中已禁用，未执行。` },
      sendOpts,
    );
    return { blocked: true };
  }
  if (lookup.status === 'unknown') {
    log.info('slash', 'unknown-command', { scope, command: slash.rawCommand, agentKind });
    await channel.send(
      chatId,
      { markdown: `未找到命令或技能 \`/${slash.name}\`。\n\n查看 Bridge 内建命令请发送 \`/help\`。` },
      sendOpts,
    );
    return { blocked: true };
  }
  if (lookup.status === 'found') {
    return {
      blocked: false,
      resolved: {
        canonicalName: lookup.canonicalName,
        args: mergedArgs,
        separator: slash.separator,
        ...(lookup.entry.path ? { skillPath: lookup.entry.path } : {}),
      },
    };
  }
  log.warn('command-catalog', 'probe-unavailable-fallback', {
    scope,
    agentKind,
    command: slash.rawCommand,
    error: lookup.error,
  });
  return {
    blocked: false,
    resolved: {
      canonicalName: slash.name,
      args: mergedArgs,
      separator: slash.separator,
      degradedFallback: true,
    },
  };
}

export function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  topicContext: QuotedContext[] = [],
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
  agentKind?: AgentKind,
  resolvedSlash?: ResolvedSlashCommand,
): AgentPromptBundle {
  const first = batch[0];
  if (!first) return { mode: 'text', prompt: '' };

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // When the debounce window merged messages (possibly from several senders —
  // common in bot-at-bot group chats), annotate each segment with its sender
  // so the agent can tell who said what. Single-message batches stay verbatim.
  const annotate = batch.length > 1;
  const texts = batch
    .map((m) => {
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return annotate ? `${senderAnnotation(m)} ${text}` : text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : attachments.length > 0
        ? '请看下面的附件。'
        : quotes.length > 0
          ? '用户仅 @ 了你，请根据其引用的消息识别并处理请求；不要将此视为普通 ping。'
          : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  const senderType = senderTypeOf(first);
  const mentions = mergeMentions(batch);

  const context = {
    chatId: first.chatId,
    chatType: first.chatType,
    senderId: first.senderId,
    ...(first.senderName ? { senderName: first.senderName } : {}),
    ...(senderType ? { senderType } : {}),
    ...(botIdentity?.openId ? { botOpenId: botIdentity.openId } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(first.threadId ? { threadId: first.threadId } : {}),
    messageIds: batch.map((m) => m.messageId),
    source: 'im' as const,
  };
  const instructions =
    extraInstructions && extraInstructions.length > 0
      ? [...BRIDGE_AGENT_INSTRUCTIONS, ...extraInstructions]
      : BRIDGE_AGENT_INSTRUCTIONS;

  const effectiveSlash =
    resolvedSlash ?? resolveImplicitSlash(batch, botIdentity, agentKind);
  if (effectiveSlash) {
    if (agentKind === 'claude') {
      return buildSlashCommandPrompt({
        command: formatSlashCommandText(
          effectiveSlash.canonicalName,
          effectiveSlash.args,
          effectiveSlash.separator,
        ),
        context,
        instructions,
        topicContext: topicContext.map(toPromptTopicMessage),
        quotedMessages: quotes.map(toPromptQuote),
        attachments: attachments.map(toPromptAttachment),
      });
    }
    if (agentKind === 'antigravity') {
      return {
        mode: 'slash-command',
        prompt: formatSlashCommandText(
          effectiveSlash.canonicalName,
          effectiveSlash.args,
          effectiveSlash.separator,
        ),
        appendSystemPrompt: buildAntigravitySlashDelta({
          context,
          extraInstructions,
          topicContext: topicContext.map(toPromptTopicMessage),
          quotedMessages: quotes.map(toPromptQuote),
          attachments: attachments.map(toPromptAttachment),
        }),
      };
    }
    if (agentKind === 'codex') {
      const codexUserInput = formatCodexSkillUserText(
        effectiveSlash.canonicalName,
        effectiveSlash.args,
        effectiveSlash.separator,
      );
      return {
        mode: 'slash-command',
        prompt: buildAgentPrompt({
          context,
          instructions,
          userInput: codexUserInput,
          ...(topicContext.length > 0 ? { topicContext: topicContext.map(toPromptTopicMessage) } : {}),
          quotedMessages: quotes.map(toPromptQuote),
          interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
          attachments: attachments.map(toPromptAttachment),
        }),
        ...(effectiveSlash.skillPath
          ? { skills: [{ name: effectiveSlash.canonicalName, path: effectiveSlash.skillPath }] }
          : {}),
      };
    }
  }

  return {
    mode: 'text',
    prompt: buildAgentPrompt({
      context,
      instructions,
      userInput: userPart,
      ...(topicContext.length > 0 ? { topicContext: topicContext.map(toPromptTopicMessage) } : {}),
      quotedMessages: quotes.map(toPromptQuote),
      interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
      attachments: attachments.map(toPromptAttachment),
    }),
  };
}

function resolveImplicitSlash(
  batch: NormalizedMessage[],
  botIdentity: { openId?: string; name?: string } | undefined,
  agentKind?: AgentKind,
): ResolvedSlashCommand | undefined {
  if (agentKind !== 'claude' && agentKind !== 'antigravity') return undefined;
  const classified = classifySlashBatch(batch, botIdentity);
  if (classified.kind !== 'slash') return undefined;
  return {
    canonicalName: classified.slash.name,
    args: classified.mergedArgs,
    separator: classified.slash.separator,
  };
}

function senderAnnotation(msg: NormalizedMessage): string {
  const name = msg.senderName ?? msg.senderId;
  const type = senderTypeOf(msg);
  return type ? `[${name} (${type})]:` : `[${name}]:`;
}

function mergeMentions(batch: NormalizedMessage[]): BridgePromptMention[] {
  const seen = new Set<string>();
  const out: BridgePromptMention[] = [];
  for (const msg of batch) {
    for (const mention of msg.mentions ?? []) {
      const dedupeKey = mention.openId ?? `${mention.name ?? ''}:${mention.key}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        ...(mention.isBot !== undefined ? { isBot: mention.isBot } : {}),
      });
    }
  }
  return out;
}

function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // Feishu topic messages use root_id/parent_id as the topic root anchor even
  // for ordinary in-topic messages. Treat that as structure, not a quote.
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

function toPromptQuote(q: QuotedContext): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptTopicMessage(q: QuotedContext): BridgePromptTopicMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: parseJsonOrRaw(rawContent),
  };
}

function parseJsonOrRaw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

function resultCardAgentName(agentKind: AgentKind): string {
  switch (agentKind) {
    case 'claude':
      return '🤖 Claude Code';
    case 'codex':
      return '🤖 Codex';
    case 'antigravity':
      return '🤖 Antigravity';
  }
}
