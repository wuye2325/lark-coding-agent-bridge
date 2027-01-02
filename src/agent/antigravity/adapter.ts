import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import type { AccessMode } from '../../config/permissions';
import { log } from '../../core/logger';
import { mergeProcessEnv } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { defaultCommandCatalog } from '../command-catalog';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import {
  AgentPreflightError,
  checkAgentAvailability,
  type AgentAvailability,
  type AgentPreflightDiagnostic,
} from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { AntigravityAcpRun } from './acp-run';
import { AGY_PROBE_ENV, antigravitySessionExists, resolveAntigravityBinary } from './binary';

const DEFAULT_AUTH_CACHE_TTL_MS = 5 * 60_000;

export interface AntigravityAdapterOptions {
  binaryPath?: string;
  accessMode?: AccessMode;
  stopGraceMs?: number;
  imageInlineMaxBytes?: number;
  authCacheTtlMs?: number;
  larkChannel?: LarkChannelEnvContext;
  onAvailableCommands?: (
    cwd: string,
    commands: readonly { name: string; description?: string }[],
  ) => void;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';
  readonly displayName = 'Antigravity CLI';

  private readonly savedBinaryPath: string | undefined;
  private readonly defaultAccessMode: AccessMode;
  private readonly defaultStopGraceMs: number;
  private readonly imageInlineMaxBytes: number | undefined;
  private readonly authCacheTtlMs: number;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private readonly onAvailableCommands:
    | ((cwd: string, commands: readonly { name: string; description?: string }[]) => void)
    | undefined;
  private resolvedBinary: string | undefined;
  private authVerifiedCache: { binary: string; expiresAt: number } | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: AntigravityAdapterOptions = {}) {
    this.savedBinaryPath = opts.binaryPath;
    this.defaultAccessMode = opts.accessMode ?? 'full';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.imageInlineMaxBytes = opts.imageInlineMaxBytes;
    this.authCacheTtlMs = opts.authCacheTtlMs ?? DEFAULT_AUTH_CACHE_TTL_MS;
    this.larkChannel = opts.larkChannel;
    this.onAvailableCommands = opts.onAvailableCommands;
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

    const now = Date.now();
    if (
      this.authCacheTtlMs > 0 &&
      this.authVerifiedCache &&
      this.authVerifiedCache.binary === binary &&
      now < this.authVerifiedCache.expiresAt
    ) {
      return versionCheck;
    }

    const authCheck = await checkAntigravityAuth(binary, this.displayName);
    if (!authCheck.ok) return authCheck;

    if (this.authCacheTtlMs > 0) {
      this.authVerifiedCache = {
        binary,
        expiresAt: Date.now() + this.authCacheTtlMs,
      };
    }

    return versionCheck;
  }

  async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      // 瞬态网络/代理抖动导致 `agy login --status` 失败或超时时，不在 preflight
      // 阶段硬拦截，交由实际 `agy acp` 进程处理并上报真实执行错误。
      if (isTransientAuthCheckFailure(availability.diagnostic)) {
        log.warn('antigravity', 'auth-preflight-degraded', {
          code: availability.diagnostic.code,
          args: availability.diagnostic.args,
          exitCode: availability.diagnostic.exitCode,
          signal: availability.diagnostic.signal,
          stderrExcerpt: availability.diagnostic.stderrExcerpt,
        });
        return;
      }
      throw new SpawnFailed(
        availability.diagnostic.code === 'agent-not-authenticated'
          ? 'antigravity authentication check failed'
          : 'antigravity binary check failed',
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
    // Keep base system prompt hash isolated from per-turn slash deltas so agy
    // never re-appends the full base prompt across resumes.
    const systemPrompt = buildBridgeSystemPrompt(this.botIdentity);
    const systemPromptHash = createHash('sha256').update(systemPrompt).digest('hex');
    const cwd = opts.cwd;
    const onAvailableCommands = (
      commands: readonly { name: string; description?: string }[],
    ): void => {
      if (this.onAvailableCommands) {
        this.onAvailableCommands(cwd, commands);
        return;
      }
      defaultCommandCatalog.recordAntigravityRuntimeCommands(cwd, commands);
    };

    const envOverrides: NodeJS.ProcessEnv = {
      ...buildLarkChannelEnv(this.larkChannel, opts.callbackToken),
      ...AGY_PROBE_ENV,
    };

    return new AntigravityAcpRun({
      binary,
      cwd,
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
      ...(opts.appendSystemPrompt ? { turnSystemPromptDelta: opts.appendSystemPrompt } : {}),
      onAvailableCommands,
      env: mergeProcessEnv(process.env, envOverrides),
      stopGraceMs: opts.stopGraceMs ?? this.defaultStopGraceMs,
      runId: opts.runId,
    });
  }
}

function isTransientAuthCheckFailure(diagnostic: AgentPreflightDiagnostic): boolean {
  if (diagnostic.args?.[0] !== 'login') return false;
  return (
    diagnostic.code === 'agent-auth-check-failed' ||
    diagnostic.code === 'agent-version-check-timeout'
  );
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
            : ('agent-auth-check-failed' as const);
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
