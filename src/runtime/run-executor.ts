import { randomUUID } from 'node:crypto';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions, AgentSkillInput, AgentSteerOptions } from '../agent/types';
import type { CallbackRegistryStore, CallbackRunContext } from '../card/callback-registry';
import type { TerminalActionDeclaration } from '../card/terminal-actions';
import { ActiveRuns, type RunHandle } from '../bot/active-runs';
import { ProcessPool } from '../bot/process-pool';
import type { RunPolicyAllow } from '../policy/run-policy';
import { log } from '../core/logger';
import { RunRejected, SpawnFailed } from './errors';

export interface RunExecutorDeps {
  agent: AgentAdapter;
  pool: ProcessPool;
  activeRuns: ActiveRuns;
  createRunId?: () => string;
  now?: () => number;
  postDoneExitGraceMs?: number;
  callbackRegistry?: CallbackRegistryStore;
  stopReapGraceMs?: number;
  noProgressTimeoutMs?: () => number;
  responseSilenceTimeoutMs?: () => number;
  maxTransportRetries?: number;
  transportRetryDelayMs?: number;
}

export interface SubmitRunInput {
  scopeId: string;
  policy: RunPolicyAllow;
  sessionId?: string;
  threadId?: string;
  model?: string;
  reasoningEffort?: string;
  images?: readonly string[];
  skills?: readonly AgentSkillInput[];
  stopGraceMs?: number;
  appendSystemPrompt?: string;
  lastSystemPromptHash?: string;
  nowait?: boolean;
  noProgressTimeoutMs?: number;
  responseSilenceTimeoutMs?: number;
  onSessionInvalid?: () => Promise<void>;
  callbackContext?: Pick<CallbackRunContext, 'chatId' | 'operatorOpenId' | 'agentId'>;
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export interface RunExecution {
  runId: string;
  scopeId: string;
  run: AgentRun;
  handle: RunHandle;
  subscribe(): AsyncIterable<AgentEvent>;
  stop(): Promise<void>;
  getTerminalActions(): Promise<TerminalActionDeclaration | undefined>;
  getRunTopic(): Promise<string | undefined>;
}

const DEFAULT_POST_DONE_EXIT_GRACE_MS = 5000;
const DEFAULT_MAX_TRANSPORT_RETRIES = 1;
const DEFAULT_TRANSPORT_RETRY_DELAY_MS = 2000;

export class RunExecutor {
  private readonly agent: AgentAdapter;
  private readonly pool: ProcessPool;
  private readonly activeRuns: ActiveRuns;
  private readonly createRunId: () => string;
  private readonly now: () => number;
  private readonly postDoneExitGraceMs: number;
  private readonly callbackRegistry?: CallbackRegistryStore;
  private readonly stopReapGraceMs: number;
  private readonly defaultNoProgressTimeoutMs: () => number;
  private readonly defaultResponseSilenceTimeoutMs: () => number;
  private readonly maxTransportRetries: number;
  private readonly transportRetryDelayMs: number;

  constructor(deps: RunExecutorDeps) {
    this.agent = deps.agent;
    this.pool = deps.pool;
    this.activeRuns = deps.activeRuns;
    this.createRunId = deps.createRunId ?? randomUUID;
    this.now = deps.now ?? Date.now;
    this.postDoneExitGraceMs = deps.postDoneExitGraceMs ?? DEFAULT_POST_DONE_EXIT_GRACE_MS;
    this.callbackRegistry = deps.callbackRegistry;
    this.stopReapGraceMs = deps.stopReapGraceMs ?? 2000;
    this.defaultNoProgressTimeoutMs = deps.noProgressTimeoutMs ?? (() => 60 * 60_000);
    this.defaultResponseSilenceTimeoutMs = deps.responseSilenceTimeoutMs ?? (() => 15 * 60_000);
    this.maxTransportRetries = Math.max(0, deps.maxTransportRetries ?? DEFAULT_MAX_TRANSPORT_RETRIES);
    this.transportRetryDelayMs = Math.max(0, deps.transportRetryDelayMs ?? DEFAULT_TRANSPORT_RETRY_DELAY_MS);
  }

