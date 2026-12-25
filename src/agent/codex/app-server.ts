import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import type { AgentEvent, AgentRun, AgentSteerOptions } from '../types';
import { enrichCodexError, isMissingCodexThreadError } from './error-diagnostics';

export interface CodexAppServerOptions {
  binary: string;
  cwd: string;
  sandbox: SandboxMode;
  model?: string;
  reasoningEffort?: string;
  threadId?: string;
  images?: readonly string[];
  prompt: string;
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

interface NormalizedFileChange {
  path: string;
  kind: string;
  movePath?: string;
}

class AppServerRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppServerRpcError';
  }
}

/** Upper bound for ordinary JSON-RPC round trips (initialize/thread/turn). */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Steer and interrupt responses are ack-only; a slow one means the turn is gone. */
const STEER_REQUEST_TIMEOUT_MS = 10_000;
/** Cap on how long steer()/stop() wait for an in-flight turn/start ack. */
const TURN_START_WAIT_MS = 5_000;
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
  private readonly startedItems = new Set<string>();
  private readonly streamedReasoningIds = new Set<string>();
  private readonly pendingReasoningSeparator = new Set<string>();
  private readonly recentNonTerminalErrors: string[] = [];

  private nextRequestId = 1;
  private runtimeError: Error | null = null;
  private lastNonTerminalError: string | undefined;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  /** Resolves once turn/start has been acknowledged (or rejected). */
  private turnStartPromise: Promise<void> | undefined;
  private pendingAgentMessage: string | undefined;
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
    const args = [
      'app-server',
      '-c',
      'shell_environment_policy.inherit="all"',
      ...(opts.reasoningEffort
        ? ['-c', `model_reasoning_effort=${JSON.stringify(opts.reasoningEffort)}`]
        : []),
    ];
    this.child = spawnProcess(opts.binary, args, {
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
          if (this.child.stdin.writable) this.child.stdin.end();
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
    if (this.child.pid !== undefined) {
      this.child.kill('SIGKILL');
    }
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.stdin.destroy();
    this.complete();
  }

  async stop(): Promise<void> {
    if (this.exited()) {
      this.complete();
      return;
    }
    this.stopRequested = true;
    await this.waitForTurnStart(Math.min(this.opts.stopGraceMs, TURN_START_WAIT_MS));
    if (this.threadId && this.activeTurnId) {
      void this.request(
        'turn/interrupt',
        {
          threadId: this.threadId,
          turnId: this.activeTurnId,
        },
        STEER_REQUEST_TIMEOUT_MS,
      ).catch(() => {
        /* process shutdown follows */
      });
    }
    const graceMs = this.opts.stopGraceMs;
    if (!(await this.waitForExit(graceMs))) {
      if (this.child.stdin.writable) this.child.stdin.end();
      log.warn('agent', 'stop-sigterm', {
        runId: this.runId,
        pid: this.child.pid ?? null,
        graceMs,
      });
      if (this.child.pid !== undefined) this.child.kill('SIGTERM');
      if (!(await this.waitForExit(Math.min(graceMs, 1_000)))) {
        log.warn('agent', 'stop-sigkill', {
          runId: this.runId,
          pid: this.child.pid ?? null,
          reason: 'grace-period-expired',
        });
        if (this.child.pid !== undefined) this.child.kill('SIGKILL');
      }
    }
    if (!this.completed) {
      this.flushPendingAgentMessageAsText();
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
          if (this.child.pid !== undefined) this.child.kill();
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
      if (this.stopRequested || this.completed || this.terminating) return;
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
          if (this.stopRequested || this.completed || this.terminating) return;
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
      if (this.stopRequested || this.completed || this.terminating) return;

      const threadId = stringValue(recordValue(recordValue(threadResult)?.thread)?.id);
      if (!threadId) throw new Error('codex app-server returned no thread id');
      this.threadId = threadId;
      this.pushEvent({ type: 'system', threadId });

      const input: unknown[] = [
        { type: 'text', text: this.opts.prompt, text_elements: [] },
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
      if (this.stopRequested || this.completed || this.terminating) return;
      const rawMessage = errorText(err) ?? 'unknown error';
      await this.emitEnrichedFailure(rawMessage, false, true);
    }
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
      this.handleNotification(method, message.params);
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

  private handleNotification(method: string, params: unknown): void {
    if (this.completed || this.terminating) return;
    switch (method) {
      case 'turn/started': {
        const turnId = stringValue(recordValue(recordValue(params)?.turn)?.id);
        if (turnId) this.activeTurnId = turnId;
        return;
      }
      case 'item/reasoning/summaryPartAdded': {
        const rec = recordValue(params);
        const itemId = stringValue(rec?.itemId ?? rec?.item_id);
        if (itemId && this.streamedReasoningIds.has(itemId)) {
          this.pendingReasoningSeparator.add(itemId);
        }
        return;
      }
      case 'item/reasoning/summaryTextDelta':
        this.handleReasoningSummaryDelta(params);
        return;
      case 'item/started':
        this.handleItemStarted(params);
        return;
      case 'item/completed':
        this.handleItemCompleted(params);
        return;
      case 'turn/completed':
        this.handleTurnCompleted(params);
        return;
      case 'thread/tokenUsage/updated':
        this.handleUsage(params);
        return;
      case 'error': {
        const message = errorText(params) ?? 'codex error';
        this.recordNonTerminalError(message);
        log.warn('codex', 'error-notification', { message: truncate(message, 500) });
        return;
      }
      default:
        return;
    }
  }

  private handleReasoningSummaryDelta(params: unknown): void {
    const rec = recordValue(params);
    if (!rec) return;
    const itemId = stringValue(rec.itemId ?? rec.item_id);
    const delta = stringValue(rec.delta ?? rec.textDelta ?? rec.text);
    if (!delta) return;
    this.flushPendingAgentMessageAsText();
    const needsSeparator = itemId ? this.pendingReasoningSeparator.delete(itemId) : false;
    if (itemId) this.streamedReasoningIds.add(itemId);
    this.pushEvent({ type: 'thinking', delta: needsSeparator ? `\n\n${delta}` : delta });
  }

  private handleUsage(params: unknown): void {
    const record = recordValue(params);
    if (!record) return;
    const usage = recordValue(record.tokenUsage) ?? recordValue(record.usage);
    if (!usage) return;
    const totals = recordValue(usage.total) ?? recordValue(usage.last) ?? usage;
    const inputTokens = numberValue(totals.inputTokens ?? totals.input_tokens);
    const outputTokens = numberValue(totals.outputTokens ?? totals.output_tokens);
    const cachedInputTokens = numberValue(
      totals.cachedInputTokens ?? totals.cached_input_tokens,
    );
    const reasoningOutputTokens = numberValue(
      totals.reasoningOutputTokens ?? totals.reasoning_output_tokens,
    );
    const costUsd = numberValue(totals.costUsd ?? totals.cost_usd);
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cachedInputTokens === undefined &&
      reasoningOutputTokens === undefined &&
      costUsd === undefined
    ) {
      return;
    }
    this.pushEvent({
      type: 'usage',
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  }

  private handleItemStarted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item) return;
    const type = stringValue(item.type);
    const id = stringValue(item.id);
    if (!id) return;

    if (type === 'commandExecution' || type === 'command_execution') {
      this.flushPendingAgentMessageAsText();
      this.startedItems.add(id);
      this.pushEvent({
        type: 'tool_use',
        id,
        name: 'command_execution',
        input: { command: stringValue(item.command) ?? '' },
      });
      return;
    }

    if (type === 'fileChange' || type === 'file_change') {
      this.flushPendingAgentMessageAsText();
      const changes = normalizeFileChanges(item.changes);
      this.startedItems.add(id);
      this.pushEvent({
        type: 'tool_use',
        id,
        name: 'file_change',
        input: buildFileChangeToolInput(changes),
      });
    }
  }

  private handleItemCompleted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item) return;
    const type = stringValue(item.type);

    if (type === 'error') {
      const message = stringValue(item.message ?? item.text);
      if (message) this.recordNonTerminalError(message);
      return;
    }
    if (type === 'agentMessage' || type === 'agent_message') {
      const text = stringValue(item.text ?? item.message);
      if (text) this.queueAgentMessage(text);
      return;
    }
    if (type === 'reasoning') {
      const id = stringValue(item.id);
      const alreadyStreamed = id ? this.streamedReasoningIds.has(id) : false;
      if (id) {
        this.streamedReasoningIds.delete(id);
        this.pendingReasoningSeparator.delete(id);
      }
      if (!alreadyStreamed) {
        const summary = extractReasoningSummary(item);
        if (summary) {
          this.flushPendingAgentMessageAsText();
          this.pushEvent({ type: 'thinking', delta: summary });
        }
      }
      return;
    }

    const id = stringValue(item.id);
    if (!id) return;

    if (type === 'commandExecution' || type === 'command_execution') {
      this.flushPendingAgentMessageAsText();
      if (!this.startedItems.has(id)) {
        this.pushEvent({
          type: 'tool_use',
          id,
          name: 'command_execution',
          input: { command: stringValue(item.command) ?? '' },
        });
      }
      this.startedItems.delete(id);
      const exitCode = numberValue(item.exitCode ?? item.exit_code);
      const status = stringValue(item.status)?.toLowerCase();
      const isError =
        (exitCode !== undefined && exitCode !== 0) ||
        status === 'failed' ||
        status === 'declined';
      this.pushEvent({
        type: 'tool_result',
        id,
        output:
          stringValue(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout) ??
          '',
        isError,
      });
      return;
    }

    if (type === 'fileChange' || type === 'file_change') {
      this.flushPendingAgentMessageAsText();
      const changes = normalizeFileChanges(item.changes);
      const status = stringValue(item.status)?.toLowerCase();
      const isError = status === 'failed' || status === 'declined';
      if (!this.startedItems.has(id)) {
        this.pushEvent({
          type: 'tool_use',
          id,
          name: 'file_change',
          input: buildFileChangeToolInput(changes),
        });
      }
      this.startedItems.delete(id);
      const writtenFiles = isError ? [] : extractWrittenFiles(changes);
      this.pushEvent({
        type: 'tool_result',
        id,
        output: formatFileChangeOutput(changes, status),
        isError,
        ...(writtenFiles.length > 0 ? { writtenFiles } : {}),
      });
    }
  }

  private handleTurnCompleted(params: unknown): void {
    if (this.completed || this.terminating) return;
    const turn = recordValue(recordValue(params)?.turn);
    const status = stringValue(turn?.status);
    if (status === 'failed') {
      const message =
        errorText(turn?.error) ?? this.lastNonTerminalError ?? 'codex turn failed';
      void this.emitEnrichedFailure(message, false, false);
      return;
    }
    const interrupted = status === 'interrupted' || this.stopRequested;
    if (interrupted) {
      this.flushPendingAgentMessageAsText();
    } else if (this.pendingAgentMessage) {
      const pending = this.pendingAgentMessage;
      this.pendingAgentMessage = undefined;
      this.pushEvent({ type: 'final_text', content: pending });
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
    if (this.child.stdin.writable) this.child.stdin.end();
    await waitForStderrDrain(this.child.stderr);
    if (this.completed) return;
    if (this.stopRequested) {
      this.flushPendingAgentMessageAsText();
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
    this.flushPendingAgentMessageAsText();
    this.emitTerminal({
      type: 'error',
      message: truncate(enriched.message, 4096),
      terminationReason: 'failed',
      ...(enriched.rawError ? { rawError: truncate(enriched.rawError, 4096) } : {}),
      ...(enriched.retryable ? { retryable: true } : {}),
    });
    if (killIfAlive && this.child.pid !== undefined && !this.exited()) {
      this.child.kill('SIGTERM');
    }
  }

  private queueAgentMessage(message: string): void {
    if (message === this.pendingAgentMessage) return;
    this.flushPendingAgentMessageAsText();
    this.pendingAgentMessage = message;
  }

  private flushPendingAgentMessageAsText(): void {
    if (!this.pendingAgentMessage) return;
    const pending = this.pendingAgentMessage;
    this.pendingAgentMessage = undefined;
    this.pushEvent({ type: 'text', delta: pending });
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
      this.flushPendingAgentMessageAsText();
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
    if (this.child.stdin.writable) this.child.stdin.end();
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

function normalizeFileChanges(raw: unknown): NormalizedFileChange[] {
  if (!Array.isArray(raw)) return [];
  const changes: NormalizedFileChange[] = [];
  for (const entry of raw) {
    const rec = recordValue(entry);
    if (!rec) continue;
    const path = stringValue(rec.path);
    if (!path) continue;
    const { kind, movePath } = normalizeChangeKind(rec.kind, rec.move_path ?? rec.movePath);
    changes.push({
      path,
      kind,
      ...(movePath ? { movePath } : {}),
    });
  }
  return changes;
}

function normalizeChangeKind(
  rawKind: unknown,
  rawMovePath: unknown,
): { kind: string; movePath?: string } {
  const directMovePath = stringValue(rawMovePath);
  if (typeof rawKind === 'string') {
    return {
      kind: rawKind.toLowerCase(),
      ...(directMovePath ? { movePath: directMovePath } : {}),
    };
  }
  const obj = recordValue(rawKind);
  if (obj) {
    const type = stringValue(obj.type)?.toLowerCase() ?? 'update';
    const nestedMovePath = stringValue(obj.move_path ?? obj.movePath) ?? directMovePath;
    return {
      kind: type,
      ...(nestedMovePath ? { movePath: nestedMovePath } : {}),
    };
  }
  return {
    kind: 'update',
    ...(directMovePath ? { movePath: directMovePath } : {}),
  };
}

function buildFileChangeToolInput(changes: readonly NormalizedFileChange[]): {
  changes: Array<{ path: string; kind: string; move_path?: string }>;
} {
  return {
    changes: changes.map((c) => ({
      path: c.path,
      kind: c.kind,
      ...(c.movePath ? { move_path: c.movePath } : {}),
    })),
  };
}

function extractWrittenFiles(changes: readonly NormalizedFileChange[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (change.kind === 'delete') continue;
    const target = change.movePath ?? change.path;
    if (!target || seen.has(target)) continue;
    seen.add(target);
    files.push(target);
  }
  return files;
}

function formatFileChangeOutput(changes: readonly NormalizedFileChange[], status?: string): string {
  const lines = changes.map((change) =>
    change.movePath
      ? `${change.kind}: ${change.path} -> ${change.movePath}`
      : `${change.kind}: ${change.path}`,
  );
  if (lines.length === 0) return status ? `status: ${status}` : '';
  return lines.join('\n');
}

function extractReasoningSummary(item: Record<string, unknown>): string {
  const summary = item.summary;
  if (typeof summary === 'string') return summary.trim();
  if (Array.isArray(summary)) {
    return summary
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map((part) => part.trim())
      .join('\n\n');
  }
  const fallback = stringValue(item.text);
  return fallback ? fallback.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function errorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const record = recordValue(value);
  if (!record) return undefined;
  const direct = stringValue(record.message) ?? stringValue(record.error);
  if (direct) return direct;
  return errorText(record.error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function isWindowsCommandNotFoundLine(line: string): boolean {
  return (
    process.platform === 'win32' &&
    /is not recognized as an internal or external command|operable program or batch file/i.test(line)
  );
}
