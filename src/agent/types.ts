import type { AgentAvailability } from './preflight';
import type { ClaudePermissionMode, CodexSandboxMode } from '../config/permissions';

export type { ClaudePermissionMode } from '../config/permissions';

export type AgentEvent =
  | {
      type: 'system';
      sessionId?: string;
      threadId?: string;
      cwd?: string;
      model?: string;
      /** Hash of the system prompt applied to this session (for resume dedup). */
      systemPromptHash?: string;
    }
  | { type: 'text'; delta: string }
  | { type: 'final_text'; content: string }
  | { type: 'thinking'; delta: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; output: string; isError: boolean; writtenFiles?: string[] }
  | {
      type: 'usage';
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
      reasoningOutputTokens?: number;
      /** Last single API call's prompt/context size (never summed across tool calls). */
      lastRequestContextTokens?: number;
      /** Reported model context window size when provided by the CLI. */
      contextWindowTokens?: number;
      costUsd?: number;
    }
  | {
      type: 'done';
      sessionId?: string;
      threadId?: string;
      terminationReason: 'normal' | 'interrupted' | 'timeout';
    }
  | {
      type: 'error';
      message: string;
      terminationReason: 'failed' | 'interrupted' | 'timeout';
      timeoutMinutes?: number;
      timeoutStage?: 'response' | 'tool';
      missingSessionId?: string;
      /** Raw adapter/stderr diagnostic preserved for structured logs and collapsed card diagnostics. */
      rawError?: string;
      /** True only for transient transport failures safe to auto-retry before progress. */
      retryable?: boolean;
      /** Number of automatic transport retries already attempted before this terminal error. */
      retryAttempts?: number;
    };

export const CLAUDE_DEFAULT_PERMISSION_MODE: ClaudePermissionMode = 'bypassPermissions';

export interface AgentSkillInput {
  readonly name: string;
  readonly path: string;
}

export interface AgentRunOptions {
  runId: string;
  prompt: string;
  cwd?: string;
  sessionId?: string;
  threadId?: string;
  model?: string;
  /**
   * Reasoning-effort override (low/medium/high/xhigh/max), forwarded via
   * `--effort <level>` for Claude Code or `turn/start.effort` /
   * `-c model_reasoning_effort=...` for Codex app-server.
   */
  reasoningEffort?: string;
  images?: readonly string[];
  /** Structured skill invocations (e.g. Codex `UserInput::Skill`). */
  skills?: readonly AgentSkillInput[];
  sandbox?: CodexSandboxMode;
  permissionMode?: ClaudePermissionMode;
  accessMode?: import('../config/permissions').AccessMode;
  /**
   * Last system prompt hash applied to the resumed session (used by adapters
   * whose server retains appended system prompts across resumes, e.g. agy acp).
   */
  lastSystemPromptHash?: string;
  /**
   * Grace period (ms) between SIGTERM and SIGKILL when stop() is called on
   * the returned run. Lets the agent (and any subprocess it spawned, e.g.
   * lark-cli mid-OAuth) clean up before the kernel reaps the tree.
   * Adapters that don't kill via signals are free to ignore this. Defaults
   * are adapter-specific.
  */
  stopGraceMs?: number;
  /** Bridge 签发的当前 run 登记授权，不含应用密钥。 */
  callbackToken?: string;
  /**
   * Extra markdown appended to the adapter's system prompt. Used when the user
   * prompt must stay verbatim (slash-command passthrough), so bridge context
   * cannot live inside it.
   */
  appendSystemPrompt?: string;
}

export interface AgentSteerOptions {
  /**
   * Local image paths to send alongside the steering text. Adapters that can
   * only inject text ignore this; the prompt already carries attachment paths.
   */
  images?: readonly string[];
  /** Structured skill invocations (e.g. Codex `UserInput::Skill`). */
  skills?: readonly AgentSkillInput[];
}

export interface AgentRun {
  readonly runId: string;
  readonly events: AsyncIterable<AgentEvent>;
  /**
   * Inject a follow-up user message into an already-running turn.
   * Returns true if the adapter accepted and delivered the message, or false
   * if the turn has already finished/stopped or steering is unsupported
   * (caller should fall back to queueing).
   */
  steer?(prompt: string, opts?: AgentSteerOptions): boolean | Promise<boolean>;
  stop(): Promise<void>;
  /** 强制停止并关闭管道，用于停止后事件流仍未收尾的兜底。 */
  destroy?(): void;
  /**
   * Wait up to `timeoutMs` for the agent process to exit on its own.
   * Resolves true if it exited within the window, false if the timer
   * fired first (caller usually wants to fall back to stop()).
   *
   * Use this after a terminal stream event (`done` / `error`): the
   * stream-json `result` line arrives before claude has actually closed
   * stdout — there's a brief telemetry/cleanup tail in between. Calling
   * stop() in that window forces a SIGTERM and the run exits with code
   * 143 instead of 0; waiting it out lets it exit cleanly.
   */
  waitForExit(timeoutMs: number): Promise<boolean>;
}

/**
 * The bridge bot's own IM identity, resolved by the channel after the WS
 * handshake (`/open-apis/bot/v3/info`). Injected into adapters so the agent
 * system prompt can state "this open_id is you" with the real value.
 */
export interface AgentBotIdentity {
  openId: string;
  name?: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  isAvailable(): Promise<boolean>;
  checkAvailability?(): Promise<AgentAvailability>;
  prepareRun?(opts: AgentRunOptions): Promise<void>;
  run(opts: AgentRunOptions): AgentRun;
  /** 检查本地会话是否仍可恢复；没有该能力的适配器不预检。 */
  hasSession?(sessionId: string, cwd: string): Promise<boolean>;
  /**
   * Late-bound identity injection: the adapter is constructed before the
   * channel connects, so the channel calls this once botIdentity is known.
   * Adapters that don't bake identity into their prompts may omit it.
   */
  setBotIdentity?(identity: AgentBotIdentity): void;
}
