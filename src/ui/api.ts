import type { LarkChannel } from '@larksuite/channel';
import { hasSlashCommandScopes } from '../bot/app-scope';
import { fetchKnownChats } from '../bot/lark-info';
import {
  formatSkippedDetails,
  formatSlashSyncSummaryText,
  syncProfileSlashCommands,
} from '../bot/slash-commands';
import {
  ADD_BOT_SCOPES,
  addBotToChat,
  completeDeviceLogin,
  getUserAuthStatus,
  hasScope,
  listUserChats,
  searchUserChats,
  startDeviceLogin,
  type AddBotResult,
} from '../lark-cli/user-im';
import { isMeetingNo } from '../meeting/api';
import { checkMeetingPreflight, type MeetingPreflight } from '../meeting/preflight';
import { describeMeetingError, type MeetingManager, type MeetingPushHealth } from '../meeting/manager';
import type { MeetingSessionStatus } from '../meeting/session';
import { resolveAppPaths } from '../config/app-paths';
import { loadRootConfig, runtimeProfileConfig } from '../config/profile-store';
import {
  profileAppPaths,
  saveAccessConfig,
  type MutableProfileState,
} from '../config/config-ops';
import { applyPreferencesMutation } from '../config/preferences-mutation';
import {
  REPLY_STYLE_PRESETS,
  resolveReplyStylePreset,
  type ReplyStylePreset,
  type ReplyStyleSelection,
} from '../config/reply-style-presets';
import {
  getBusyMessageMode,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getReplyInThreadInGroup,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  type BusyMessageMode,
  type CotMessagesMode,
  type MessageReplyMode,
} from '../config/schema';
import {
  type MeetingConfig,
  type LarkCliIdentityPreset,
  type ProfileAccess,
  type ProfileMode,
  type SlashCommandsConfig,
  type SlashCommandsSyncMode,
} from '../config/profile-schema';
import { normalizeModelSelection, normalizeReasoningEffort } from '../agent/models';
import {
  modelCatalogOptions,
  resolveAvailableModels,
  resolveReasoningLevels,
} from '../agent/claude-models';
import { log } from '../core/logger';
import { HttpError } from './http';
import type { UiRuntime } from './types';

/** HTTP-shaped error the server turns into a JSON error response. */
export class ApiError extends HttpError {}

/** The settings payload the SPA reads and writes. */
export interface ConfigView {
  profile: string;
  agentKind: string;
  mode: ProfileMode;
  model: string;
  models: { value: string; label: string }[];
  reasoningEffort: string;
  reasoningEfforts: { value: string; label: string }[];
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  cotMessages: CotMessagesMode;
  maxConcurrentRuns: number;
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  replyInThreadInGroup: boolean;
  busyMessageMode: BusyMessageMode;
  replyStyle: ReplyStyleSelection;
  replyStylePresets: readonly ReplyStylePreset[];
  larkCliIdentity: LarkCliIdentityPreset;
  meeting: MeetingConfig;
  slashCommands: SlashCommandsConfig;
  access: {
    allowedUsers: string[];
    allowedChats: string[];
    admins: string[];
    /** Per-chat @-mention override (chat_id → bool); overrides the global
     * requireMentionInGroup. Absent chats follow the global setting. */
    chatRequireMention: Record<string, boolean>;
  };
  /** True when edits to this profile apply live (its process hosts the UI). */
  live: boolean;
}

