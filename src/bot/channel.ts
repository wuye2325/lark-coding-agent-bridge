import type { LarkChannel, LarkChannelOptions } from '@larksuite/channel';
import { createLarkChannel } from '@larksuite/channel';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { capabilityForProfile } from '../agent/capability';
import { modelLabel, normalizeModelSelection, resolveModelArg } from '../agent/models';
import { modelCatalogOptions, resolveAvailableModels } from '../agent/claude-models';
import { defaultCommandCatalog, type CommandCatalogProvider } from '../agent/command-catalog';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import { handleCardAction } from '../card/dispatcher';
import { CallbackAuth } from '../card/callback-auth';
import { CallbackNonceStore } from '../card/callback-store';
import { CallbackRegistryStore } from '../card/callback-registry';
import { TerminalActionAuth } from '../card/terminal-action-auth';
import type { TerminalActionDeclaration } from '../card/terminal-actions';
import {
  firstToolErrorFromState,
  writtenFilesFromState,
  type RunCardRenderOptions,
} from '../card/run-renderer';
import type { RunState } from '../card/run-state';
import { STREAM_MAX_ELEMENT_CHARS } from '../card/text-renderer';
import {
  BUILTIN_COMMAND_NAMES,
  cancelPendingSlashScopeGrants,
  type Controls,
} from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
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
import { MediaCache } from '../media/cache';
import { toPolicyAttachment } from '../media/attachment';
import { canUseDm, canUseGroup } from '../policy/access';
import { resolveWorkingDirectory } from '../policy/workspace';
import {
  batchInstructions,
  landAttachmentBatch,
  renderAttachmentNotice,
  type LandedBatch,
} from '../media/batch';
import { MeetingManager } from '../meeting/manager';
import type { VcRequestClient } from '../meeting/api';
import { attachMeetingAgent, summarizeEndedMeeting } from '../meeting/orchestrator';
import type { ScopeContext } from '../policy/run-policy';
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
import { ActiveRuns } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { InterruptedRunStore, recoverInterruptedRuns } from './interrupted-runs';
import { recordRunSessionEvent, startRunFlow } from './run-flow';
import { startKeepalive } from './keepalive';
import { PendingQueue, type QueuedMessage } from './pending-queue';
import { ProcessPool } from './process-pool';
import { fetchQuotedContext, fetchTopicContext, type QuotedContext } from './quote';
import { extractRunTopic } from './run-topic';
import { replySendOpts } from './reply-send-opts';
import {
  createDebouncedPendingQueue,
  DEBOUNCE_MS,
  handleReactionIntake,
  intakeMessage,
} from './intake';
import {
  createOpenedTopicBinder,
  createThreadModeOverrideLogger,
  isOpeningNewGroupTopic,
  registerOpeningGroupThread,
  type OpeningGroupThread,
} from './opening-threads';
import { enqueueScopeChain } from './steer-router';
import { fetchKnownChats } from './lark-info';
import { startSlashCommandSync } from './slash-commands';
import {
  buildPrompt,
  CODEX_COT_PROGRESS_INSTRUCTION,
  CODEX_REPLY_ROUTING_INSTRUCTION,
  replyQuoteTargetForMessage,
} from './prompt-builder';
import { gateSlashCommand, type ResolvedSlashCommand } from './slash-gate';
import {
  classifySlashBatch,
  isRegisteredBuiltinCommand,
} from './slash-routing';
export { buildPrompt };
export type { ResolvedSlashCommand };
import { resolveAppPaths, type AppPaths } from '../config/app-paths';
import { CotClient } from './cot';
import { deliverCardStream } from './card-delivery';
import {
  deliverCotRun,
  deliverMarkdownStream,
  deliverTextRun,
  resultCardAgentName,
  type OutboundDeliveryContext,
} from './outbound-delivery';
import {
  createWorkingReactionTracker,
  EAGER_CARD_TYPING_DEFER_MS,
} from './stream-lifecycle';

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
  const logThreadModeOverride = createThreadModeOverrideLogger();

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

  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  const pending = createDebouncedPendingQueue({
    channel,
    controls,
    chatModeCache,
    logThreadModeOverride,
    debounceMs,
    onFlush: ({ pending: queue, scope, batch, mode }) =>
      runAgentBatch({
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
        pending: queue,
        scope,
        mode,
      }),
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
    reaction: (evt) =>
      handleReactionIntake({
        evt,
        reactionIntakes,
        channel,
        appId: cfg.accounts.app.id,
        controls,
        chatModeCache,
        pending,
      }),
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
  const openingHandle = openingNewGroupTopic
    ? registerOpeningGroupThread(openingGroupThreads, chatId, runScope, batch)
    : undefined;
  const openingEntry = openingHandle?.entry;
  const releaseOpeningEntry = (): void => {
    openingHandle?.release(pending);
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
  const topicBinder = createOpenedTopicBinder({
    openingNewGroupTopic,
    openingEntry,
    channel,
    chatId,
    runScope,
    runId: execution.runId,
    anchorMessageId: lastMsg.messageId,
    scopeContext,
    policyAttachments,
    prompt,
    cwd,
    accessDecision,
    capability,
    controls,
    sessions,
    sessionCatalog,
    workspaces,
    lastRunModelByScope,
    modelSelection,
    callbackRegistry,
  });
  const recordSession = (evt: AgentEvent): void => {
    if (evt.type === 'system' && (evt.sessionId || evt.threadId)) {
      topicBinder.observeSystemEvent(evt);
    }
    const bound = topicBinder.getBoundTopic();
    if (openingNewGroupTopic) {
      if (bound && !openingEntry?.sessionReset) {
        recordRunSessionEvent({
          scopeId: bound.scope,
          sessions,
          sessionCatalog,
          capability,
          policy: bound.policy,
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
      log.info('session', 'set', { scope: bound?.scope ?? runScope, sessionId: evt.sessionId });
    }
    if (evt.type === 'system' && evt.model) {
      log.info('session', 'model', {
        requested: requestedModel ?? 'default',
        actual: evt.model,
      });
    }
    if (evt.type === 'system' && evt.threadId) {
      log.info('session', 'set-thread', { scope: bound?.scope ?? runScope, threadId: evt.threadId });
    }
  };
  const tryBindOpenedTopic = topicBinder.tryBind;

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
    const terminalScope = topicBinder.getBoundTopic()?.scope ?? (openingNewGroupTopic ? chatId : scope);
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

  const deliveryCtx: OutboundDeliveryContext = {
    channel,
    chatId,
    scope,
    runId: execution.runId,
    agentKind,
    replyMode,
    cotMessages,
    cotClient,
    originMessageId: lastMsg.messageId,
    originContent: lastMsg.content,
    sendOpts,
    handle,
    eventStream,
    subscribeEvents: () => execution.subscribe(),
    idleTimeoutMs,
    recordSession,
    runTiming,
    runUsage,
    filterForPrefs,
    loadTerminalMetadata,
    renderOptionsForState,
    workingReaction,
    interruptedRuns,
    silentWaitTimings: deps.silentWaitTimings,
    openingNewGroupTopic,
    tryBindOpenedTopic,
    canRetryEmptyResumedRun,
    retryEmptyResumedRun,
  };

  try {
    if (cotEnabled) {
      const cotOutcome = await deliverCotRun(deliveryCtx);
      if (cotOutcome !== 'fallback') return;
    }

    if (replyMode === 'card') {
      await deliverCardStream(deliveryCtx);
    } else if (replyMode === 'markdown') {
      await deliverMarkdownStream(deliveryCtx);
    } else {
      await deliverTextRun(deliveryCtx);
    }
  } catch (err) {
    log.fail('stream', err);
  } finally {
    if (openingNewGroupTopic && !topicBinder.getBoundTopic() && !openingEntry?.sessionReset) {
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
