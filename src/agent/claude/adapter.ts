import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { log } from '../../core/logger';
import { claudeSessionExists } from '../../session/history';
import {
  isWindowsCommandNotFoundLine,
  mergeProcessEnv,
  spawnProcessTree,
  terminateProcessTree,
  type SpawnedProcessByStdio,
} from '../../platform/spawn';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import {
  CLAUDE_DEFAULT_PERMISSION_MODE,
  type AgentAdapter,
  type AgentBotIdentity,
  type AgentEvent,
  type AgentRun,
  type AgentRunOptions,
} from '../types';
import { createClaudeStreamState, translateEvent } from './stream-json';

export interface ClaudeAdapterOptions {
  binary?: string;
  larkChannel?: LarkChannelEnvContext;
}

type ClaudeChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly displayName = 'Claude Code';

  private readonly binary: string;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: ClaudeAdapterOptions = {}) {
    this.binary = opts.binary ?? 'claude';
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'claude',
      agentName: 'Claude Code',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  hasSession(sessionId: string, cwd: string): Promise<boolean> {
    return claudeSessionExists(cwd, sessionId);
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for ClaudeAdapter.run');
    }

    // The prompt and bridge system prompt must NOT go through argv. On Windows,
    // `claude` resolves to a `claude.cmd` shim and cross-spawn routes it through
    // `cmd.exe /d /s /c`, which interprets `<` and `>` as redirection operators
    // — that silently eats the prompt's `<bridge_context>` XML, so claude runs
    // with an empty request and replies with its default greeting instead of a
    // stream-json response. Pass the prompt via stdin and the appended system
    // prompt via a temp file (the same approach the Codex adapter uses) so no
    // special characters ever reach the shell.
    const systemPrompt = buildBridgeSystemPrompt(this.botIdentity)
      + (opts.appendSystemPrompt ? `\n\n${opts.appendSystemPrompt}` : '');
    const systemPromptFile = writeSystemPromptFile(systemPrompt);

    // `--input-format stream-json` keeps the stdin pipe open for the whole
    // turn. While the turn is running, another user message written to stdin
    // is injected into it natively — Claude Code's real-time steering. We close
    // stdin when the turn's terminal event arrives so the process exits cleanly.
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      opts.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE,
      '--append-system-prompt-file',
      systemPromptFile.path,
    ];
    if (opts.sessionId) args.push('--resume', opts.sessionId);
    if (opts.model) args.push('--model', opts.model);
    if (opts.reasoningEffort) args.push('--effort', opts.reasoningEffort);

    const child = spawnProcessTree(this.binary, args, {
      cwd: opts.cwd,
      env: mergeProcessEnv(process.env, buildLarkChannelEnv(this.larkChannel, opts.callbackToken)),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ClaudeChild;

    log.info('agent', 'spawn', {
      pid: child.pid ?? null,
      cwd: opts.cwd ?? process.cwd(),
      hasSession: Boolean(opts.sessionId),
      promptChars: opts.prompt.length,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    });

    // Listeners MUST be attached synchronously here, before we return.
    // The 'error' and exit-related events can fire in the next tick; if we
    // defer attachment to the async-generator body, those events fire into
    // the void and the generator hangs.
    const stderrChunks: Buffer[] = [];
    let runtimeError: Error | null = null;
    let stderrBuffer = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      stderrBuffer += chunk.toString('utf8');
      let nl = stderrBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = stderrBuffer.slice(0, nl);
        stderrBuffer = stderrBuffer.slice(nl + 1);
        if (line.trim()) log.warn('agent', 'stderr', { line });
        if (isWindowsCommandNotFoundLine(line)) {
          runtimeError = new Error(`failed to spawn claude: ${line.trim()}`);
          child.stdout.destroy();
          terminateProcessTree(child, 'SIGKILL');
        }
        nl = stderrBuffer.indexOf('\n');
      }
    });

    child.on('error', (err) => {
      runtimeError = err;
      systemPromptFile.cleanup();
    });
    child.on('exit', (code, signal) => {
      log.info('agent', 'exit', { pid: child.pid ?? null, code, signal });
      systemPromptFile.cleanup();
    });
    child.stdin.on('error', (err) => {
      log.warn('agent', 'stdin-error', { message: err.message });
    });
    writeUserMessage(child.stdin, opts.prompt);

    // Default 5s if caller didn't specify — claude often has live
    // subprocesses (lark-cli waiting for OAuth, long Bash, etc.) and the
    // old 500ms was nowhere near enough for them to flush state before the
    // SIGKILL cascade. Callers (channel.ts, /doctor) override per-run with
    // a value derived from preferences.
    const stopGraceMs = opts.stopGraceMs ?? 5000;

    // Set as soon as the turn's terminal event is produced (before it is
    // handed to the consumer) or stop/destroy is called, so steering into
    // the teardown window reports false instead of writing into a dead pipe.
    const state = { finished: false };

    return {
      runId: opts.runId,
      events: endStdinOnTerminal(
        createEventStream(child, stderrChunks, () => runtimeError, opts.sessionId, state),
        child.stdin,
        state,
      ),
      steer(prompt: string): boolean {
        if (state.finished) return false;
        if (child.exitCode !== null || child.signalCode !== null) return false;
        return writeUserMessage(child.stdin, prompt);
      },
      destroy() {
        state.finished = true;
        terminateProcessTree(child, 'SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      },
      async stop() {
        state.finished = true;
        if (child.stdin.writable) child.stdin.end();
        if (child.exitCode !== null || child.signalCode !== null) return;
        log.info('agent', 'stop-sigterm', { pid: child.pid ?? null, graceMs: stopGraceMs });
        terminateProcessTree(child, 'SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              log.warn('agent', 'stop-sigkill', {
                pid: child.pid ?? null,
                graceMs: stopGraceMs,
                reason: 'grace-period-expired',
              });
              terminateProcessTree(child, 'SIGKILL');
            }
            resolve();
          }, stopGraceMs);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          const onExit = (): void => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            child.removeListener('exit', onExit);
            resolve(false);
          }, timeoutMs);
          child.once('exit', onExit);
        });
      },
    };
  }
}