  async hasSession(sessionId: string, cwd: string): Promise<boolean> {
    return this.agent.hasSession?.(sessionId, cwd) ?? true;
  }

  async submit(input: SubmitRunInput): Promise<RunExecution> {
    const submittedAt = this.now();
    if (input.policy.expiresAt <= this.now()) {
      throw new RunRejected('policy-expired', 'run policy expired before spawn');
    }
    if (this.activeRuns.newRunsPaused()) {
      throw new RunRejected(
        'reconnect-in-progress',
        this.activeRuns.newRunsPauseReason() ?? 'new runs are temporarily paused',
      );
    }
    const releaseScope = this.activeRuns.reserve(input.scopeId);
    if (!releaseScope) {
      throw new RunRejected('run-already-active', 'another run is already active for this scope');
    }

    const release = input.nowait ? this.pool.tryAcquire() : await this.pool.acquire();
    if (!release) {
      releaseScope();
      throw new RunRejected('pool-full', 'process pool is full');
    }
    if (this.activeRuns.newRunsPaused()) {
      release();
      releaseScope();
      throw new RunRejected(
        'reconnect-in-progress',
        this.activeRuns.newRunsPauseReason() ?? 'new runs are temporarily paused',
      );
    }

    const runId = this.createRunId();
    const startedAt = this.now();
    const queueWaitMs = startedAt - submittedAt;
    const runOptions: AgentRunOptions = {
      runId,
      prompt: input.policy.prompt,
      cwd: input.policy.cwdRealpath,
      sessionId: input.sessionId,
      threadId: input.threadId,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      images: input.images,
      ...(input.skills && input.skills.length > 0 ? { skills: input.skills } : {}),
      sandbox: input.policy.sandbox,
      permissionMode: input.policy.permissionMode,
      accessMode: input.policy.accessMode,
      ...(input.lastSystemPromptHash ? { lastSystemPromptHash: input.lastSystemPromptHash } : {}),
      stopGraceMs: input.stopGraceMs,
      ...(input.appendSystemPrompt ? { appendSystemPrompt: input.appendSystemPrompt } : {}),
    };
    const revokeCallback = async (): Promise<void> => {
      if (!runOptions.callbackToken) return;
      await this.callbackRegistry?.endRun(runOptions.callbackToken).catch((err) => {
        log.fail('callback-registry', err, { step: 'end-run' });
      });
    };
    let run: AgentRun;
    try {
      await this.agent.prepareRun?.(runOptions);
    } catch (err) {
      release();
      releaseScope();
      if (err instanceof SpawnFailed) throw err;
      throw new SpawnFailed('agent prepare failed', err, 'agent-prepare-failed');
    }
    if (this.activeRuns.newRunsPaused()) {
      release();
      releaseScope();
      throw new RunRejected(
        'reconnect-in-progress',
        this.activeRuns.newRunsPauseReason() ?? 'new runs are temporarily paused',
      );
    }
    try {
      if (this.callbackRegistry && input.callbackContext) {
        runOptions.callbackToken = await this.callbackRegistry.beginRun({
          runId, scope: input.scopeId, ...input.callbackContext,
          policyFingerprint: input.policy.policyFingerprint,
          agentSessionId: callbackAgentSessionId(input.callbackContext.agentId, input),
        });
      }
      if (this.activeRuns.newRunsPaused()) {
        throw new RunRejected('reconnect-in-progress', '登记期间 Bridge 开始重连');
      }
      run = this.agent.run(runOptions);
    } catch (err) {
      release();
      releaseScope();
      await revokeCallback();
      if (err instanceof RunRejected || err instanceof SpawnFailed) throw err;
      throw new SpawnFailed('agent spawn failed', err);
    }
    const dimensions = {
      runId,
      profile: input.observability?.profile ?? 'unknown',
      agent: input.observability?.agent ?? this.agent.id,
      scope: input.scopeId,
      ...(input.callbackContext?.chatId ? { chatId: input.callbackContext.chatId } : {}),
      source: input.observability?.source ?? 'unknown',
      stage: input.observability?.stage ?? 'submit',
    };
    log.info('run', 'started', {
      ...dimensions,
      queueWaitMs,
      accessMode: input.policy.accessMode,
      sandbox: input.policy.sandbox,
      permissionMode: input.policy.permissionMode,
      ...(input.lastSystemPromptHash ? { lastSystemPromptHash: input.lastSystemPromptHash } : {}),
    });

    let cleaned = false;
    let stopping: Promise<void> | undefined;
    let stopRequested = false;
    let cancelRetryWait: (() => void) | undefined;
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let reapTimer: ReturnType<typeof setTimeout> | undefined;
    let forcedTerminal: AgentEvent | undefined;
    let fanout: EventFanout;
    const cleanup = async (waitForExit: boolean): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      if (progressTimer) clearTimeout(progressTimer);
      this.activeRuns.unregister(input.scopeId, managedRun);
      release();
      await revokeCallback();
      if (waitForExit && !await run.waitForExit(this.postDoneExitGraceMs)) {
        log.warn('run', 'post-done-exit-timeout', dimensions);
        await managedRun.stop();
      }
    };
    const stop = (): Promise<void> => {
      if (stopping) return stopping;
      stopRequested = true;
      cancelRetryWait?.();
      if (progressTimer) clearTimeout(progressTimer);
      forcedTerminal ??= {
        type: 'error' as const, message: '运行已被停止', terminationReason: 'interrupted' as const,
      };
      const terminal = forcedTerminal;
      stopping = new Promise<void>((resolve) => {
        let reaped = false;
        const reap = async (forced: boolean): Promise<void> => {
          if (reaped) return;
          reaped = true;
          if (reapTimer) clearTimeout(reapTimer);
          if (forced) {
            try {
              run.destroy?.();
            } catch (err) {
              log.fail('run', err, dimensions);
            }
            log.warn('run', 'forced-cleanup', dimensions);
          }
          await captureRunTopic();
          await fanout.forceFinish(terminal);
          await cleanup(false);
          resolve();
        };
        reapTimer = setTimeout(() => { void reap(true); },
          (input.stopGraceMs ?? 5000) + this.stopReapGraceMs);
        void run.stop().then(async () => {
          const exited = await run.waitForExit(this.stopReapGraceMs);
          await reap(!exited);
        }).catch(async (err) => {
          log.fail('run', err, dimensions);
          await reap(true);
        });
      });
      return stopping;
    };
    // 保留适配器的 getter/原型行为，并让所有停止入口都经过同一清理路径。
    const managedRun = new Proxy(run, {
      get: (_target, key) => {
        if (key === 'stop') return stop;
        if (key === 'steer') {
          return run.steer
            ? async (prompt: string, opts?: AgentSteerOptions): Promise<boolean> => {
                if (stopRequested || cleaned) return false;
                const active = run;
                if (!active.steer) return false;
                const accepted = await active.steer(prompt, opts);
                if (accepted) armProgress();
                return accepted;
              }
            : undefined;
        }
        const value = Reflect.get(run, key, run);
        return typeof value === 'function' ? value.bind(run) : value;
      },
    });
    let handle: RunHandle;
    try {
      handle = this.activeRuns.register(input.scopeId, managedRun);
    } catch (err) {
      releaseScope();
      release();
      await run.stop().catch(() => {});
      await revokeCallback();
      throw new RunRejected('run-already-active', err instanceof Error ? err.message : String(err));
    }
    const toolTimeoutMs = input.noProgressTimeoutMs ?? this.defaultNoProgressTimeoutMs();
    const responseTimeoutMs =
      input.responseSilenceTimeoutMs ??
      (input.noProgressTimeoutMs !== undefined
        ? input.noProgressTimeoutMs
        : this.defaultResponseSilenceTimeoutMs());
    const inFlightTools = new Set<string>();
    const armProgress = (): void => {
      if (progressTimer) clearTimeout(progressTimer);
      if (cleaned || stopRequested) return;
      const stage: 'response' | 'tool' = inFlightTools.size > 0 ? 'tool' : 'response';
      const timeoutMs = stage === 'tool' ? toolTimeoutMs : responseTimeoutMs;
      if (!timeoutMs) return;
      progressTimer = setTimeout(() => {
        forcedTerminal = {
          type: 'error',
          terminationReason: 'timeout',
          timeoutStage: stage,
          message: stage === 'tool' ? '工具执行连续无进展，已自动终止' : '模型连续无响应，已自动终止',
          timeoutMinutes: timeoutMs / 60_000,
        };
        log.warn('run', 'no-progress-timeout', { ...dimensions, stage, timeoutMs });
        void stop();
      }, timeoutMs);
      progressTimer.unref();
    };
    const agent = this.agent;
    let terminalActionsCaptured = false;
    let terminalActionDeclaration: TerminalActionDeclaration | undefined;
    const captureTerminalActions = async (): Promise<void> => {
      if (terminalActionsCaptured) return;
      terminalActionsCaptured = true;
      if (!this.callbackRegistry || !runOptions.callbackToken) return;
      try {
        terminalActionDeclaration = await this.callbackRegistry.getTerminalActions(runOptions.callbackToken);
      } catch (err) {
        log.fail('terminal-action', err, { ...dimensions, step: 'snapshot-run-declaration' });
        terminalActionDeclaration = { actions: [] };
      }
    };
    let runTopicSnapshot: string | undefined;
    let runTopicSnapshotReady: Promise<void> | undefined;
    const captureRunTopic = (): Promise<void> => {
      if (runTopicSnapshotReady) return runTopicSnapshotReady;
      runTopicSnapshotReady = (async () => {
        if (!this.callbackRegistry || !runOptions.callbackToken) return;
        try {
          runTopicSnapshot = await this.callbackRegistry.getRunTopic(runOptions.callbackToken);
        } catch (err) {
          log.fail('run-topic', err, { ...dimensions, step: 'snapshot-run-topic' });
        }
      })();
      return runTopicSnapshotReady;
    };
    const maxTransportRetries = this.maxTransportRetries;
    const transportRetryDelayMs = this.transportRetryDelayMs;
    const waitRetryDelay = (ms: number): Promise<void> => {
      if (ms <= 0 || stopRequested) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          if (cancelRetryWait === done) cancelRetryWait = undefined;
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref?.();
        cancelRetryWait = done;
      });
    };
    const recoveredEvents = async function* (): AsyncGenerator<AgentEvent> {
      let activeRunOptions = runOptions;
      let sessionRetried = false;
      let transportRetries = 0;
      while (true) {
        let progressed = false;
        let retryKind: 'session' | 'transport' | undefined;
        let retryEvent: Extract<AgentEvent, { type: 'error' }> | undefined;
        for await (const event of run.events) {
          if (stopRequested) {
            yield forcedTerminal!;
            return;
          }
          const isMissingSession =
            Boolean(event.type === 'error' && event.missingSessionId) ||
            (event.type === 'error' &&
              /No conversation found with session ID(?::|\s|$)/i.test(event.message));
          if (
            event.type === 'error' &&
            (activeRunOptions.sessionId || activeRunOptions.threadId) &&
            input.onSessionInvalid &&
            !sessionRetried &&
            !progressed &&
            event.terminationReason === 'failed' &&
            isMissingSession
          ) {
            retryKind = 'session';
            break;
          }
          if (
            event.type === 'error' &&
            event.terminationReason === 'failed' &&
            event.retryable === true &&
            !progressed &&
            transportRetries < maxTransportRetries
          ) {
            retryKind = 'transport';
            retryEvent = event;
            break;
          }
          if (isProgressEvent(event) || (event.type === 'thinking' && event.delta.length > 0)) progressed = true;
          if (event.type === 'error' && transportRetries > 0) {
            yield { ...event, retryAttempts: transportRetries };
          } else {
            yield event;
          }
          if (isTerminalEvent(event)) return;
        }
        if (!retryKind) {
          yield forcedTerminal ?? { type: 'error', message: '代理事件流结束但未返回结果', terminationReason: 'failed' };
          return;
        }
        if (retryKind === 'session') {
          sessionRetried = true;
          if (!await run.waitForExit(2000)) run.destroy?.();
          if (stopRequested) {
            yield forcedTerminal!;
            return;
          }
          await input.onSessionInvalid!();
          if (stopRequested) {
            yield forcedTerminal!;
            return;
          }
          log.warn('run', 'session-fallback', dimensions);
          activeRunOptions = {
            ...activeRunOptions,
            sessionId: undefined,
            threadId: undefined,
            lastSystemPromptHash: undefined,
          };
          run = agent.run(activeRunOptions);
          continue;
        }
        transportRetries++;
        if (!await run.waitForExit(2000)) run.destroy?.();
        if (stopRequested) {
          yield forcedTerminal!;
          return;
        }
        log.warn('run', 'transport-retry', {
          ...dimensions,
          attempt: transportRetries,
          maxRetries: maxTransportRetries,
          delayMs: transportRetryDelayMs,
          error: retryEvent!.message,
          ...(retryEvent!.rawError ? { rawError: retryEvent!.rawError } : {}),
        });
        await waitRetryDelay(transportRetryDelayMs);
        if (stopRequested) {
          yield forcedTerminal!;
          return;
        }
        run = agent.run(activeRunOptions);
      }
    };
    const safeEvents = async function* (): AsyncGenerator<AgentEvent> {
      try {
        yield* recoveredEvents();
      } catch (err) {
        yield forcedTerminal ?? {
          type: 'error', terminationReason: 'failed',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    };
    const observed = observeRunEvents(safeEvents(), {
      dimensions, startedAt, now: this.now,
      onSystem: async (event) => {
        const sessionId = input.callbackContext
          ? callbackAgentSessionId(input.callbackContext.agentId, event)
          : undefined;
        if (sessionId && runOptions.callbackToken) {
          await this.callbackRegistry?.setRunSession(runOptions.callbackToken, sessionId);
        }
      },
    });
    const progressEvents = async function* (): AsyncGenerator<AgentEvent> {
      for await (const event of observed) {
        if (event.type === 'tool_use') inFlightTools.add(event.id);
        if (event.type === 'tool_result') inFlightTools.delete(event.id);
        if (event.type === 'done') await captureTerminalActions();
        if (isTerminalEvent(event)) await captureRunTopic();
        if (isProgressEvent(event)) armProgress();
        if (isTerminalEvent(event) && progressTimer) clearTimeout(progressTimer);
        yield event;
      }
    };
    fanout = new EventFanout(progressEvents(), async () => { await cleanup(!stopRequested); }, () => forcedTerminal);
    armProgress();
    return {
      runId, scopeId: input.scopeId, run: managedRun, handle,
      subscribe: () => fanout.subscribe(),
      getTerminalActions: async () => terminalActionDeclaration
        ? { actions: terminalActionDeclaration.actions.map(({ label, prompt }) => ({ label, prompt })) }
        : undefined,
      getRunTopic: async () => runTopicSnapshot,
      stop: async () => {
        handle.interrupted = true;
        await stop();
      },
    };
  }
}