export function buildConfigView(state: MutableProfileState, live = false): ConfigView {
  const agentKind = state.profileConfig.agentKind;
  const catalogOptions = modelCatalogOptions(state.profileConfig, profileAppPaths(state).profileDir);
  const models = resolveAvailableModels(agentKind, catalogOptions);
  const reasoningEfforts = resolveReasoningLevels(agentKind, catalogOptions);
  const ms = getRunIdleTimeoutMs(state.cfg);
  const messageReply = getMessageReplyMode(state.cfg);
  const showToolCalls = getShowToolCalls(state.cfg);
  const cotMessages = getCotMessages(state.cfg);
  const busyMessageMode = getBusyMessageMode(state.cfg);
  return {
    profile: state.profile,
    agentKind,
    mode: state.profileConfig.mode,
    model: normalizeModelSelection(agentKind, state.cfg.preferences?.model, models),
    models,
    reasoningEffort: normalizeReasoningEffort(
      agentKind,
      state.cfg.preferences?.reasoningEffort,
      reasoningEfforts,
    ),
    reasoningEfforts,
    messageReply,
    showToolCalls,
    cotMessages,
    maxConcurrentRuns: getMaxConcurrentRuns(state.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(state.cfg),
    replyInThreadInGroup: getReplyInThreadInGroup(state.cfg),
    busyMessageMode,
    replyStyle: resolveReplyStylePreset({
      messageReply,
      showToolCalls,
      cotMessages,
      busyMessageMode,
    }),
    replyStylePresets: REPLY_STYLE_PRESETS,
    larkCliIdentity: state.profileConfig.larkCli.identityPreset,
    meeting: state.profileConfig.meeting,
    slashCommands: state.profileConfig.slashCommands,
    access: {
      allowedUsers: state.profileConfig.access.allowedUsers,
      allowedChats: state.profileConfig.access.allowedChats,
      admins: state.profileConfig.access.admins,
      chatRequireMention: state.profileConfig.access.chatRequireMention ?? {},
    },
    live,
  };
}

/**
 * Build a disk-backed {@link MutableProfileState} for any profile (running or
 * not) from the shared root config. Lets the console read/edit non-hosting
 * profiles — writes land on disk and take effect when that profile next starts.
 */
export async function loadProfileState(
  profile: string,
  rootDir?: string,
): Promise<MutableProfileState> {
  const appPaths = resolveAppPaths({ rootDir, profile });
  const root = await loadRootConfig(appPaths.configFile);
  if (!root?.profiles[profile]) throw new ApiError(404, `profile not found: ${profile}`);
  return {
    configPath: appPaths.configFile,
    profile,
    cfg: runtimeProfileConfig(root, profile),
    profileConfig: root.profiles[profile]!,
  };
}

export function buildStatus(rt: UiRuntime, channel: LarkChannel | undefined, version: string) {
  return {
    profile: rt.profile,
    agentKind: rt.profileConfig.agentKind,
    mode: rt.profileConfig.mode,
    version,
    connected: Boolean(channel?.botIdentity?.name),
    botName: channel?.botIdentity?.name,
    botOwnerId: rt.botOwnerId,
  };
}

function asRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'expected a JSON object body');
  }
  return body as Record<string, unknown>;
}

/**
 * Apply a settings change to the profile whose process hosts the UI — live,
 * in-memory, no restart. Runs the shared preferences mutation service (with
 * lark-cli identity policy and rollback) like the chat `/config` form.
 * Use {@link applyConfigToDisk} for other profiles.
 */
export async function applyConfig(
  rt: UiRuntime,
  body: unknown,
  channel?: LarkChannel,
): Promise<ConfigView> {
  const result = await applyPreferencesMutation(rt, asRecord(body));
  if (!result.ok) {
    if (result.rollbackFailed) {
      log.warn('ui', 'identity-rollback-failed', { profile: rt.profile });
    }
    log.fail('ui', result.error, { profile: rt.profile, step: result.step, live: true });
    throw new ApiError(500, `保存失败：${result.message}`);
  }
  const p = result.parsed;
  if (p.slashCommandsChanged && channel) {
    const appPaths = profileAppPaths(rt);
    void syncProfileSlashCommands({
      channel,
      appId: rt.cfg.accounts.app.id,
      profileConfig: rt.profileConfig,
      profileDir: appPaths.profileDir,
      stateFile: appPaths.slashCommandsStateFile,
      commandCatalog: rt.commandCatalog,
      forceReload: true,
    })
      .then((res) => {
        const payload = {
          profile: rt.profile,
          mode: res.mode,
          builtins: res.builtinCount,
          skills: res.skillCount,
          created: res.created.length,
          updated: res.updated.length,
          deleted: res.deleted.length,
          skipped: res.skipped.length,
          ...(res.skipped.length > 0 ? { skippedDetails: formatSkippedDetails(res.skipped) } : {}),
          failed: res.failed.length,
          catalogUnavailable: res.catalogUnavailable,
        };
        if (res.missingPermission) {
          log.warn('ui', 'slash-sync-missing-scope', { profile: rt.profile });
        } else if (res.failed.length > 0 || res.catalogUnavailable) {
          log.warn('ui', 'slash-sync-after-save-partial', {
            ...payload,
            ...(res.failed[0]?.error ? { error: res.failed[0].error } : {}),
          });
        } else {
          log.info('ui', 'slash-sync-after-save-ok', payload);
        }
      })
      .catch((err) => {
        log.warn('ui', 'slash-sync-after-save-failed', {
          profile: rt.profile,
          err: err instanceof Error ? err.message : String(err),
        });
      });
  }
  log.info('ui', 'config-saved', { profile: rt.profile, mode: p.mode, live: true });
  return buildConfigView(rt, true);
}

