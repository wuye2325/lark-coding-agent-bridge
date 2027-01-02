import {
  modelCatalogOptions,
  resolveAvailableModels,
  resolveReasoningLevels,
} from '../agent/claude-models';
import {
  DEFAULT_MODEL,
  normalizeModelSelection,
  normalizeReasoningEffort,
} from '../agent/models';
import {
  applyProfileLarkCliIdentity,
  profileAppPaths,
  savePreferencesConfig,
  type MutableProfileState,
} from './config-ops';
import {
  effectiveLarkCliIdentity,
  normalizeSlashCommands,
  type LarkCliIdentityPreset,
  type MeetingConfig,
  type ProfileMode,
  type SlashCommandsConfig,
} from './profile-schema';
import { isReplyStylePresetId, replyStylePresetPreferences } from './reply-style-presets';
import {
  getBusyMessageMode,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getReplyInThreadInGroup,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  getTerminalActionsMode,
  type AppPreferences,
  type BusyMessageMode,
  type CotMessagesMode,
  type MessageReplyMode,
} from './schema';

export interface ConfigCatalogOption {
  value: string;
  label: string;
}

export interface ConfigCatalogSnapshot {
  models: ConfigCatalogOption[];
  reasoningEfforts: ConfigCatalogOption[];
}

/** 飞书 `/config` 卡片提交与 Web 控制台共享的偏好补丁输入（未提供或非法字段保留原值）。 */
export interface PreferencesPatchInput {
  mode?: unknown;
  larkCliIdentity?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  replyStyle?: unknown;
  messageReply?: unknown;
  showToolCalls?: unknown;
  cotMessages?: unknown;
  busyMessageMode?: unknown;
  terminalActions?: unknown;
  maxConcurrentRuns?: unknown;
  runIdleTimeoutMinutes?: unknown;
  requireMentionInGroup?: unknown;
  replyInThreadInGroup?: unknown;
  meeting?: unknown;
  slashCommands?: unknown;
  /** 仅变更飞书斜杠面板同步模式时使用，保留既有 include / exclude。 */
  slashCommandsMode?: unknown;
}

export interface ParsedPreferencesPatch {
  mode: ProfileMode;
  larkCliIdentity: LarkCliIdentityPreset;
  previousEffectiveIdentity: LarkCliIdentityPreset;
  nextEffectiveIdentity: LarkCliIdentityPreset;
  identityChanged: boolean;
  modelSelection: string;
  models: ConfigCatalogOption[];
  reasoningEffortSelection: string;
  reasoningEfforts: ConfigCatalogOption[];
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  cotMessages: CotMessagesMode;
  busyMessageMode: BusyMessageMode;
  terminalActionsMode: 'auto' | 'off';
  maxConcurrentRuns: number;
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  replyInThreadInGroup: boolean;
  meeting?: MeetingConfig;
  slashCommands: SlashCommandsConfig;
  slashCommandsChanged: boolean;
  slashCommandsModeChanged: boolean;
  nextPreferences: AppPreferences;
}

export type PreferencesMutationFailureStep = 'config.lark-cli-policy' | 'config.save';

export interface PreferencesMutationSuccess {
  ok: true;
  parsed: ParsedPreferencesPatch;
}

export interface PreferencesMutationFailure {
  ok: false;
  step: PreferencesMutationFailureStep;
  error: unknown;
  larkCliPolicyApplied: boolean;
  rollbackFailed: boolean;
  previousEffectiveIdentity: LarkCliIdentityPreset;
  message: string;
}

export type PreferencesMutationResult =
  | PreferencesMutationSuccess
  | PreferencesMutationFailure;

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim();
}

function parseBoolOption(raw: unknown, trueToken: string, falseToken: string): boolean | undefined {
  const value = trimString(raw);
  if (value === trueToken) return true;
  if (value === falseToken) return false;
  return undefined;
}

