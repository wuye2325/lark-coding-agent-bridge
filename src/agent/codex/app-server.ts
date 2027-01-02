import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import {
  isWindowsCommandNotFoundLine,
  spawnProcessTree,
  terminateProcessTree,
  type SpawnedProcessByStdio,
} from '../../platform/spawn';
import type { AgentEvent, AgentRun, AgentSkillInput, AgentSteerOptions } from '../types';
import {
  CodexAppServerEventTranslator,
  errorText,
  extractNotificationThreadId,
  recordValue,
  stringValue,
  truncate,
} from './app-server-protocol';
import { enrichCodexError, isMissingCodexThreadError } from './error-diagnostics';

export interface CodexAppServerOptions {
  binary: string;
  cwd: string;
  sandbox: SandboxMode;
  model?: string;
  reasoningEffort?: string;
  configOverrides?: readonly string[];
  threadId?: string;
  skills?: readonly AgentSkillInput[];
  images?: readonly string[];
  prompt: string;
  systemPromptHash?: string;
  env: NodeJS.ProcessEnv;
  stopGraceMs: number;
  runId: string;
}

type CodexChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

type RequestId = string | number;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class AppServerRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppServerRpcError';
  }
}

/** Upper bound for ordinary JSON-RPC round trips (initialize/thread/turn). */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Steer responses are ack-only; a slow one means the turn is gone. */
const STEER_REQUEST_TIMEOUT_MS = 10_000;
/** Cap on how long steer() waits for an in-flight turn/start ack. */
const TURN_START_WAIT_MS = 5_000;
/** Cap on how long stop() waits for an in-flight turn/start ack. */
const STOP_TURN_START_WAIT_CAP_MS = 1_000;
/** Keep only the tail of stderr for exit/turn failure diagnostics. */
const MAX_STDERR_BYTES = 64 * 1024;
/** A stderr line longer than this is truncated instead of buffered forever. */
const MAX_STDERR_LINE_CHARS = 8_192;
/** Briefly wait for late stderr lines after closing stdin on turn/RPC failure. */
const STDERR_DRAIN_TIMEOUT_MS = 250;
/** Cap retained non-terminal error clues used by enrichCodexError. */
const MAX_NON_TERMINAL_ERRORS = 20;

/**
 * One run over the Codex app-server JSON-RPC 2.0 stdio protocol.
 *
 * The legacy `codex exec` transport was one-shot and could not accept input
 * while a turn was running. The app-server keeps a turn addressable, so a
 * follow-up message can be injected with `turn/steer` (text + localImage) and
 * `/stop` maps to `turn/interrupt`. A fresh app-server is spawned per run and
 * shut down once the turn completes.
 */
export class CodexAppServerRun implements AgentRun {
  readonly runId: string;

  private readonly opts: CodexAppServerOptions;
  private readonly child: CodexChild;
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private readonly pendingRequests = new Map<RequestId, PendingRequest>();
  private readonly recentNonTerminalErrors: string[] = [];
  private readonly translator: CodexAppServerEventTranslator;

  private nextRequestId = 1;
  private runtimeError: Error | null = null;
  private lastNonTerminalError: string | undefined;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** Resolves once turn/start has been acknowledged (or rejected). */
  private turnStartPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private stopRequested = false;
  private terminating = false;

  private readonly queue: AgentEvent[] = [];
  private waiters: Array<(result: IteratorResult<AgentEvent>) => void> = [];
  private completed = false;