/**
 * Persist a settings change for a non-hosting profile (running elsewhere or
 * not at all). Writes to disk only — the lark-cli identity policy is NOT run
 * here (it would spawn lark-cli against a maybe-unbound profile); it's applied
 * from `mode`/preset when that profile next starts (see preflight). Takes
 * effect on that profile's next start/restart.
 */
export async function applyConfigToDisk(
  state: MutableProfileState,
  body: unknown,
): Promise<ConfigView> {
  const result = await applyPreferencesMutation(state, asRecord(body), {
    applyIdentityPolicy: false,
  });
  if (!result.ok) {
    log.fail('ui', result.error, { profile: state.profile, step: result.step, live: false });
    throw new ApiError(500, `保存失败：${result.message}`);
  }
  log.info('ui', 'config-saved', { profile: state.profile, mode: result.parsed.mode, live: false });
  return buildConfigView(state, false);
}

export interface SlashSyncResponse {
  ok: boolean;
  missingPermission: boolean;
  mode: SlashCommandsSyncMode;
  builtinCount: number;
  skillCount: number;
  externalCount: number;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  failed: number;
  catalogUnavailable: boolean;
  summary: string;
}

/** Manually trigger a Feishu slash panel sync for an online profile from the Web console. */
export async function syncSlashCommandsView(
  controls: UiRuntime | undefined,
  channel: LarkChannel | undefined,
): Promise<SlashSyncResponse> {
  if (!controls || !channel) {
    throw new ApiError(400, '该 profile 当前未在线，请启动后再同步');
  }
  const appId = controls.cfg.accounts.app.id;
  const mode = controls.profileConfig.slashCommands.mode;
  const hasScopes = await hasSlashCommandScopes(channel, appId);
  if (hasScopes === false) {
    return {
      ok: false,
      missingPermission: true,
      mode,
      builtinCount: 0,
      skillCount: 0,
      externalCount: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      failed: 0,
      catalogUnavailable: false,
      summary: '缺少飞书斜杠指令权限，请在飞书发送 /config slash 补授权。',
    };
  }
  const appPaths = profileAppPaths(controls);
  const res = await syncProfileSlashCommands({
    channel,
    appId,
    profileConfig: controls.profileConfig,
    profileDir: appPaths.profileDir,
    stateFile: appPaths.slashCommandsStateFile,
    commandCatalog: controls.commandCatalog,
    forceReload: true,
  });
  return {
    ok: !res.missingPermission && res.failed.length === 0,
    missingPermission: res.missingPermission,
    mode: res.mode,
    builtinCount: res.builtinCount,
    skillCount: res.skillCount,
    externalCount: res.externalCount,
    created: res.created.length,
    updated: res.updated.length,
    deleted: res.deleted.length,
    skipped: res.skipped.length,
    failed: res.failed.length,
    catalogUnavailable: res.catalogUnavailable,
    summary: res.missingPermission
      ? '缺少飞书斜杠指令权限，请在飞书发送 /config slash 补授权。'
      : formatSlashSyncSummaryText(res),
  };
}

type AccessKind = 'user' | 'admin' | 'chat';
const ACCESS_LIST: Record<AccessKind, 'allowedUsers' | 'admins' | 'allowedChats'> = {
  user: 'allowedUsers',
  admin: 'admins',
  chat: 'allowedChats',
};

/**
 * Mutate the profile's access. Two operations:
 *  - `add`/`remove` a single id from a list (user/admin/chat) — mirrors
 *    `/invite` `/remove`. Removing a chat also drops its @-mention override.
 *  - `set-mention`: set (or clear) a chat's per-chat @-mention override. Pass
 *    `requireMention: true|false` to override, or `null` to follow the global.
 */
