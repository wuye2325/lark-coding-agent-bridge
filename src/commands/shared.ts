import { dirname, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { ActiveRuns } from '../bot/active-runs';
import type { KnownChat } from '../bot/lark-info';
import type { ProcessPool } from '../bot/process-pool';
import { replySendOpts } from '../bot/reply-send-opts';
import type { CommandCatalogProvider } from '../agent/command-catalog';
import type { AgentAdapter } from '../agent/types';
import { resolveAppPaths } from '../config/app-paths';
import { accessToClaudePermissionMode } from '../config/permissions';
import type { ProfileConfig } from '../config/profile-schema';
import { getReplyInThreadInGroup, type AppConfig } from '../config/schema';
import { log, reportMetric } from '../core/logger';
import type { MeetingManager } from '../meeting/manager';
import type { OwnerRefreshState } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { ListAntigravityHistoryOptions, AntigravitySessionHistoryEntry } from '../session/antigravity-history';
import type { SessionCatalog, SessionCatalogIdentity } from '../session/catalog';
import type { ListCodexThreadHistoryOptions, CodexThreadHistoryEntry } from '../session/codex-history';
import type { SessionSummary } from '../session/history';
import type { SessionStore } from '../session/store';
import type { FetchAntigravityUsageOptions, AntigravityUsageResult } from '../agent/antigravity-usage';
import type { WorkspaceStore } from '../workspace/store';

export interface Controls {
  profile: string;
  profileConfig: ProfileConfig;
  botOwnerId?: string;
  ownerRefreshState: OwnerRefreshState;
  ownerRefreshedAt?: number;
  ownerRefreshError?: string;
  refreshOwner(channel?: LarkChannel): Promise<void>;
  /** Restart the bridge in-process: disconnect WS, kill claude runs, reload
   * config, reconnect with the new credentials. */
  restart(opts?: { wait?: boolean }): Promise<void>;
  /** Stop this whole process gracefully (disconnect + exit). Used by /exit
   * when the user targets the receiving process itself. */
  exit(): Promise<void>;
  /** Path to the config file the bridge was started with. */
  configPath: string;
  /** The current app config (snapshot at startChannel time). */
  cfg: AppConfig;
  /** This process's short id in the registry. Used by /ps to highlight the
   * receiving process and by /exit to detect self-target. */
  processId: string;
  /** Groups the bot currently belongs to, used to render and bulk-manage access. */
  knownChats?: KnownChat[];
  /** In-meeting agent manager; present only while the channel is connected and
   * `meeting.enabled` is on. Late-bound by startChannel. */
  meeting?: MeetingManager;
  /** Shared command catalog used by `/config slash` and `/config` card sync. */
  commandCatalog?: CommandCatalogProvider;
}

export interface CommandContext {
  channel: LarkChannel;
  msg: NormalizedMessage;
  /**
   * Session scope string. For p2p / regular group it equals `msg.chatId`;
   * for topic groups it's `${chatId}:${threadId}` (so each topic gets its
   * own session / cwd / active-run). All handlers should read/write
   * session / workspace / activeRuns through this — never through
   * `msg.chatId` directly.
   */
  scope: string;
  /** Resolved chat mode for `msg.chatId`. Used by /status to surface the
   * scope semantic to the user (`topic` shows "话题独立 session"). */
  chatMode: 'p2p' | 'group' | 'topic';
  /** Ordinary group root scope when a card or message inside an opened thread falls back to group-level settings. */
  fallbackGroupScope?: string;
  /** Ordinary group root scope when this opened thread belongs to an in-flight group-root run. */
  fallbackActiveGroupScope?: string;
  /** Invoked when a command resets/replaces the session belonging to an in-flight opening-topic run. */
  onFallbackSessionReset?: () => void;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  sessionCatalogIdentity?: SessionCatalogIdentity;
  workspaces: WorkspaceStore;
  agent: AgentAdapter;
  activeRuns: ActiveRuns;
  processPool?: ProcessPool;
  runExecutor?: RunExecutor;
  controls: Controls;
  codexHistoryProvider?: (
    options: ListCodexThreadHistoryOptions,
  ) => Promise<CodexThreadHistoryEntry[]>;
  antigravityHistoryProvider?: (
    options: ListAntigravityHistoryOptions,
  ) => Promise<AntigravitySessionHistoryEntry[]>;
  antigravityUsageProvider?: (
    options: FetchAntigravityUsageOptions,
  ) => Promise<AntigravityUsageResult>;
  claudeHistoryProvider?: (cwd: string, limit: number) => Promise<SessionSummary[]>;
  /** Set when invoked from a CardKit 2.0 form submit. Keys are input `name`s. */
  formValue?: Record<string, unknown>;
  /** True when this invocation came from a card button click rather than a
   * text command. Determines whether to update the existing card vs send a
   * new one. */
  fromCardAction?: boolean;
}

export type Handler = (args: string, ctx: CommandContext) => Promise<void>;

const AUDIT_SAFE_COMMAND_REPLY = '命令已处理。';

// 飞书客户端在表单提交后短窗口内会用本地缓存覆盖 cardkit.card.update，
// 延迟后再将设置卡片/账号表单卡片切换为终态。
export const FORM_SETTLE_MS = 1000;

/**
 * Send a plain markdown reply, swallowing any send error. Used by command
 * handlers where a failed reply shouldn't bubble up and crash the bot —
 * losing the message is better than dying.
 */
export async function reply(ctx: CommandContext, markdown: string): Promise<void> {
  try {
    await ctx.channel.send(ctx.msg.chatId, { markdown }, commandReplyOptions(ctx));
  } catch (err) {
    log.fail('command', err, { step: 'reply' });
    reportMetric('command_fail', 1, { step: 'reply' });
    if (!isMessageAuditReject(err) || markdown === AUDIT_SAFE_COMMAND_REPLY) return;
    try {
      await ctx.channel.send(
        ctx.msg.chatId,
        { markdown: AUDIT_SAFE_COMMAND_REPLY },
        commandReplyOptions(ctx),
      );
    } catch (fallbackErr) {
      log.fail('command', fallbackErr, { step: 'reply-audit-fallback' });
      reportMetric('command_fail', 1, { step: 'reply-audit-fallback' });
    }
  }
}

export function commandReplyOptions(ctx: CommandContext): { replyTo: string; replyInThread?: true } {
  return replySendOpts({
    chatType: ctx.msg.chatType,
    chatMode: ctx.chatMode,
    threadId: ctx.msg.threadId,
    messageId: ctx.msg.messageId,
    replyInThreadInGroup: getReplyInThreadInGroup(ctx.controls.cfg),
  });
}

function isMessageAuditReject(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  if (record.code === 230028) return true;
  const message = String(record.message ?? record.msg ?? '');
  return /not pass the audit/i.test(message);
}

export function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

export function isAbsoluteOrTilde(p: string): boolean {
  return isAbsolute(p) || p === '~' || p.startsWith('~/');
}

export async function recallMessage(ctx: CommandContext, messageId: string): Promise<void> {
  try {
    await ctx.channel.recallMessage(messageId);
  } catch (err) {
    console.warn('[recall failed]', err);
  }
}

export function commandProfilePaths(ctx: CommandContext) {
  return resolveAppPaths({
    rootDir: dirname(ctx.controls.configPath),
    profile: ctx.controls.profile,
  });
}

export function effectiveWorkspaceCwd(ctx: CommandContext): string | undefined {
  return (
    ctx.workspaces.cwdFor(ctx.scope) ??
    (ctx.fallbackGroupScope ? ctx.workspaces.cwdFor(ctx.fallbackGroupScope) : undefined) ??
    ctx.controls.profileConfig.workspaces.default
  );
}

/** 中断当前 scope 的运行；普通群首轮开话题场景下按需回退到群根 scope。 */
export function interruptEffectiveRun(ctx: CommandContext): {
  interrupted: boolean;
  scope: string;
  usedFallback: boolean;
} {
  if (ctx.activeRuns.interrupt(ctx.scope)) {
    return { interrupted: true, scope: ctx.scope, usedFallback: false };
  }
  if (ctx.fallbackActiveGroupScope && ctx.activeRuns.interrupt(ctx.fallbackActiveGroupScope)) {
    return { interrupted: true, scope: ctx.fallbackActiveGroupScope, usedFallback: true };
  }
  return { interrupted: false, scope: ctx.scope, usedFallback: false };
}

export function runtimeAccessStatus(
  profileConfig: ProfileConfig,
): { label: string; value: string } {
  if (profileConfig.agentKind === 'claude') {
    return {
      label: 'permission',
      value: accessToClaudePermissionMode(
        profileConfig.permissions.defaultAccess,
        profileConfig.permissions,
      ),
    };
  }
  return {
    label: 'sandbox',
    value: `${profileConfig.sandbox.defaultMode}/${profileConfig.sandbox.maxMode}`,
  };
}

export function formatOwnerState(ctx: CommandContext): string {
  const state = ctx.controls.ownerRefreshState;
  const owner = ctx.controls.botOwnerId ? 'present' : 'missing';
  const refreshed = ctx.controls.ownerRefreshedAt
    ? ` refreshed=${new Date(ctx.controls.ownerRefreshedAt).toISOString()}`
    : '';
  return `${state} owner=${owner}${refreshed}`;
}