function createEventStream(
  child: ClaudeChild,
  stderrChunks: Buffer[],
  getError: () => Error | null,
  resumeId?: string,
  state?: { finished: boolean },
): AsyncIterable<AgentEvent> {
  // 同步消费并缓存输出，避免迟来的消费者错过 line、close 或 exit。
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines: string[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (): void => {
    closed = true;
    wake?.();
  };
  rl.on('line', (line) => {
    if (state && isTerminalRawLine(line)) {
      state.finished = true;
      if (child.stdin.writable) child.stdin.end();
    }
    lines.push(line);
    wake?.();
  });
  rl.once('close', () => {
    if (state) state.finished = true;
    finish();
  });
  child.once('error', () => {
    if (state) state.finished = true;
    resolveExit();
    rl.close();
    finish();
  });
  child.once('exit', () => {
    if (state) state.finished = true;
    resolveExit();
    // 允许管道排空，但后代进程持有写端不能无限阻塞本轮。
    exitTimer = setTimeout(() => {
      child.stdout.destroy();
      rl.close();
      finish();
    }, 100);
    exitTimer.unref();
  });
  return {
    async *[Symbol.asyncIterator]() {
      // A failed --resume can still emit a result. Consumers stop at the first
      // terminal event, so check stderr before yielding it as a successful run.
      let initialized = false;
      const streamState = createClaudeStreamState();
      async function missingResumeError(): Promise<AgentEvent | undefined> {
        if (!resumeId || initialized) return;
        // The two pipes can drain in either order. Never block indefinitely on
        // a subprocess that keeps stderr open after the result.
        if (!child.stderr.closed) {
          await once(child.stderr, 'close', { signal: AbortSignal.timeout(250) }).catch(() => {});
        }
        const message = `No conversation found with session ID: ${resumeId}`;
        const stderrLines = Buffer.concat(stderrChunks).toString('utf8').split('\n');
        if (!stderrLines.some((line) => line.trim() === message)) return;
        return { type: 'error', terminationReason: 'failed', missingSessionId: resumeId, message };
      }

      let index = 0;
      try {
        while (!closed || index < lines.length) {
          if (index === lines.length) {
            lines.length = 0;
            index = 0;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = undefined;
            continue;
          }
          const line = lines[index++]!.trim();
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          for (const event of translateEvent(parsed, streamState)) {
            if (event.type === 'system') initialized = true;
            if ((event.type === 'done' || event.type === 'error') && resumeId && !initialized) {
              yield (await missingResumeError()) ?? event;
              return;
            }
            yield event;
            if (event.type === 'done' || event.type === 'error') return;
          }
        }
        await exited;
        const resumeError = await missingResumeError();
        if (resumeError) {
          yield resumeError;
          return;
        }
        const error = getError();
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        yield {
          type: 'error',
          message: error
            ? `${child.pid ? 'claude runtime error' : 'failed to spawn claude'}: ${error.message}`
            : child.signalCode
              ? `claude terminated by ${child.signalCode}`
              : `claude exited with code ${child.exitCode}${child.exitCode === 0 ? ' without a result' : ''}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`,
          terminationReason: 'failed',
        };
      } finally {
        if (exitTimer) clearTimeout(exitTimer);
        rl.close();
      }
    },
  };
}

function isTerminalRawLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('"result"')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    return Boolean(parsed && typeof parsed === 'object' && parsed.type === 'result');
  } catch {
    return false;
  }
}

function writeUserMessage(stdin: Writable, text: string): boolean {
  if (!stdin.writable) return false;
  const message = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  };
  try {
    stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  } catch {
    return false;
  }
}

async function* endStdinOnTerminal(
  events: AsyncIterable<AgentEvent>,
  stdin: Writable,
  state: { finished: boolean },
): AsyncGenerator<AgentEvent> {
  try {
    for await (const event of events) {
      if (event.type === 'done' || event.type === 'error') {
        state.finished = true;
        if (stdin.writable) stdin.end();
        yield event;
        return;
      }
      yield event;
    }
  } finally {
    state.finished = true;
    if (stdin.writable) stdin.end();
  }
}

/**
 * Persist the appended system prompt to a throwaway temp file so it can be
 * passed via `--append-system-prompt-file` instead of argv. Returns the path
 * plus an idempotent, best-effort cleanup that removes the temp directory.
 */
function writeSystemPromptFile(content: string): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-claude-'));
  const path = join(dir, 'append-system-prompt.md');
  writeFileSync(path, content, 'utf8');
  return {
    path,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort: the OS will reclaim the temp dir eventually
      }
    },
  };
}