export async function mutateAccess(
  state: MutableProfileState,
  body: unknown,
): Promise<ConfigView['access']> {
  const fv = asRecord(body);
  const action = fv.action;
  const kind = fv.kind;
  const id = typeof fv.id === 'string' ? fv.id.trim() : '';

  if (action === 'set-mention') {
    if (!id) throw new ApiError(400, 'id is required');
    if (
      fv.requireMention !== null &&
      typeof fv.requireMention !== 'boolean' &&
      fv.requireMention !== undefined
    ) {
      throw new ApiError(400, 'requireMention must be boolean or null');
    }
    const requireMention = typeof fv.requireMention === 'boolean' ? fv.requireMention : null;
    const access = await saveAccessConfig(state, (current) => {
      const map = { ...(current.chatRequireMention ?? {}) };
      if (requireMention === null) delete map[id];
      else map[id] = requireMention;
      return { ...current, chatRequireMention: map };
    });
    return accessView(access);
  }

  if (action !== 'add' && action !== 'remove') {
    throw new ApiError(400, 'action must be add|remove|set-mention');
  }
  if (kind !== 'user' && kind !== 'admin' && kind !== 'chat') {
    throw new ApiError(400, 'kind must be user|admin|chat');
  }
  if (!id) throw new ApiError(400, 'id is required');
  const listKey = ACCESS_LIST[kind];

  const access = await saveAccessConfig(state, (current) => {
    const set = new Set(current[listKey]);
    if (action === 'add') set.add(id);
    else set.delete(id);
    const next = { ...current, [listKey]: [...set] };
    // Dropping a chat also drops its @-mention override so it can't linger.
    if (action === 'remove' && kind === 'chat' && next.chatRequireMention?.[id] !== undefined) {
      const map = { ...next.chatRequireMention };
      delete map[id];
      next.chatRequireMention = map;
    }
    return next;
  });
  return accessView(access);
}

function accessView(access: ProfileAccess): ConfigView['access'] {
  return {
    allowedUsers: access.allowedUsers,
    allowedChats: access.allowedChats,
    admins: access.admins,
    chatRequireMention: access.chatRequireMention ?? {},
  };
}

/** Known chats for the group picker (best-effort; [] if no live channel). */
export async function listChats(channel: LarkChannel | undefined) {
  if (!channel) return { chats: [] };
  const chats = await fetchKnownChats(channel).catch(() => []);
  return { chats };
}

// ── in-meeting agent ─────────────────────────────────────────────────────────

export interface MeetingsView {
  /** False when the profile is offline or `meeting.enabled` is off. */
  available: boolean;
  reason?: string;
  sessions: MeetingSessionStatus[];
  push: MeetingPushHealth;
}

/**
 * Live meeting state for a profile. Needs the running process's manager, so an
 * offline profile reports `available: false` rather than erroring.
 */
export function meetingsView(manager: MeetingManager | undefined, enabled: boolean): MeetingsView {
  if (!enabled) {
    return {
      available: false,
      reason: '该 profile 未启用会议智能体',
      sessions: [],
      push: { hooked: false, received: 0 },
    };
  }
  if (!manager) {
    return {
      available: false,
      reason: 'profile 未在线（会议能力只在运行中的进程里可用）',
      sessions: [],
      push: { hooked: false, received: 0 },
    };
  }
  return { available: true, sessions: manager.list(), push: manager.pushHealth() };
}

/**
 * Whether the app identity can actually join meetings. Runs a read-only probe;
 * when a scope is missing the result carries Feishu's own scope-apply URL so
 * the console can offer a one-click grant.
 */
export async function meetingPreflight(
  profile: string,
  rootDir: string | undefined,
  probeUserId?: string,
): Promise<MeetingPreflight> {
  return checkMeetingPreflight({
    profile,
    ...(rootDir ? { rootDir } : {}),
    ...(probeUserId ? { probeUserId } : {}),
  });
}

/** Join a meeting by 9-digit number from the console. */
export async function meetingJoin(
  manager: MeetingManager | undefined,
  body: unknown,
): Promise<{ ok: true; session: MeetingSessionStatus }> {
  if (!manager) throw new ApiError(400, '会议能力不可用：profile 未在线或未启用');
  const fv = asRecord(body);
  const meetingNo = typeof fv.meetingNo === 'string' ? fv.meetingNo.replace(/\s/g, '') : '';
  if (!isMeetingNo(meetingNo)) throw new ApiError(400, '会议号必须是 9 位数字');
  try {
    const session = await manager.join(meetingNo);
    return { ok: true, session: session.status() };
  } catch (err) {
    throw new ApiError(400, describeMeetingError(err));
  }
}

