import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AccessMode } from '../../config/permissions';
import { log } from '../../core/logger';
import {
  isWindowsCommandNotFoundLine,
  spawnProcessTree,
  terminateProcessTree,
  type SpawnedProcessByStdio,
} from '../../platform/spawn';
import type { AntigravityRuntimeCommand } from '../command-catalog';
import type { AgentEvent, AgentRun, AgentSteerOptions } from '../types';
import {
  AntigravityAcpEventTranslator,
  isAntigravityAuthError,
  isAntigravityInlineExecutorErrorText,
  isAntigravityInlineUpstreamErrorText,
  isAntigravityMissingSessionError,
  isAntigravityQuotaError,
  isAntigravityTransientExecutorErrorText,
  isAntigravityTransientInlineUpstreamErrorText,
  parseAcpConfigOptions,
  recordValue,
  stringValue,
  truncate,
  type AcpConfigOption,
} from './acp-protocol';
import { AntigravitySubagentTracker } from './subagent-tracker';

export interface AntigravityAcpRunOptions {
  binary: string;
  cwd: string;
  accessMode: AccessMode;
  model?: string;
  reasoningEffort?: string;
  sessionId?: string;
  images?: readonly string[];
  imageInlineMaxBytes?: number;
  subagentPollIntervalMs?: number;
  prompt: string;
  /** Base system prompt to append once per session via `_meta.antigravity.systemPrompt.append`. */
  systemPrompt?: string;
  /** Hash of `systemPrompt` (excluding per-turn deltas), recorded on the `system` event. */
  systemPromptHash?: string;
  /** Previous base hash persisted for `sessionId`; skips resending base prompt when unchanged. */
  lastSystemPromptHash?: string;
  /** Minimal per-turn context delta for slash-command turns (never alters `systemPromptHash`). */
  turnSystemPromptDelta?: string;
  /** Live command catalog calibration hook fed from `available_commands_update`. */
  onAvailableCommands?: (commands: readonly AntigravityRuntimeCommand[]) => void;
  env: NodeJS.ProcessEnv;
  stopGraceMs: number;
  runId: string;
}

type AcpChild = SpawnedProcessByStdio<Writable, Readable, Readable>;
type RequestId = number | string;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

class AcpRpcError extends Error {
  readonly code: number | undefined;
  constructor(code: number | undefined, message: string) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_INIT_TIMEOUT_MS = 45_000;
const STEER_REJECT_WINDOW_MS = 150;
const DEFAULT_IMAGE_INLINE_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_SUBAGENT_POLL_INTERVAL_MS = 1_000;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_STDERR_LINE_CHARS = 8_192;
const STDERR_DRAIN_TIMEOUT_MS = 250;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * One run over the Antigravity CLI ACP (`agy acp`) stdio JSON-RPC 2.0 server.
 *
 * Lifecycle: `initialize` → `session/new|resume` → optional `session/set_mode`
 * → optional `session/set_config_option` (`model`, then re-read
 * `configOptions` before `thought_level`) → `session/prompt`.
 * Live steering re-sends `session/prompt` on the active session; `/stop` sends
 * `session/cancel` and falls back to stdin close / SIGTERM / SIGKILL.
 */
export class AntigravityAcpRun implements AgentRun {
  readonly runId: string;

  private readonly opts: AntigravityAcpRunOptions;
  private readonly child: AcpChild;
  private readonly pendingRequests = new Map<RequestId, PendingRequest>();
  private readonly stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private readonly translator: AntigravityAcpEventTranslator;
  private readonly subagentTracker: AntigravitySubagentTracker;
  private subagentPollTimer: ReturnType<typeof setInterval> | undefined;
  private subagentPollInFlight: Promise<void> | undefined;