/** 将飞书 `/config` 设置卡片提交的 snake_case 表单值映射为共享补丁结构。 */
export function configCardFormToPatch(fv: Record<string, unknown>): PreferencesPatchInput {
  return {
    mode: fv.deploy_mode,
    larkCliIdentity: fv.lark_cli_identity,
    model: fv.model,
    reasoningEffort: fv.reasoning_effort,
    replyStyle: fv.reply_style,
    messageReply: fv.message_reply,
    showToolCalls: parseBoolOption(fv.show_tool_calls, 'show', 'hide'),
    cotMessages: fv.cot_messages,
    busyMessageMode: fv.busy_message_mode,
    terminalActions: fv.terminal_actions,
    maxConcurrentRuns: fv.max_concurrent_runs,
    runIdleTimeoutMinutes: fv.run_idle_timeout_minutes,
    requireMentionInGroup: parseBoolOption(fv.require_mention_in_group, 'yes', 'no'),
    replyInThreadInGroup: parseBoolOption(fv.reply_in_thread_in_group, 'yes', 'no'),
    slashCommandsMode: fv.slash_commands_mode,
  };
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = parseFiniteNumber(value);
  if (n === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function parseMaxConcurrentRuns(value: unknown, fallback: number): number {
  const n = parseFiniteNumber(value);
  if (n === undefined || n < 1) return fallback;
  return Math.min(50, Math.floor(n));
}

function parseRunIdleTimeoutMinutes(value: unknown, fallback: number): number {
  const n = parseFiniteNumber(value);
  if (n === undefined || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.min(120, Math.max(1, Math.floor(n)));
}

function parseCotMessages(value: unknown): CotMessagesMode | undefined {
  const raw = trimString(value);
  if (raw === 'brief' || raw === 'simple') return 'brief';
  if (raw === 'detailed' || raw === 'on') return 'detailed';
  if (raw === 'off') return 'off';
  return undefined;
}

function parseMessageReply(value: unknown): MessageReplyMode | undefined {
  const raw = trimString(value);
  if (raw === 'markdown' || raw === 'text' || raw === 'card') return raw;
  return undefined;
}

function parseBusyMessageMode(value: unknown): BusyMessageMode | undefined {
  const raw = trimString(value);
  if (raw === 'steer' || raw === 'queue') return raw;
  return undefined;
}

function parseReplyStyleGroup(
  state: MutableProfileState,
  input: PreferencesPatchInput,
): {
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  cotMessages: CotMessagesMode;
  busyMessageMode: BusyMessageMode;
} {
  const current = {
    messageReply: getMessageReplyMode(state.cfg),
    showToolCalls: getShowToolCalls(state.cfg),
    cotMessages: getCotMessages(state.cfg),
    busyMessageMode: getBusyMessageMode(state.cfg),
  };
  const rawStyle = trimString(input.replyStyle);
  // 非空且既非合法预设也非 custom 时 fail-closed，忽略同批细粒度字段防止误改。
  if (rawStyle !== '' && rawStyle !== 'custom' && !isReplyStylePresetId(rawStyle)) {
    return current;
  }
  const base = rawStyle !== '' && isReplyStylePresetId(rawStyle)
    ? replyStylePresetPreferences(rawStyle)
    : current;
  return {
    messageReply: parseMessageReply(input.messageReply) ?? base.messageReply,
    showToolCalls: typeof input.showToolCalls === 'boolean' ? input.showToolCalls : base.showToolCalls,
    cotMessages: parseCotMessages(input.cotMessages) ?? base.cotMessages,
    busyMessageMode: parseBusyMessageMode(input.busyMessageMode) ?? base.busyMessageMode,
  };
}

function parseMeetingPatch(body: unknown, current: MeetingConfig): MeetingConfig {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return current;
  const fv = body as Record<string, unknown>;
  const t = (fv.transcript && typeof fv.transcript === 'object' ? fv.transcript : {}) as Record<string, unknown>;
  const trigger = typeof fv.trigger === 'string' && fv.trigger.trim() ? fv.trigger.trim() : current.trigger;
  return {
    enabled: typeof fv.enabled === 'boolean' ? fv.enabled : current.enabled,
    autoJoinOnInvite:
      typeof fv.autoJoinOnInvite === 'boolean' ? fv.autoJoinOnInvite : current.autoJoinOnInvite,
    transcript: {
      keep: t.keep === undefined ? current.transcript.keep : clampInt(t.keep, 10, 2000, current.transcript.keep),
      stabilizeMs:
        t.stabilizeMs === undefined
          ? current.transcript.stabilizeMs
          : clampInt(t.stabilizeMs, 0, 30_000, current.transcript.stabilizeMs),
    },
    respondIn:
      fv.respondIn === 'meeting' || fv.respondIn === 'im' || fv.respondIn === 'both'
        ? fv.respondIn
        : current.respondIn,
    trigger,
    pollIntervalMs:
      fv.pollIntervalMs === undefined
        ? current.pollIntervalMs
        : clampInt(fv.pollIntervalMs, 1000, 60_000, current.pollIntervalMs),
    summaryOnEnd: typeof fv.summaryOnEnd === 'boolean' ? fv.summaryOnEnd : current.summaryOnEnd,
    summaryTarget:
      fv.summaryTarget === 'origin' || fv.summaryTarget === 'owner'
        ? fv.summaryTarget
        : current.summaryTarget,
  };
}

function slashCommandsEqual(a: SlashCommandsConfig, b: SlashCommandsConfig): boolean {
  const ai = a.include ?? [];
  const bi = b.include ?? [];
  const ae = a.exclude ?? [];
  const be = b.exclude ?? [];
  return (
    a.mode === b.mode &&
    ai.length === bi.length &&
    ai.every((v, idx) => v === bi[idx]) &&
    ae.length === be.length &&
    ae.every((v, idx) => v === be[idx])
  );
}

function resolveCatalog(state: MutableProfileState, provided?: ConfigCatalogSnapshot): ConfigCatalogSnapshot {
  if (provided) return provided;
  const agentKind = state.profileConfig.agentKind;
  const options = modelCatalogOptions(state.profileConfig, profileAppPaths(state).profileDir);
  return {
    models: resolveAvailableModels(agentKind, options),
    reasoningEfforts: resolveReasoningLevels(agentKind, options),
  };
}

/** 统一解析、钳制并归一化偏好设置补丁（飞书 `/config` 与 Web 控制台唯一真源）。 */
export function parsePreferencesPatch(
  state: MutableProfileState,
  input: PreferencesPatchInput,
  options: { catalog?: ConfigCatalogSnapshot } = {},
): ParsedPreferencesPatch {
  const agentKind = state.profileConfig.agentKind;
  const catalog = resolveCatalog(state, options.catalog);

  const rawModel = trimString(input.model);
  const modelValid = rawModel !== '' && catalog.models.some((m) => m.value === rawModel);
  const modelSelection = modelValid
    ? rawModel
    : normalizeModelSelection(agentKind, state.cfg.preferences?.model, catalog.models);
  // 「跟随默认」落盘为 undefined，避免把哨兵值写入 config.json。
  const model = modelSelection === DEFAULT_MODEL ? undefined : modelSelection;

  const rawEffort = trimString(input.reasoningEffort);
  const effortValid = rawEffort !== '' && catalog.reasoningEfforts.some((l) => l.value === rawEffort);
  const reasoningEffortSelection = effortValid
    ? rawEffort
    : normalizeReasoningEffort(agentKind, state.cfg.preferences?.reasoningEffort, catalog.reasoningEfforts);
  const reasoningEffort = reasoningEffortSelection === DEFAULT_MODEL ? undefined : reasoningEffortSelection;

  const reply = parseReplyStyleGroup(state, input);
  const rawTerminal = trimString(input.terminalActions);
  const terminalActionsMode: 'auto' | 'off' =
    rawTerminal === 'auto' || rawTerminal === 'off'
      ? rawTerminal
      : getTerminalActionsMode(state.cfg);

  const maxConcurrentRuns = parseMaxConcurrentRuns(
    input.maxConcurrentRuns,
    getMaxConcurrentRuns(state.cfg),
  );
  const currentIdleMs = getRunIdleTimeoutMs(state.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  const runIdleTimeoutMinutes = parseRunIdleTimeoutMinutes(
    input.runIdleTimeoutMinutes,
    currentIdleMinutes,
  );
  const requireMentionInGroup =
    typeof input.requireMentionInGroup === 'boolean'
      ? input.requireMentionInGroup
      : getRequireMentionInGroup(state.cfg);
  const replyInThreadInGroup =
    typeof input.replyInThreadInGroup === 'boolean'
      ? input.replyInThreadInGroup
      : getReplyInThreadInGroup(state.cfg);

  const rawMode = trimString(input.mode);
  const mode: ProfileMode =
    rawMode === 'team' || rawMode === 'personal' ? rawMode : state.profileConfig.mode;
  const rawIdentity = trimString(input.larkCliIdentity);
  const larkCliIdentity: LarkCliIdentityPreset =
    rawIdentity === 'user-default' || rawIdentity === 'bot-only'
      ? rawIdentity
      : state.profileConfig.larkCli.identityPreset;
  // team 模式强制生效身份为 bot-only，但保留原始选择以便切回 personal 模式恢复。
  const nextEffectiveIdentity: LarkCliIdentityPreset =
    mode === 'team' ? 'bot-only' : larkCliIdentity;
  const previousEffectiveIdentity = effectiveLarkCliIdentity(state.profileConfig);

  const prevSlash = state.profileConfig.slashCommands;
  const rawSlashMode = trimString(input.slashCommandsMode);
  const slashObj =
    input.slashCommands && typeof input.slashCommands === 'object' && !Array.isArray(input.slashCommands)
      ? input.slashCommands
      : undefined;
  const slashCommands = slashObj
    ? normalizeSlashCommands(slashObj)
    : rawSlashMode === 'off' || rawSlashMode === 'repo' || rawSlashMode === 'all'
      ? normalizeSlashCommands({ ...prevSlash, mode: rawSlashMode })
      : prevSlash;
  const slashCommandsChanged = !slashCommandsEqual(slashCommands, prevSlash);
  const slashCommandsModeChanged = slashCommands.mode !== prevSlash.mode;

  const meeting =
    input.meeting !== undefined
      ? parseMeetingPatch(input.meeting, state.profileConfig.meeting)
      : undefined;

  return {
    mode,
    larkCliIdentity,
    previousEffectiveIdentity,
    nextEffectiveIdentity,
    identityChanged: nextEffectiveIdentity !== previousEffectiveIdentity,
    modelSelection,
    models: catalog.models,
    reasoningEffortSelection,
    reasoningEfforts: catalog.reasoningEfforts,
    ...reply,
    terminalActionsMode,
    maxConcurrentRuns,
    runIdleTimeoutMinutes,
    requireMentionInGroup,
    replyInThreadInGroup,
    ...(meeting ? { meeting } : {}),
    slashCommands,
    slashCommandsChanged,
    slashCommandsModeChanged,
    nextPreferences: {
      ...(state.cfg.preferences ?? {}),
      model,
      reasoningEffort,
      messageReply: reply.messageReply,
      // 每次显式保存均标记为新语义，避免升级前 text 值被旧逻辑强转。
      messageReplyMigrated: true,
      showToolCalls: reply.showToolCalls,
      terminalActions: terminalActionsMode,
      cotMessages: reply.cotMessages,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      replyInThreadInGroup,
      busyMessageMode: reply.busyMessageMode,
    },
  };
}

function formatPreferencesFailureMessage(
  step: PreferencesMutationFailureStep,
  rollbackFailed: boolean,
  larkCliPolicyApplied: boolean,
): string {
  if (rollbackFailed) {
    return step === 'config.lark-cli-policy'
      ? 'lark-cli 身份策略未生效且回滚失败，请检查当前状态。'
      : '配置未写入且 lark-cli 身份策略回滚失败，请检查当前状态。';
  }
  if (larkCliPolicyApplied && step === 'config.save') {
    return '配置未写入，lark-cli 身份策略已回滚，请重新确认当前状态。';
  }
  if (step === 'config.lark-cli-policy') {
    return 'lark-cli 身份策略未生效，未做任何修改。';
  }
  return '配置未写入，未做任何修改。';
}

/**
 * 解析并持久化偏好变更；在线修改且有效身份变化时先切换 lark-cli 身份策略，
 * 任一步失败均尝试防御性回滚至原有效身份并返回一致错误文案。
 */
export async function applyPreferencesMutation(
  state: MutableProfileState,
  input: PreferencesPatchInput,
  options: { catalog?: ConfigCatalogSnapshot; applyIdentityPolicy?: boolean } = {},
): Promise<PreferencesMutationResult> {
  const parsed = parsePreferencesPatch(state, input, { catalog: options.catalog });
  const applyIdentityPolicy = options.applyIdentityPolicy !== false;
  let failureStep: PreferencesMutationFailureStep = 'config.save';
  let larkCliPolicyApplied = false;

  try {
    if (applyIdentityPolicy && parsed.identityChanged) {
      failureStep = 'config.lark-cli-policy';
      const applied = await applyProfileLarkCliIdentity(state, parsed.nextEffectiveIdentity);
      if (!applied) {
        throw new Error('lark-cli identity policy apply failed');
      }
      larkCliPolicyApplied = true;
      failureStep = 'config.save';
    }
    await savePreferencesConfig(
      state,
      parsed.nextPreferences,
      parsed.requireMentionInGroup,
      parsed.larkCliIdentity,
      parsed.mode,
      parsed.meeting,
      parsed.slashCommandsChanged ? parsed.slashCommands : undefined,
    );
    return { ok: true, parsed };
  } catch (error) {
    let rollbackFailed = false;
    if (applyIdentityPolicy && parsed.identityChanged) {
      // lark-cli 身份策略分两步（strict-mode / default-as）非原子执行，
      // 即使首轮返回 false 也防御性回滚至原有效身份以防半生效残留。
      const rolledBack = await applyProfileLarkCliIdentity(
        state,
        parsed.previousEffectiveIdentity,
      );
      if (!rolledBack) {
        rollbackFailed = true;
      }
    }
    return {
      ok: false,
      step: failureStep,
      error,
      larkCliPolicyApplied,
      rollbackFailed,
      previousEffectiveIdentity: parsed.previousEffectiveIdentity,
      message: formatPreferencesFailureMessage(failureStep, rollbackFailed, larkCliPolicyApplied),
    };
  }
}