  constructor(opts: CodexAppServerOptions) {
    if (
      opts.sandbox !== 'read-only' &&
      opts.sandbox !== 'workspace-write' &&
      opts.sandbox !== 'danger-full-access'
    ) {
      throw new Error(`unsafe sandbox mode: ${opts.sandbox}`);
    }
    this.opts = opts;
    this.runId = opts.runId;
    this.translator = new CodexAppServerEventTranslator({
      emit: (event) => this.pushEvent(event),
      onTurnStarted: (turnId) => {
        this.activeTurnId = turnId;
      },
      onTurnCompleted: (result) => this.handleTurnCompleted(result),
      onNonTerminalError: (message) => {
        this.recordNonTerminalError(message);
        log.warn('codex', 'error-notification', { message: truncate(message, 500) });
      },
    });
    const args = [
      'app-server',
      '-c',
      'shell_environment_policy.inherit="all"',
      ...(opts.configOverrides ?? []).flatMap((override) => ['-c', override]),
      ...(opts.reasoningEffort
        ? ['-c', `model_reasoning_effort=${JSON.stringify(opts.reasoningEffort)}`]
        : []),
    ];
    this.child = spawnProcessTree(opts.binary, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as CodexChild;

    log.info('agent', 'spawn', {
      transport: 'app-server',
      pid: this.child.pid ?? null,
      cwd: opts.cwd,
      hasThread: Boolean(opts.threadId),
      promptChars: opts.prompt.length,
      images: opts.images?.length ?? 0,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    });

    this.attachListeners();
    void this.start();
  }

  get events(): AsyncIterable<AgentEvent> {
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
        next: () => this.nextEvent(),
        return: async () => {
          this.endStdinIfWritable();
          this.complete();
          return { done: true, value: undefined };
        },
      }),
    };
  }

  /**
   * Inject another user message into the active turn. Resolves false when the
   * run has no active steerable turn (already finishing, terminating,
   * interrupted, or the server rejected it), so the caller can queue it.
   */
  async steer(prompt: string, options?: AgentSteerOptions): Promise<boolean> {
    if (this.completed || this.terminating || this.stopRequested || !this.threadId) {
      return false;
    }
    await this.waitForTurnStart(TURN_START_WAIT_MS);
    if (!this.activeTurnId || this.completed || this.terminating || this.stopRequested) {
      return false;
    }
    const turnId = this.activeTurnId;
    const input: unknown[] = [
      { type: 'text', text: prompt, text_elements: [] },
      ...(options?.images ?? []).map((path) => ({ type: 'localImage', path })),
    ];
    try {
      await this.request(
        'turn/steer',
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          input,
        },
        STEER_REQUEST_TIMEOUT_MS,
      );
      log.info('codex', 'steered', { runId: this.runId, threadId: this.threadId, turnId });
      return true;
    } catch (err) {
      log.warn('codex', 'steer-rejected', {
        runId: this.runId,
        turnId,
        error: errorText(err),
      });
      return false;
    }
  }

  destroy(): void {
    this.stopRequested = true;
    this.terminating = true;
    this.rejectPending();
    terminateProcessTree(this.child, 'SIGKILL');
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.stdin.destroy();
    this.complete();
  }

  stop(): Promise<void> {
    if (this.exited()) {
      this.complete();
      return Promise.resolve();
    }
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stopRequested = true;
    const graceMs = Math.max(0, this.opts.stopGraceMs);
    const deadline = Date.now() + graceMs;
    const remainingMs = (): number => Math.max(0, deadline - Date.now());

    if (!this.terminating && !this.completed) {
      if (!this.activeTurnId && this.turnStartPromise) {
        const turnStartWaitMs = Math.min(
          remainingMs(),
          STOP_TURN_START_WAIT_CAP_MS,
          Math.max(10, Math.floor(graceMs * 0.2)),
        );
        if (turnStartWaitMs > 0) {
          await this.waitForTurnStart(turnStartWaitMs);
        }
      }

      let sentInterrupt = false;
      if (!this.exited() && this.threadId && this.activeTurnId) {
        sentInterrupt = true;
        const remaining = remainingMs();
        const interruptWaitMs = remaining > 0 ? Math.max(1, Math.floor(remaining * 0.4)) : 0;
        void this.request(
          'turn/interrupt',
          {
            threadId: this.threadId,
            turnId: this.activeTurnId,
          },
          Math.max(1, interruptWaitMs),
        ).catch(() => {
          /* process shutdown follows */
        });
        if (interruptWaitMs > 0) {
          await this.waitForExit(interruptWaitMs);
        }
      }

      if (!this.exited()) {
        this.endStdinIfWritable();
        if (!sentInterrupt) {
          const eofWaitMs = Math.min(remainingMs(), 100);
          if (eofWaitMs > 0) await this.waitForExit(eofWaitMs);
        }
      }
    } else {
      this.endStdinIfWritable();
    }

    if (!this.exited()) {
      log.warn('agent', 'stop-sigterm', {
        runId: this.runId,
        pid: this.child.pid ?? null,
        graceMs: remainingMs(),
      });
      terminateProcessTree(this.child, 'SIGTERM');
      if (!(await this.waitForExit(remainingMs()))) {
        log.warn('agent', 'stop-sigkill', {
          runId: this.runId,
          pid: this.child.pid ?? null,
          reason: 'grace-period-expired',
        });
        terminateProcessTree(this.child, 'SIGKILL');
      }
    }

    if (!this.completed) {
      this.translator.flushPendingAgentMessageAsText();
      this.emitTerminal({
        type: 'done',
        threadId: this.threadId,
        terminationReason: 'interrupted',
      });
    } else {
      this.complete();
    }
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.child.removeListener('exit', onExit);
        resolve(false);
      }, timeoutMs);
      this.child.once('exit', onExit);
    });
  }

  private async waitForTurnStart(timeoutMs: number): Promise<void> {
    const pending = this.turnStartPromise;
    if (this.activeTurnId || !pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private attachListeners(): void {
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.handleLine(line));

    let stderrBuffer = '';
    this.child.stderr.on('data', (chunk: Buffer) => {
      const normalized =
        chunk.length > MAX_STDERR_BYTES ? chunk.subarray(chunk.length - MAX_STDERR_BYTES) : chunk;
      this.stderrChunks.push(normalized);
      this.stderrBytes += normalized.length;
      while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
        this.stderrBytes -= this.stderrChunks.shift()?.length ?? 0;
      }
      stderrBuffer += chunk.toString('utf8');
      let nl = stderrBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = stderrBuffer.slice(0, nl);
        stderrBuffer = stderrBuffer.slice(nl + 1);
        if (line.trim()) log.warn('agent', 'stderr', { line });
        if (isWindowsCommandNotFoundLine(line)) {
          this.runtimeError = new Error(`failed to spawn codex: ${line.trim()}`);
          this.child.stdout.destroy();
          terminateProcessTree(this.child, 'SIGKILL');
        }
        nl = stderrBuffer.indexOf('\n');
      }
      if (stderrBuffer.length > MAX_STDERR_LINE_CHARS) {
        log.warn('agent', 'stderr', { line: truncate(stderrBuffer, 2_000) });
        stderrBuffer = '';
      }
    });
    this.child.stderr.on('end', () => {
      const tail = stderrBuffer.trim();
      stderrBuffer = '';
      if (tail) log.warn('agent', 'stderr', { line: tail });
    });

    this.child.on('error', (err) => {
      this.runtimeError = err;
      this.onExit(null, null);
    });
    this.child.on('exit', (code, signal) => {
      log.info('agent', 'exit', { pid: this.child.pid ?? null, code, signal });
      this.onExit(code, signal);
    });
    this.child.stdin.on('error', (err) => {
      log.warn('agent', 'stdin-error', { message: err.message });
    });
  }

  private async start(): Promise<void> {
    if (!this.child.pid) {
      if (!this.runtimeError) {
        await once(this.child, 'error', { signal: AbortSignal.timeout(100) }).catch(() => {});
        if (this.completed) return;
      }
      const err = this.runtimeError;
      this.emitTerminal({
        type: 'error',
        message: err ? `failed to spawn codex: ${err.message}` : 'spawn returned no pid',
        terminationReason: 'failed',
      });
      return;
    }
    try {
      await this.request('initialize', {
        clientInfo: { name: 'lark-channel-bridge', title: 'Lark Channel Bridge', version: '0.7.1' },
        capabilities: null,
      });
      if (this.shouldAbortStart()) return;
      this.notify('initialized');

      const threadParams = {
        cwd: this.opts.cwd,
        ...(this.opts.model ? { model: this.opts.model } : {}),
        approvalPolicy: 'never',
        sandbox: this.opts.sandbox,
      };
      let threadResult: unknown;
      if (this.opts.threadId) {
        try {
          threadResult = await this.request('thread/resume', {
            ...threadParams,
            threadId: this.opts.threadId,
            excludeTurns: true,
          });
        } catch (err) {
          if (this.shouldAbortStart()) return;
          if (err instanceof AppServerRpcError && isMissingCodexThreadError(err.message)) {
            this.terminating = true;
            this.emitTerminal({
              type: 'error',
              message: truncate(err.message, 4096),
              terminationReason: 'failed',
              missingSessionId: this.opts.threadId,
            });
            return;
          }
          throw err;
        }
      } else {
        threadResult = await this.request('thread/start', threadParams);
      }
      if (this.shouldAbortStart()) return;

      const threadId = stringValue(recordValue(recordValue(threadResult)?.thread)?.id);
      if (!threadId) throw new Error('codex app-server returned no thread id');
      this.threadId = threadId;
      this.pushEvent({
        type: 'system',
        threadId,
        ...(this.opts.systemPromptHash ? { systemPromptHash: this.opts.systemPromptHash } : {}),
      });

      const input: unknown[] = [
        { type: 'text', text: this.opts.prompt, text_elements: [] },
        ...(this.opts.skills ?? []).map((skill) => ({
          type: 'skill',
          name: skill.name,
          path: skill.path,
        })),
        ...(this.opts.images ?? []).map((path) => ({ type: 'localImage', path })),
      ];
      this.turnStartPromise = this.request('turn/start', {
        threadId,
        input,
        ...(this.opts.reasoningEffort ? { effort: this.opts.reasoningEffort } : {}),
      }).then((turnResult) => {
        const turnId = stringValue(recordValue(recordValue(turnResult)?.turn)?.id);
        if (turnId && !this.activeTurnId) this.activeTurnId = turnId;
      });
      await this.turnStartPromise;
    } catch (err) {
      if (this.shouldAbortStart()) return;
      const rawMessage = errorText(err) ?? 'unknown error';
      await this.emitEnrichedFailure(rawMessage, false, true);
    }
  }

  private shouldAbortStart(): boolean {
    if (this.stopRequested) {
      this.endStdinIfWritable();
      return true;
    }
    return this.completed || this.terminating;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      log.warn('codex', 'non-json-line', { line: truncate(trimmed, 300) });
      return;
    }

    const rawId = message.id;
    const id: RequestId | undefined =
      typeof rawId === 'number' || typeof rawId === 'string' ? rawId : undefined;
    const method = stringValue(message.method);
    if (method && id !== undefined) {
      log.warn('codex', 'unsupported-server-request', { method });
      this.send({
        id,
        error: { code: -32601, message: `unsupported server request: ${method}` },
      });
      return;
    }
    if (method) {
      if (!this.completed && !this.terminating) {
        const notifThreadId = extractNotificationThreadId(message.params);
        if (this.threadId && notifThreadId && notifThreadId !== this.threadId) {
          log.info('codex', 'ignored-foreign-thread-notification', {
            method,
            threadId: notifThreadId,
            mainThreadId: this.threadId,
          });
          return;
        }
        this.translator.handleNotification(method, message.params);
      }
      return;
    }
    if (id !== undefined) {
      this.handleResponse(id, message);
    }
  }

  private handleResponse(id: RequestId, message: Record<string, unknown>): void {
    const pending = this.pendingRequests.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(id);
    if (message.error !== undefined) {
      pending.reject(new AppServerRpcError(errorText(message.error) ?? 'codex rpc error'));
      return;
    }
    pending.resolve(message.result);
  }

  private handleTurnCompleted({
    status,
    errorMessage,
  }: {
    status: string | undefined;
    errorMessage: string | undefined;
  }): void {
    if (this.completed || this.terminating) return;
    if (status === 'failed') {
      const message = errorMessage ?? this.lastNonTerminalError ?? 'codex turn failed';
      void this.emitEnrichedFailure(message, false, false);
      return;
    }
    const interrupted = status === 'interrupted' || this.stopRequested;
    if (interrupted) {
      this.translator.flushPendingAgentMessageAsText();
    } else {
      const finalText = this.translator.consumePendingFinalText();
      if (finalText) {
        this.pushEvent({ type: 'final_text', content: finalText });
      }
    }
    this.emitTerminal({
      type: 'done',
      threadId: this.threadId,
      terminationReason: interrupted ? 'interrupted' : 'normal',
    });
  }

  private async emitEnrichedFailure(
    messageOrBuilder: string | ((stderr: string) => string),
    isExitFallback: boolean,
    killIfAlive: boolean,
  ): Promise<void> {
    if (this.completed || this.terminating) return;
    this.terminating = true;
    this.endStdinIfWritable();
    await waitForStderrDrain(this.child.stderr);
    if (this.completed) return;
    if (this.stopRequested) {
      this.translator.flushPendingAgentMessageAsText();
      this.emitTerminal({
        type: 'done',
        threadId: this.threadId,
        terminationReason: 'interrupted',
      });
      return;
    }
    const stderr = Buffer.concat(this.stderrChunks).toString('utf8').trim();
    const message = typeof messageOrBuilder === 'function' ? messageOrBuilder(stderr) : messageOrBuilder;
    const enriched = enrichCodexError({
      message,
      stderr,
      nonTerminalErrors: this.recentNonTerminalErrors,
      isExitFallback,
    });
    this.translator.flushPendingAgentMessageAsText();
    this.emitTerminal({
      type: 'error',
      message: truncate(enriched.message, 4096),
      terminationReason: 'failed',
      ...(enriched.rawError ? { rawError: truncate(enriched.rawError, 4096) } : {}),
      ...(enriched.retryable ? { retryable: true } : {}),
    });
    if (killIfAlive && this.child.pid !== undefined && !this.exited()) {
      terminateProcessTree(this.child, 'SIGTERM');
    }
  }

  private recordNonTerminalError(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    this.lastNonTerminalError = trimmed;
    this.recentNonTerminalErrors.push(trimmed);
    if (this.recentNonTerminalErrors.length > MAX_NON_TERMINAL_ERRORS) {
      this.recentNonTerminalErrors.shift();
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.rejectPending();
    if (this.completed || this.terminating) {
      this.wake();
      return;
    }
    if (this.runtimeError && !this.child.pid) {
      this.emitTerminal({
        type: 'error',
        message: `failed to spawn codex: ${this.runtimeError.message}`,
        terminationReason: 'failed',
      });
      return;
    }
    if (this.stopRequested) {
      this.translator.flushPendingAgentMessageAsText();
      this.emitTerminal({
        type: 'done',
        threadId: this.threadId,
        terminationReason: 'interrupted',
      });
      return;
    }
    const runtimeError = this.runtimeError;
    if (runtimeError && (code === null || code === 0)) {
      void this.emitEnrichedFailure(`codex runtime error: ${runtimeError.message}`, true, false);
      return;
    }
    const lastError = this.lastNonTerminalError
      ? ` (last error: ${truncate(this.lastNonTerminalError, 300)})`
      : '';
    void this.emitEnrichedFailure(
      (stderr) => {
        const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
        return `codex exited with code ${code ?? signal ?? 'unknown'}${detail}${lastError}`;
      },
      true,
      false,
    );
  }

  private request(
    method: string,
    params?: unknown,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`codex app-server request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingRequests.set(id, { resolve, reject, timer });
      if (!this.send({ id, method, ...(params === undefined ? {} : { params }) })) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(new Error('codex app-server stdin is closed'));
      }
    });
  }

  private notify(method: string, params?: unknown): void {
    this.send({ method, ...(params === undefined ? {} : { params }) });
  }

  private send(message: unknown): boolean {
    if (!this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch (err) {
      log.warn('codex', 'write-failed', { error: errorText(err) ?? 'unknown error' });
      return false;
    }
  }

  private endStdinIfWritable(): void {
    if (this.child.stdin.writable) this.child.stdin.end();
  }

  private rejectPending(): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
      pending.reject(new Error('codex app-server exited'));
    }
  }

  private pushEvent(event: AgentEvent): void {
    if (this.completed) return;
    this.queue.push(event);
    this.wake();
  }

  private emitTerminal(event: AgentEvent): void {
    if (this.completed) return;
    this.queue.push(event);
    this.completed = true;
    this.endStdinIfWritable();
    this.wake();
  }

  private complete(): void {
    this.completed = true;
    this.wake();
  }

  private nextEvent(): Promise<IteratorResult<AgentEvent>> {
    if (this.queue.length > 0) {
      return Promise.resolve({ done: false, value: this.queue.shift()! });
    }
    if (this.completed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private wake(): void {
    while (this.waiters.length > 0) {
      if (this.queue.length > 0) {
        const waiter = this.waiters.shift()!;
        waiter({ done: false, value: this.queue.shift()! });
      } else if (this.completed) {
        const waiter = this.waiters.shift()!;
        waiter({ done: true, value: undefined });
      } else {
        return;
      }
    }
  }

  private exited(): boolean {
    if (this.child.pid === undefined) return true;
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }
}

async function waitForStderrDrain(
  stderr: Readable,
  timeoutMs = STDERR_DRAIN_TIMEOUT_MS,
): Promise<void> {
  if (stderr.closed || stderr.readableEnded) return;
  await once(stderr, 'close', { signal: AbortSignal.timeout(timeoutMs) }).catch(() => {});
}