function observeRunEvents(
  events: AsyncIterable<AgentEvent>,
  opts: {
    dimensions: Record<string, unknown>;
    startedAt: number;
    now: () => number;
    onSystem?: (event: Extract<AgentEvent, { type: 'system' }>) => Promise<void>;
  },
): AsyncIterable<AgentEvent> {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
      for await (const event of events) {
        if (event.type === 'system') await opts.onSystem?.(event);
        if (event.type === 'done') {
          log.info('run', 'completed', {
            ...opts.dimensions,
            result: event.terminationReason,
            durationMs: opts.now() - opts.startedAt,
          });
          yield event;
          return;
        }
        if (event.type === 'error') {
          log.warn('run', 'failed', {
            ...opts.dimensions,
            result: event.terminationReason,
            durationMs: opts.now() - opts.startedAt,
            error: event.message,
            ...(event.rawError ? { rawError: event.rawError } : {}),
            ...(event.retryAttempts ? { retryAttempts: event.retryAttempts } : {}),
          });
          yield event;
          return;
        }
        yield event;
      }
    },
  };
}

class EventFanout {
  private readonly source: AsyncIterable<AgentEvent>;
  private readonly onDone: () => Promise<void>;
  private readonly terminalOnStop: () => AgentEvent | undefined;
  private readonly buffer: AgentEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private started = false;
  private done = false;
  private error: unknown;