  private nextRequestId = 1;
  private sessionId: string | undefined;
  private configOptions: AcpConfigOption[] = [];
  private runtimeError: Error | null = null;
  private promptInFlight = false;
  private inFlightPrompts = 0;
  private lastPromptResult: unknown;
  private lastPromptError: Error | undefined;
  private resolveAllPromptsDone: (() => void) | undefined;
  private sessionReadyPromise: Promise<void> | undefined;
  private resolveSessionReady: (() => void) | undefined;
  private stopPromise: Promise<void> | undefined;
  private stopRequested = false;
  private terminating = false;

  private readonly queue: AgentEvent[] = [];
  private waiters: Array<(result: IteratorResult<AgentEvent>) => void> = [];
  private completed = false;

  constructor(opts: AntigravityAcpRunOptions) {
    this.opts = opts;
    this.runId = opts.runId;
    this.sessionReadyPromise = new Promise<void>((resolve) => {
      this.resolveSessionReady = resolve;
    });
    this.subagentTracker = new AntigravitySubagentTracker((event) => this.pushEvent(event), {
      env: opts.env,
    });
    this.translator = new AntigravityAcpEventTranslator((event) => this.pushEvent(event), {
      onSubagentDispatched: ({ rawInput, rawOutput }) => {
        if (this.subagentTracker.registerDispatch(rawInput, rawOutput)) {
          this.ensureSubagentPolling();
        }
      },
    });

    const args = buildAcpArgs(opts.accessMode);
    this.child = spawnProcessTree(opts.binary, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as AcpChild;

    log.info('agent', 'spawn', {
      agent: 'antigravity',
      transport: 'acp',
      pid: this.child.pid ?? null,
      cwd: opts.cwd,
      accessMode: opts.accessMode,
      hasSession: Boolean(opts.sessionId),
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

  async steer(prompt: string, options?: AgentSteerOptions): Promise<boolean> {
    if (this.completed || this.terminating || this.stopRequested) return false;
    await this.waitForSessionReady(5_000);
    if (!this.sessionId || !this.promptInFlight || this.completed || this.terminating || this.stopRequested) {
      return false;
    }
    const content = await buildPromptContent(
      prompt,
      options?.images,
      this.opts.imageInlineMaxBytes ?? DEFAULT_IMAGE_INLINE_MAX_BYTES,
    );
    if (!this.sessionId || !this.promptInFlight || this.completed || this.terminating || this.stopRequested) {
      return false;
    }
    // On agy 1.6.4 acp, a concurrent session/prompt causes the superseded prompt
    // to resolve immediately (without usage) while the steering prompt owns the
    // remainder of the turn and resolves with final usage when the turn ends.
    this.translator.resetTrailingText();
    let immediateError: Error | undefined;
    const reqPromise = this.trackPromptRequest(
      this.request('session/prompt', { sessionId: this.sessionId, prompt: content }),
      (err) => {
        immediateError = err;
      },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        reqPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STEER_REJECT_WINDOW_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (immediateError) {
      log.warn('antigravity', 'steer-rejected', {
        runId: this.runId,
        sessionId: this.sessionId,
        error: immediateError.message,
      });
      return false;
    }
    log.info('antigravity', 'steered', { runId: this.runId, sessionId: this.sessionId });
    return true;
  }

  private trackPromptRequest(
    promise: Promise<unknown>,
    onError?: (err: Error) => void,
  ): Promise<void> {
    this.inFlightPrompts += 1;
    return promise.then(
      (result) => {
        this.lastPromptResult = result;
        this.translator.emitPromptResultUsage(result);
        this.inFlightPrompts -= 1;
        if (this.inFlightPrompts === 0) {
          this.resolveAllPromptsDone?.();
        }
      },
      (err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        onError?.(error);
        this.inFlightPrompts -= 1;
        if (this.inFlightPrompts === 0) {
          this.lastPromptError = error;
          this.resolveAllPromptsDone?.();
        }
      },
    );
  }

  destroy(): void {
    this.stopRequested = true;
    this.terminating = true;
    this.resolveSessionReady?.();
    this.resolveAllPromptsDone?.();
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
    this.resolveSessionReady?.();
    const graceMs = Math.max(0, this.opts.stopGraceMs);
    const deadline = Date.now() + graceMs;
    const remainingMs = (): number => Math.max(0, deadline - Date.now());

    if (!this.terminating && !this.completed) {
      if (!this.exited() && this.sessionId) {
        this.notify('session/cancel', { sessionId: this.sessionId });
        const cancelWaitMs = Math.min(remainingMs(), Math.max(100, Math.floor(graceMs * 0.4)));
        if (cancelWaitMs > 0) await this.waitForExit(cancelWaitMs);
      }

      if (!this.exited()) {
        this.endStdinIfWritable();
        const eofWaitMs = Math.min(remainingMs(), 400);
        if (eofWaitMs > 0) await this.waitForExit(eofWaitMs);
      }
    } else {
      this.endStdinIfWritable();
    }

    if (!this.exited()) {
      log.warn('agent', 'stop-sigterm', {
        agent: 'antigravity',
        runId: this.runId,
        pid: this.child.pid ?? null,
        graceMs: remainingMs(),
      });
      terminateProcessTree(this.child, 'SIGTERM');
      if (!(await this.waitForExit(remainingMs()))) {
        log.warn('agent', 'stop-sigkill', {
          agent: 'antigravity',
          runId: this.runId,
          pid: this.child.pid ?? null,
          reason: 'grace-period-expired',
        });
        terminateProcessTree(this.child, 'SIGKILL');
      }
    }

    if (!this.completed) {
      this.emitTerminal({
        type: 'done',
        sessionId: this.sessionId,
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

  private async waitForSessionReady(timeoutMs: number): Promise<void> {
    if (this.sessionId || !this.sessionReadyPromise) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.sessionReadyPromise,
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
        if (line.trim()) log.warn('agent', 'stderr', { agent: 'antigravity', line });
        if (isWindowsCommandNotFoundLine(line)) {
          this.runtimeError = new Error(`failed to spawn agy: ${line.trim()}`);
          this.child.stdout.destroy();
          terminateProcessTree(this.child, 'SIGKILL');
        }
        nl = stderrBuffer.indexOf('\n');
      }
      if (stderrBuffer.length > MAX_STDERR_LINE_CHARS) {
        log.warn('agent', 'stderr', { agent: 'antigravity', line: truncate(stderrBuffer, 2_000) });
        stderrBuffer = '';
      }
    });
    this.child.stderr.on('end', () => {
      const tail = stderrBuffer.trim();
      stderrBuffer = '';
      if (tail) log.warn('agent', 'stderr', { agent: 'antigravity', line: tail });
    });

    this.child.on('error', (err) => {
      this.runtimeError = err;
      this.onExit(null, null);
    });
    this.child.on('exit', (code, signal) => {
      log.info('agent', 'exit', { agent: 'antigravity', pid: this.child.pid ?? null, code, signal });
      this.onExit(code, signal);
    });
    this.child.stdin.on('error', (err) => {
      log.warn('agent', 'stdin-error', { agent: 'antigravity', message: err.message });
    });
  }

  private async start(): Promise<void> {
    if (!this.child.pid) {
      if (!this.runtimeError) {
        await once(this.child, 'error', { signal: AbortSignal.timeout(100) }).catch(() => {});
        if (this.completed) return;
      }
      const err = this.runtimeError;
      this.resolveSessionReady?.();
      this.emitTerminal({
        type: 'error',
        message: err ? `failed to spawn agy: ${err.message}` : 'spawn returned no pid',
        terminationReason: 'failed',
      });
      return;
    }

    try {
      await this.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'lark-channel-bridge', version: '0.7.1' },
        },
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      if (this.shouldAbortStart()) return;

      const shouldSendBasePrompt = Boolean(
        this.opts.systemPrompt &&
          (!this.opts.sessionId ||
            !this.opts.systemPromptHash ||
            this.opts.systemPromptHash !== this.opts.lastSystemPromptHash),
      );
      const turnDelta = this.opts.turnSystemPromptDelta?.trim();
      const appendParts = [
        shouldSendBasePrompt ? this.opts.systemPrompt : undefined,
        turnDelta || undefined,
      ].filter((part): part is string => Boolean(part));
      const sessionMeta =
        appendParts.length > 0
          ? { antigravity: { systemPrompt: { append: appendParts.join('\n\n') } } }
          : undefined;

      let sessionResult: unknown;
      if (this.opts.sessionId) {
        try {
          sessionResult = await this.request(
            'session/resume',
            {
              sessionId: this.opts.sessionId,
              cwd: this.opts.cwd,
              mcpServers: [],
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            },
            SESSION_INIT_TIMEOUT_MS,
          );
        } catch (err) {
          if (this.shouldAbortStart()) return;
          if (
            err instanceof AcpRpcError &&
            isAntigravityMissingSessionError(err.code, err.message)
          ) {
            this.terminating = true;
            this.resolveSessionReady?.();
            this.emitTerminal({
              type: 'error',
              message: truncate(err.message, 4096),
              terminationReason: 'failed',
              missingSessionId: this.opts.sessionId,
            });
            this.endStdinIfWritable();
            return;
          }
          throw err;
        }
      } else {
        sessionResult = await this.request(
          'session/new',
          {
            cwd: this.opts.cwd,
            mcpServers: [],
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          },
          SESSION_INIT_TIMEOUT_MS,
        );
      }
      if (this.shouldAbortStart()) return;

      const resultRec = recordValue(sessionResult);
      const sessionId = stringValue(resultRec?.sessionId);
      if (!sessionId) {
        throw new Error('agy acp returned no sessionId');
      }
      this.sessionId = sessionId;
      this.configOptions = parseAcpConfigOptions(resultRec?.configOptions);

      // Fail fast with a retryable error before issuing session/prompt when
      // agy could not fetch its model catalog during session init.
      const modelCatalogOption = this.configOptions.find((o) => o.id === 'model');
      if (!modelCatalogOption || modelCatalogOption.options.length === 0) {
        log.warn('antigravity', 'empty-model-catalog-on-session-init', {
          runId: this.runId,
          sessionId,
          requestedModel: this.opts.model,
          configOptionIds: this.configOptions.map((o) => o.id),
        });
        this.terminating = true;
        this.resolveSessionReady?.();
        this.emitTerminal({
          type: 'error',
          message:
            'Antigravity 启动时未能拉取可用模型目录（通常由代理或网络瞬断引起），请检查代理或稍后重试。',
          rawError:
            'ACP session initialized with empty model configOptions (loadCodeAssist / fetchAvailableModels likely failed)',
          terminationReason: 'failed',
          retryable: true,
        });
        this.endStdinIfWritable();
        return;
      }

      await this.subagentTracker.attachParentSession(sessionId);

      const appliedPromptHash = shouldSendBasePrompt
        ? this.opts.systemPromptHash
        : this.opts.lastSystemPromptHash;

      this.pushEvent({
        type: 'system',
        sessionId,
        cwd: this.opts.cwd,
        ...(appliedPromptHash ? { systemPromptHash: appliedPromptHash } : {}),
      });

      // Set permission mode for non-full access tiers.
      if (this.opts.accessMode === 'workspace') {
        await this.request(
          'session/set_mode',
          { sessionId, modeId: 'accept-edits' },
          DEFAULT_REQUEST_TIMEOUT_MS,
        );
      } else if (this.opts.accessMode === 'read-only') {
        await this.request(
          'session/set_mode',
          { sessionId, modeId: 'plan' },
          DEFAULT_REQUEST_TIMEOUT_MS,
        );
      }
      if (this.shouldAbortStart()) return;

      // Apply model first; agy returns updated configOptions (e.g. omitting
      // thought_level for Orchestrator models), so we MUST re-read before
      // deciding whether to apply thought_level.
      if (this.opts.model) {
        const modelOption = this.configOptions.find((o) => o.id === 'model');
        const supported = modelOption?.options.some((c) => c.value === this.opts.model);
        if (supported) {
          const cfgResult = await this.request(
            'session/set_config_option',
            { sessionId, configId: 'model', value: this.opts.model },
            DEFAULT_REQUEST_TIMEOUT_MS,
          );
          const updated = parseAcpConfigOptions(recordValue(cfgResult)?.configOptions);
          if (updated.length > 0) this.configOptions = updated;
        } else {
          log.warn('antigravity', 'model-unsupported-fallback', {
            runId: this.runId,
            requestedModel: this.opts.model,
          });
        }
      }
      if (this.shouldAbortStart()) return;

      if (this.opts.reasoningEffort) {
        const effortOption = this.configOptions.find((o) => o.id === 'thought_level');
        const supported = effortOption?.options.some(
          (c) => c.value === this.opts.reasoningEffort,
        );
        if (supported) {
          const cfgResult = await this.request(
            'session/set_config_option',
            { sessionId, configId: 'thought_level', value: this.opts.reasoningEffort },
            DEFAULT_REQUEST_TIMEOUT_MS,
          );
          const updated = parseAcpConfigOptions(recordValue(cfgResult)?.configOptions);
          if (updated.length > 0) this.configOptions = updated;
        } else {
          log.warn('antigravity', 'thought-level-unsupported-skipped', {
            runId: this.runId,
            model: this.opts.model,
            effort: this.opts.reasoningEffort,
          });
        }
      }
      if (this.shouldAbortStart()) return;

      const content = await buildPromptContent(
        this.opts.prompt,
        this.opts.images,
        this.opts.imageInlineMaxBytes ?? DEFAULT_IMAGE_INLINE_MAX_BYTES,
      );
      if (this.shouldAbortStart()) return;

      const allPromptsDone = new Promise<void>((resolve) => {
        this.resolveAllPromptsDone = resolve;
      });
      this.promptInFlight = true;
      this.resolveSessionReady?.();

      void this.trackPromptRequest(
        this.request('session/prompt', { sessionId, prompt: content }),
      );
      await allPromptsDone;
      this.promptInFlight = false;
      this.resolveAllPromptsDone = undefined;

      if (this.lastPromptError) {
        const err = this.lastPromptError;
        this.lastPromptError = undefined;
        throw err;
      }

      if (this.completed) return;

      await this.drainSubagents();

      const stopReason = stringValue(recordValue(this.lastPromptResult)?.stopReason);
      const finalText = this.translator.consumeFinalText();
      const hasNonText = this.translator.hasNonTextActivity();
      if (
        stopReason !== 'cancelled' &&
        !this.stopRequested &&
        finalText &&
        ((!hasNonText && isAntigravityInlineExecutorErrorText(finalText)) ||
          isAntigravityInlineUpstreamErrorText(finalText))
      ) {
        log.warn('antigravity', 'inline-fatal-error', {
          runId: this.runId,
          sessionId,
          hasNonTextActivity: hasNonText,
          error: truncate(finalText, 500),
        });
        const isModelCatalogSymptom =
          !hasNonText && isAntigravityTransientExecutorErrorText(finalText);
        const isAuth = isAntigravityAuthError(undefined, finalText);
        const isQuota = !isAuth && isAntigravityQuotaError(undefined, finalText);
        const isTransientUpstream =
          !hasNonText &&
          !isAuth &&
          !isQuota &&
          isAntigravityTransientInlineUpstreamErrorText(finalText);
        const userMessage = formatAntigravityErrorMessage({
          isAuth,
          isQuota,
          isModelCatalogSymptom,
          message: finalText,
          combined: finalText,
        });
        this.terminating = true;
        this.emitTerminal({
          type: 'error',
          message: userMessage,
          rawError: truncate(finalText, 4096),
          terminationReason: 'failed',
          retryable: isModelCatalogSymptom || isTransientUpstream,
        });
        this.endStdinIfWritable();
        return;
      }
      if (finalText) {
        this.pushEvent({ type: 'final_text', content: finalText });
      }
      this.terminating = true;
      this.emitTerminal({
        type: 'done',
        sessionId,
        terminationReason: stopReason === 'cancelled' || this.stopRequested ? 'interrupted' : 'normal',
      });
      this.endStdinIfWritable();
    } catch (err) {
      this.promptInFlight = false;
      this.resolveSessionReady?.();
      if (this.completed) return;
      if (this.stopRequested) {
        this.emitTerminal({
          type: 'done',
          sessionId: this.sessionId,
          terminationReason: 'interrupted',
        });
        return;
      }
      this.terminating = true;
      await this.drainSubagents();
      const message = err instanceof Error ? err.message : String(err);
      const rpcCode = err instanceof AcpRpcError ? err.code : undefined;
      const isAuth = isAntigravityAuthError(rpcCode, message);
      const isMissing = this.opts.sessionId
        ? isAntigravityMissingSessionError(rpcCode, message)
        : false;
      const stderr = await this.drainStderr();
      const combined = stderr ? `${message}\n${stderr}` : message;
      const isQuota = !isAuth && !isMissing && isAntigravityQuotaError(rpcCode, combined);
      const userMessage = formatAntigravityErrorMessage({
        isAuth,
        isQuota,
        isModelCatalogSymptom: false,
        message,
        combined,
      });
      this.emitTerminal({
        type: 'error',
        message: userMessage,
        terminationReason: 'failed',
        ...(stderr ? { rawError: stderr } : {}),
        ...(isMissing ? { missingSessionId: this.opts.sessionId } : {}),
        retryable: !isAuth && !isMissing && !isQuota && isTransientTransportError(err),
      });
      this.endStdinIfWritable();
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const rec = recordValue(parsed);
      if (!rec) return;
      msg = rec;
    } catch {
      log.warn('antigravity', 'unparseable-stdout', { line: truncate(trimmed, 300) });
      return;
    }

    // Response to one of our outgoing requests.
    if (msg.id !== undefined && !msg.method) {
      const id = msg.id as RequestId;
      const pending = this.pendingRequests.get(id);
      if (!pending) return;
      this.pendingRequests.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        const errRec = recordValue(msg.error);
        const code = typeof errRec?.code === 'number' ? errRec.code : undefined;
        const message = stringValue(errRec?.message) ?? JSON.stringify(msg.error);
        pending.reject(new AcpRpcError(code, message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const method = stringValue(msg.method);
    if (!method) return;

    // Server-to-client request (expects a response).
    if (msg.id !== undefined) {
      this.handleServerRequest(msg.id as RequestId, method, msg.params);
      return;
    }

    // Notification.
    if (method === 'session/update') {
      const update = recordValue(recordValue(msg.params)?.update) ?? recordValue(msg.params);
      if (
        stringValue(update?.sessionUpdate) === 'available_commands_update' &&
        Array.isArray(update?.availableCommands)
      ) {
        const parsed = update.availableCommands
          .map((item) => {
            const rec = recordValue(item);
            const name = stringValue(rec?.name)?.trim();
            if (!name) return undefined;
            const description = stringValue(rec?.description)?.trim();
            return { name, ...(description ? { description } : {}) };
          })
          .filter((item): item is AntigravityRuntimeCommand => Boolean(item));
        if (parsed.length > 0) {
          this.opts.onAvailableCommands?.(parsed);
        }
      }
      this.translator.handleSessionUpdate(msg.params);
    }
  }

  private handleServerRequest(id: RequestId, method: string, params: unknown): void {
    if (method === 'session/request_permission') {
      // Never return -32601. In non-full modes return structured cancel/deny.
      if (this.opts.accessMode === 'full') {
        // Should not normally arrive under --dangerously-skip-permissions;
        // still answer cleanly with allow_once when available or cancelled.
        const options = recordValue(params)?.options;
        const allow = Array.isArray(options)
          ? options.find((opt) => {
              const kind = stringValue(recordValue(opt)?.kind);
              return kind === 'allow_once' || kind === 'allow_always';
            })
          : undefined;
        const optionId = stringValue(recordValue(allow)?.optionId);
        this.writeJson({
          jsonrpc: '2.0',
          id,
          result: optionId
            ? { outcome: { outcome: 'selected', optionId } }
            : { outcome: { outcome: 'cancelled' } },
        });
        return;
      }
      this.writeJson({
        jsonrpc: '2.0',
        id,
        result: { outcome: { outcome: 'cancelled' } },
      });
      return;
    }
    this.writeJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not supported by bridge: ${method}` },
    });
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.completed || this.terminating || this.exited()) {
      return Promise.reject(new Error(`cannot send ${method}: agy acp process is closed`));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.pendingRequests.delete(id);
          reject(new Error(`agy acp request timed out: ${method} (${timeoutMs}ms)`));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      this.pendingRequests.set(id, pending);
      if (!this.writeJson({ jsonrpc: '2.0', id, method, params })) {
        this.pendingRequests.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        reject(new Error(`failed to write ${method}: stdin closed`));
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  private writeJson(payload: unknown): boolean {
    if (this.child.stdin.destroyed || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.resolveSessionReady?.();
    const stderr = this.stderrText();
    this.rejectPending(new Error(`agy acp exited (${code ?? signal ?? 'unknown'})`));
    if (this.completed) return;
    if (this.stopRequested) {
      this.emitTerminal({
        type: 'done',
        sessionId: this.sessionId,
        terminationReason: 'interrupted',
      });
      return;
    }
    const detail = stderr || this.runtimeError?.message || `exit code ${code ?? signal ?? 'unknown'}`;
    this.emitTerminal({
      type: 'error',
      message: `agy acp exited unexpectedly: ${truncate(detail, 2000)}`,
      terminationReason: 'failed',
      ...(stderr ? { rawError: stderr } : {}),
      retryable: !isAntigravityAuthError(undefined, detail),
    });
  }

  private rejectPending(err = new Error('agy acp terminated')): void {
    for (const [id, pending] of this.pendingRequests) {
      this.pendingRequests.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString('utf8').trim();
  }

  private async drainStderr(): Promise<string> {
    if (!this.child.stderr.destroyed && !this.exited()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STDERR_DRAIN_TIMEOUT_MS);
        timer.unref?.();
        this.child.stderr.once('end', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.stderrText();
  }

  private shouldAbortStart(): boolean {
    return this.completed || this.stopRequested || this.terminating;
  }

  private exited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private endStdinIfWritable(): void {
    try {
      if (!this.child.stdin.destroyed && this.child.stdin.writable) {
        this.child.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }
  }

  private emitTerminal(event: AgentEvent): void {
    if (this.completed) return;
    this.pushEvent(event);
    this.complete();
  }

  private pushEvent(event: AgentEvent): void {
    if (this.completed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.push(event);
    }
  }

  private ensureSubagentPolling(): void {
    if (this.completed || this.terminating) return;
    this.triggerSubagentPoll();
    if (this.subagentPollTimer) return;
    const intervalMs = this.opts.subagentPollIntervalMs ?? DEFAULT_SUBAGENT_POLL_INTERVAL_MS;
    this.subagentPollTimer = setInterval(() => {
      this.triggerSubagentPoll();
    }, intervalMs);
    this.subagentPollTimer.unref?.();
  }

  private triggerSubagentPoll(): void {
    if (this.subagentPollInFlight || this.completed || this.terminating) return;
    this.subagentPollInFlight = this.subagentTracker
      .poll()
      .catch(() => {})
      .finally(() => {
        this.subagentPollInFlight = undefined;
        if (!this.subagentTracker.hasActive()) {
          this.stopSubagentPolling();
        }
      });
  }

  private async drainSubagents(): Promise<void> {
    this.stopSubagentPolling();
    if (this.subagentPollInFlight) {
      await this.subagentPollInFlight;
    }
    if (this.subagentTracker.hasActive()) {
      await this.subagentTracker.poll().catch(() => {});
    }
    this.subagentTracker.dispose();
  }

  private stopSubagentPolling(): void {
    if (this.subagentPollTimer) {
      clearInterval(this.subagentPollTimer);
      this.subagentPollTimer = undefined;
    }
  }

  private complete(): void {
    if (this.completed) return;
    this.completed = true;
    this.stopSubagentPolling();
    this.subagentTracker.dispose();
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ value: undefined, done: true });
    }
  }

  private nextEvent(): Promise<IteratorResult<AgentEvent>> {
    if (this.queue.length > 0) {
      return Promise.resolve({ value: this.queue.shift()!, done: false });
    }
    if (this.completed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

export function buildAcpArgs(accessMode: AccessMode): string[] {
  switch (accessMode) {
    case 'full':
      return ['acp', '--dangerously-skip-permissions'];
    case 'workspace':
      return ['acp', '--sandbox'];
    case 'read-only':
      return ['acp'];
  }
}

async function buildPromptContent(
  prompt: string,
  images: readonly string[] | undefined,
  maxInlineBytes: number,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  const fallbackPaths: string[] = [];

  if (images && images.length > 0) {
    for (const imgPath of images) {
      const mimeType = IMAGE_MIME_BY_EXT[extname(imgPath).toLowerCase()];
      if (!mimeType) {
        fallbackPaths.push(imgPath);
        continue;
      }
      try {
        const info = await stat(imgPath);
        if (!info.isFile() || info.size <= 0 || info.size > maxInlineBytes) {
          fallbackPaths.push(imgPath);
          continue;
        }
        const buf = await readFile(imgPath);
        blocks.push({
          type: 'image',
          mimeType,
          data: buf.toString('base64'),
        });
      } catch {
        fallbackPaths.push(imgPath);
      }
    }
  }

  const missingFallbackPaths = fallbackPaths.filter((p) => !prompt.includes(p));
  const text =
    missingFallbackPaths.length > 0
      ? `${prompt}\n\n[本地图片附件路径（请直接读取）]\n${missingFallbackPaths.map((p) => `- ${p}`).join('\n')}`
      : prompt;
  blocks.unshift({ type: 'text', text });
  return blocks;
}

function isTransientTransportError(err: unknown): boolean {
  if (err instanceof AcpRpcError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /exited|stdin closed|broken pipe|EPIPE|ECONNRESET|timed out/i.test(msg);
}

function formatAntigravityErrorMessage(input: {
  isAuth: boolean;
  isQuota: boolean;
  isModelCatalogSymptom: boolean;
  message: string;
  combined: string;
}): string {
  if (input.isModelCatalogSymptom) {
    return `Antigravity 执行器初始化失败（模型目录未就绪，常见于代理或网络抖动）：${truncate(input.message, 500)}`;
  }
  if (input.isAuth) {
    return `Antigravity CLI 未登录，请先运行 \`agy login\` 后重试（${truncate(input.message, 500)}）`;
  }
  if (input.isQuota) {
    return `${truncate(input.combined, 3900)}\n提示：可能触发账号限流或配额不足，可发送 \`/usage\` 查看账号剩余配额与重置时间。`;
  }
  return truncate(input.combined, 4096);
}
