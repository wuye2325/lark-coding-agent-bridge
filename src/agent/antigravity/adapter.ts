import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { AccessMode } from '../../config/permissions';
import { mergeProcessEnv } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { AgentPreflightError, checkAgentAvailability, type AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { AntigravityAcpRun } from './acp-run';
import { AGY_PROBE_ENV, antigravitySessionExists, resolveAntigravityBinary } from './binary';

export interface AntigravityAdapterOptions {
  binaryPath?: string;
  accessMode?: AccessMode;
  stopGraceMs?: number;
  imageInlineMaxBytes?: number;
  larkChannel?: LarkChannelEnvContext;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly displayName = 'Antigravity CLI';

  private readonly savedBinaryPath: string | undefined;
  private readonly defaultAccessMode: AccessMode;
  private readonly defaultStopGraceMs: number;
  private readonly imageInlineMaxBytes: number | undefined;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private resolvedBinary: string | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: AntigravityAdapterOptions = {}) {
    this.savedBinaryPath = opts.binaryPath;
    this.defaultAccessMode = opts.accessMode ?? 'full';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.imageInlineMaxBytes = opts.imageInlineMaxBytes;
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    let binary: string;
    try {
      binary = await resolveAntigravityBinary(this.savedBinaryPath);
      this.resolvedBinary = binary;
    } catch (err) {
      const diagnostic = {
        code: 'agent-binary-not-found' as const,
        agentId: 'antigravity' as const,
        agentName: this.displayName,
        command: this.savedBinaryPath ?? 'agy',
        stderrExcerpt: err instanceof Error ? err.message.slice(0, 500) : undefined,
      };
      return {
        ok: false,
        diagnostic,
        error: new AgentPreflightError(diagnostic, err instanceof Error ? err.message : undefined),
      };
    }

    const versionCheck = await checkAgentAvailability({
      agentId: 'antigravity',
      agentName: this.displayName,
      command: binary,
      binaryPath: binary,
      env: mergeProcessEnv(process.env, AGY_PROBE_ENV),
    });
    if (!versionCheck.ok) return versionCheck;

    const authCheck = await checkAntigravityAuth(binary, this.displayName);
    if (!authCheck.ok) return authCheck;

    return versionCheck;
  }

  async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'antigravity binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  async hasSession(sessionId: string): Promise<boolean> {
    return antigravitySessionExists(sessionId);
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for AntigravityAdapter.run');
    }
    const binary = this.resolvedBinary ?? this.savedBinaryPath ?? 'agy';
    const systemPrompt =
      buildBridgeSystemPrompt(this.botIdentity) +
      (opts.appendSystemPrompt ? `\n\n${opts.appendSystemPrompt}` : '');
    const systemPromptHash = createHash('sha256').update(systemPrompt).digest('hex');

    const envOverrides: NodeJS.ProcessEnv = {
      ...buildLarkChannelEnv(this.larkChannel, opts.callbackToken),
      ...AGY_PROBE_ENV,
    };

    return new AntigravityAcpRun({
      binary,
      cwd: opts.cwd,
      accessMode: opts.accessMode ?? this.defaultAccessMode,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.images && opts.images.length > 0 ? { images: opts.images } : {}),
      ...(this.imageInlineMaxBytes !== undefined
        ? { imageInlineMaxBytes: this.imageInlineMaxBytes }
        : {}),
      prompt: opts.prompt,
      systemPrompt,
      systemPromptHash,
      ...(opts.lastSystemPromptHash ? { lastSystemPromptHash: opts.lastSystemPromptHash } : {}),
      env: mergeProcessEnv(process.env, envOverrides),
      stopGraceMs: opts.stopGraceMs ?? this.defaultStopGraceMs,
      runId: opts.runId,
    });
  }
}

function checkAntigravityAuth(binary: string, agentName: string): Promise<AgentAvailability> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ['login', '--status'],
      {
        env: mergeProcessEnv(process.env, AGY_PROBE_ENV),
        timeout: 8_000,
      },
      (err, stdout, stderr) => {
        const out = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
        const looksSignedIn = !err && /signed in|logged in|authenticated/i.test(out);
        const looksLoggedOut = /not signed in|not logged in|unauthenticated|please log in|sign in/i.test(out);
        if (looksSignedIn || (!err && !looksLoggedOut)) {
          resolve({ ok: true });
          return;
        }
        const killed = Boolean(err && (err as { killed?: boolean }).killed);
        const signal =
          err && typeof (err as { signal?: unknown }).signal === 'string'
            ? ((err as { signal: NodeJS.Signals }).signal)
            : undefined;
        const exitCode =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : undefined;
        const code = looksLoggedOut
          ? ('agent-not-authenticated' as const)
          : killed || signal === 'SIGTERM'
            ? ('agent-version-check-timeout' as const)
            : ('agent-version-check-nonzero-exit' as const);
        const diagnostic = {
          code,
          agentId: 'antigravity' as const,
          agentName,
          command: binary,
          binaryPath: binary,
          args: ['login', '--status'] as const,
          exitCode,
          ...(signal ? { signal } : {}),
          ...(code === 'agent-version-check-timeout' ? { timeoutMs: 8_000 } : {}),
          stdoutExcerpt: String(stdout ?? '').trim().slice(0, 500) || undefined,
          stderrExcerpt: String(stderr ?? '').trim().slice(0, 500) || undefined,
        };
        resolve({
          ok: false,
          diagnostic,
          error: new AgentPreflightError(diagnostic),
        });
      },
    );
  });
}