  constructor(source: AsyncIterable<AgentEvent>, onDone: () => Promise<void>, terminalOnStop: () => AgentEvent | undefined) {
    this.source = source;
    this.onDone = onDone;
    this.terminalOnStop = terminalOnStop;
  }

  subscribe(): AsyncIterable<AgentEvent> {
    return {
      [Symbol.asyncIterator]: () => {
        let index = 0;
        return {
          next: async (): Promise<IteratorResult<AgentEvent>> => {
            this.start();
            if (index < this.buffer.length) {
              return { done: false, value: this.buffer[index++]! };
            }
            if (this.error) throw this.error;
            if (this.done) return { done: true, value: undefined };
            await new Promise<void>((resolve) => {
              const wake = (): void => {
                this.waiters.delete(wake);
                resolve();
              };
              this.waiters.add(wake);
            });
            if (index < this.buffer.length) {
              return { done: false, value: this.buffer[index++]! };
            }
            if (this.error) throw this.error;
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  async forceFinish(event: AgentEvent): Promise<void> {
    if (this.done && this.buffer.some(isTerminalEvent)) return;
    this.done = true;
    this.error = undefined;
    if (!this.buffer.some(isTerminalEvent)) this.buffer.push(event);
    this.wakeAll();
    await this.onDone();
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const event of this.source) {
        if (this.done) break;
        this.buffer.push(event);
        this.wakeAll();
        if (isTerminalEvent(event)) break;
      }
    } catch (err) {
      if (!this.done) {
        this.buffer.push(this.terminalOnStop() ?? {
          type: 'error', terminationReason: 'failed',
          message: err instanceof Error ? err.message : String(err),
        });
        this.wakeAll();
      }
    } finally {
      const terminal = this.terminalOnStop();
      if (terminal && !this.buffer.some(isTerminalEvent)) {
        this.buffer.push(terminal);
        this.error = undefined;
      }
      await this.onDone();
      this.done = true;
      this.wakeAll();
    }
  }

  private wakeAll(): void {
    for (const wake of [...this.waiters]) wake();
  }
}

function isTerminalEvent(event: AgentEvent): boolean {
  return event.type === 'done' || event.type === 'error';
}

function isProgressEvent(event: AgentEvent): boolean {
  return event.type === 'tool_use' || event.type === 'tool_result'
    || (event.type === 'text' && event.delta.length > 0)
    || (event.type === 'final_text' && event.content.length > 0);
}

function callbackAgentSessionId(
  agentId: 'claude' | 'codex' | 'antigravity',
  ids: { sessionId?: string; threadId?: string },
): string | undefined {
  switch (agentId) {
    case 'claude':
    case 'antigravity':
      return ids.sessionId;
    case 'codex':
      return ids.threadId;
  }
}