/** Leave a meeting from the console. */
export async function meetingLeave(
  manager: MeetingManager | undefined,
  body: unknown,
): Promise<{ ok: boolean }> {
  if (!manager) throw new ApiError(400, '会议能力不可用：profile 未在线或未启用');
  const fv = asRecord(body);
  const meetingId = typeof fv.meetingId === 'string' ? fv.meetingId : '';
  if (!meetingId) throw new ApiError(400, 'meetingId is required');
  return { ok: await manager.leave(meetingId) };
}

// ── user-identity group picker (lark-cli, owner's authorization) ─────────────

/** Auth status for the owner's user identity (for the "我的群" flow). */
export async function userAuthStatus(profile: string, rootDir?: string) {
  return getUserAuthStatus({ profile, rootDir });
}

/**
 * Kick off the OAuth device flow; returns a URL the user opens to authorize.
 * `scopes` defaults (in user-im) to just the view-groups scope — the caller
 * passes the add-member scope only when the user actually needs it.
 */
export async function userLoginStart(profile: string, rootDir: string | undefined, scopes?: string[]) {
  try {
    return await startDeviceLogin({ profile, rootDir }, scopes);
  } catch (err) {
    throw new ApiError(400, err instanceof Error ? err.message : String(err));
  }
}

/** Finish the device flow after the user authorized in the browser. */
export async function userLoginComplete(profile: string, rootDir: string | undefined, body: unknown) {
  const fv = asRecord(body);
  const deviceCode = typeof fv.deviceCode === 'string' ? fv.deviceCode : '';
  if (!deviceCode) throw new ApiError(400, 'deviceCode is required');
  const r = await completeDeviceLogin({ profile, rootDir }, deviceCode);
  if (!r.ok) throw new ApiError(400, r.message ?? '授权尚未完成');
  return { ok: true };
}

export interface UserChatView {
  id: string;
  name: string;
  /** True when the bot is already a member (allowlisting it takes effect). */
  botInIt: boolean;
}

/**
 * List the owner's groups (as the user) and mark which ones the bot is already
 * in (by cross-referencing the bot's own chat list from the live channel).
 */
export async function userChatsView(
  profile: string,
  rootDir: string | undefined,
  channel: LarkChannel | undefined,
  opts: { query?: string; pageToken?: string } = {},
): Promise<{ chats: UserChatView[]; nextPageToken?: string; botKnown: boolean }> {
  const query = (opts.query ?? '').trim();
  let page;
  try {
    page = query
      ? await searchUserChats({ profile, rootDir }, { query, pageToken: opts.pageToken })
      : await listUserChats({ profile, rootDir }, { pageToken: opts.pageToken });
  } catch (err) {
    throw new ApiError(400, err instanceof Error ? err.message : String(err));
  }
  const botChats = channel ? await fetchKnownChats(channel).catch(() => []) : [];
  const botIds = new Set(botChats.map((c) => c.id));
  return {
    // botKnown=false (offline) → we can't tell membership, so don't claim "in".
    botKnown: Boolean(channel),
    chats: page.chats.map((c) => ({ ...c, botInIt: botIds.has(c.id) })),
    ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
  };
}

/** Add the bot to a group the owner is in (as the user). */
export async function addBotToChatView(
  profile: string,
  rootDir: string | undefined,
  body: unknown,
): Promise<AddBotResult> {
  const fv = asRecord(body);
  const chatId = typeof fv.chatId === 'string' ? fv.chatId.trim() : '';
  if (!chatId) throw new ApiError(400, 'chatId is required');
  // The listing flow only asks for the view scope; adding a member needs the
  // write scope. If it's missing, ask the UI to run a targeted re-auth rather
  // than surfacing a confusing permission error from the API.
  const status = await getUserAuthStatus({ profile, rootDir });
  if (!status.loggedIn || !hasScope(status, ADD_BOT_SCOPES)) {
    return { ok: false, pending: false, needAuth: true, message: '拉bot进群需要额外授权（添加群成员）' };
  }
  const state = await loadProfileState(profile, rootDir);
  const botAppId = state.cfg.accounts?.app?.id;
  if (!botAppId) throw new ApiError(400, 'profile 未配置 app');
  return addBotToChat({ profile, rootDir }, chatId, botAppId);
}
