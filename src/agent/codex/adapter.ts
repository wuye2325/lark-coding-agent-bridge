import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { mergeProcessEnv } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { buildBridgeSystemPrompt, prefixBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { CodexAppServerRun } from './app-server';

export interface CodexAdapterOptions {
  binary: string;
  profileStateDir: string;
  codexHome?: string;
  inheritCodexHome?: boolean;
  /**
   * Legacy exec-transport option. The app-server transport always loads the
   * user config; kept only so existing profiles continue loading.
   */
  ignoreUserConfig?: boolean;
  /** Legacy exec-transport option; the app-server transport has no equivalent. */
  ignoreRules?: boolean;
  configOverrides?: readonly string[];
  sandbox?: SandboxMode;
  stopGraceMs?: number;
  larkChannel?: LarkChannelEnvContext;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';

  private readonly binary: string;
  private readonly profileStateDir: string;
  private readonly codexHome: string | undefined;
  private readonly inheritCodexHome: boolean;
  private readonly configOverrides: readonly string[] | undefined;
  private readonly sandbox: SandboxMode;
  private readonly defaultStopGraceMs: number;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: CodexAdapterOptions) {
    this.binary = opts.binary;
    this.profileStateDir = opts.profileStateDir;
    this.codexHome = opts.codexHome;
    this.inheritCodexHome = opts.inheritCodexHome !== false;
    this.configOverrides = opts.configOverrides;
    this.sandbox = opts.sandbox ?? 'danger-full-access';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.larkChannel = opts.larkChannel;
    if (opts.ignoreUserConfig === true) {
      log.warn('agent', 'codex-ignore-user-config-unsupported', {
        reason: 'app-server transport has no --ignore-user-config equivalent',
      });
    }
    if (opts.ignoreRules === true) {
      log.warn('agent', 'codex-ignore-rules-unsupported', {
        reason: 'app-server transport has no --ignore-rules equivalent',
      });
    }
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'codex',
      agentName: 'Codex CLI',
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'codex binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for CodexAdapter.run');
    }

    const envOverrides: NodeJS.ProcessEnv = buildLarkChannelEnv(
      this.larkChannel,
      opts.callbackToken,
    );
    if (this.codexHome) {
      envOverrides.CODEX_HOME = this.codexHome;
    } else if (!this.inheritCodexHome) {
      envOverrides.CODEX_HOME = join(this.profileStateDir, 'codex-home');
    }

    const systemPrompt = buildBridgeSystemPrompt(this.botIdentity);
    const systemPromptHash = createHash('sha256').update(systemPrompt).digest('hex');
    const skipPrefix = Boolean(
      opts.threadId &&
      opts.lastSystemPromptHash &&
      opts.lastSystemPromptHash === systemPromptHash,
    );
    const prompt = skipPrefix
      ? opts.prompt
      : prefixBridgeSystemPrompt(opts.prompt, this.botIdentity);

    return new CodexAppServerRun({
      binary: this.binary,
      cwd: opts.cwd,
      sandbox: opts.sandbox ?? this.sandbox,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(this.configOverrides && this.configOverrides.length > 0
        ? { configOverrides: this.configOverrides }
        : {}),
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      ...(opts.skills && opts.skills.length > 0 ? { skills: opts.skills } : {}),
      ...(opts.images && opts.images.length > 0 ? { images: opts.images } : {}),
      prompt,
      systemPromptHash,
      env: mergeProcessEnv(process.env, envOverrides),
      stopGraceMs: opts.stopGraceMs ?? this.defaultStopGraceMs,
      runId: opts.runId,
    });
  }
}
