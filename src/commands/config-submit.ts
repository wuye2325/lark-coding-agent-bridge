import { warmAntigravityCatalog } from '../agent/antigravity-catalog';
import { warmClaudeCatalog } from '../agent/claude-catalog';
import { modelCatalogOptions, resolveAvailableModels, resolveReasoningLevels } from '../agent/claude-models';
import { DEFAULT_MODEL, normalizeModelSelection, normalizeReasoningEffort } from '../agent/models';
import { hasSlashCommandScopes } from '../bot/app-scope';
import {
  asSlashCommandClient,
  formatSkippedDetails,
  syncProfileSlashCommands,
} from '../bot/slash-commands';
import { configFailedCard, configSavedCard } from '../card/config-card';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import * as configOps from '../config/config-ops';
import {
  effectiveLarkCliIdentity,
  type LarkCliIdentityPreset,
  type ProfileConfig,
  type ProfileMode,
} from '../config/profile-schema';
import { isReplyStylePresetId, replyStylePresetPreferences } from '../config/reply-style-presets';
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
} from '../config/schema';
import { log, reportMetric } from '../core/logger';
import { promptGroupMsgScopeIfMissing, promptSlashCommandScopeGrant } from './config-grants';
import {
  FORM_SETTLE_MS,
  commandProfilePaths,
  commandReplyOptions,
  type CommandContext,
} from './shared';

export function warmAntigravityCatalogBounded(
  opts: Parameters<typeof warmAntigravityCatalog>[0],
): Promise<void> {
  return Promise.race([
    warmAntigravityCatalog(opts).then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2500);
      timer.unref?.();
    }),
  ]);
}

export function warmClaudeCatalogBounded(
  opts: Parameters<typeof warmClaudeCatalog>[0],
): Promise<void> {
  if (process.env.VITEST === 'true' && !opts?.binaryPath && !opts?.cachePath) {
    return Promise.resolve();
  }
  return Promise.race([
    warmClaudeCatalog(opts).then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2500);
      timer.unref?.();
    }),
  ]);
}

export async function showResultCardInPlace(
  ctx: CommandContext,
  formMsgId: string,
  card: object,
): Promise<void> {
  try {
    await updateManagedCard(ctx.channel, formMsgId, card);
  } catch (err) {
    log.warn('command', 'config-card-update-fallback', { err: String(err) });
    await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx)).catch((fallbackErr) =>
      log.warn('command', 'config-card-fallback-send-failed', {
        err: String(fallbackErr),
      }),
    );
  }
  forgetManagedCard(formMsgId);
}

export async function submitConfig(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const rawReplyStyle = String(fv.reply_style ?? '').trim();
  let messageReply: MessageReplyMode;
  let showToolCalls: boolean;
  let cotMessages: CotMessagesMode;
  let busyMessageMode: BusyMessageMode;
  if (isReplyStylePresetId(rawReplyStyle)) {
    const preset = replyStylePresetPreferences(rawReplyStyle);
    messageReply = preset.messageReply;
    showToolCalls = preset.showToolCalls;
    cotMessages = preset.cotMessages;
    busyMessageMode = preset.busyMessageMode;
  } else if (rawReplyStyle !== '') {
    // Preserve current values on 'custom' or any unknown non-empty reply_style (fail-closed).
    messageReply = getMessageReplyMode(ctx.controls.cfg);
    showToolCalls = getShowToolCalls(ctx.controls.cfg);
    cotMessages = getCotMessages(ctx.controls.cfg);
    busyMessageMode = getBusyMessageMode(ctx.controls.cfg);
  } else {
    // Backward compatibility for legacy /config cards without reply_style.
    const rawReply = String(fv.message_reply ?? '').trim();
    messageReply =
      rawReply === 'markdown' || rawReply === 'text' || rawReply === 'card'
        ? rawReply
        : getMessageReplyMode(ctx.controls.cfg);
    const rawTools = String(fv.show_tool_calls ?? '').trim();
    showToolCalls =
      rawTools === 'show'
        ? true
        : rawTools === 'hide'
          ? false
          : getShowToolCalls(ctx.controls.cfg);
    const rawCotMessages = String(fv.cot_messages ?? '').trim();
    cotMessages =
      rawCotMessages === 'brief'
        ? 'brief'
        : rawCotMessages === 'detailed' || rawCotMessages === 'on'
          ? 'detailed'
          : rawCotMessages === 'off'
            ? 'off'
            : getCotMessages(ctx.controls.cfg);
    const rawBusyMode = String(fv.busy_message_mode ?? '').trim();
    busyMessageMode =
      rawBusyMode === 'steer' || rawBusyMode === 'queue'
        ? rawBusyMode
        : getBusyMessageMode(ctx.controls.cfg);
  }
  const rawTerminalActions = String(fv.terminal_actions ?? '').trim();
  const terminalActionsMode = rawTerminalActions === 'auto' || rawTerminalActions === 'off'
    ? rawTerminalActions
    : getTerminalActionsMode(ctx.controls.cfg);
  // Parse the model picker. Unexpected / empty values keep the current
  // selection. Store `undefined` for the "default" sentinel to keep config
  // tidy (resolveModelArg treats both the same way).
  const agentKind = ctx.controls.profileConfig.agentKind;
  const catalogOptions = modelCatalogOptions(
    ctx.controls.profileConfig,
    commandProfilePaths(ctx).profileDir,
  );
  if (agentKind === 'antigravity') {
    await warmAntigravityCatalogBounded(catalogOptions.antigravity);
  } else if (agentKind === 'claude') {
    await warmClaudeCatalogBounded(catalogOptions.claude);
  }
  const models = resolveAvailableModels(agentKind, catalogOptions);
  const reasoningEfforts = resolveReasoningLevels(agentKind, catalogOptions);
  const rawModel = String(fv.model ?? '').trim();
  const modelValid = rawModel !== '' && models.some((m) => m.value === rawModel);
  const modelSelection = modelValid
    ? rawModel
    : normalizeModelSelection(agentKind, ctx.controls.cfg.preferences?.model, models);
  const model = modelSelection === DEFAULT_MODEL ? undefined : modelSelection;
  // Parse the reasoning-effort picker (both Claude and Codex). Unexpected /
  // empty values keep the current selection. Store `undefined` for the
  // "default" sentinel to keep config tidy (resolveReasoningEffort treats
  // both the same way).
  const rawEffort = String(fv.reasoning_effort ?? '').trim();
  const effortValid =
    rawEffort !== '' &&
    reasoningEfforts.some((l) => l.value === rawEffort);
  const reasoningEffortSelection = effortValid
    ? rawEffort
    : normalizeReasoningEffort(
      agentKind,
      ctx.controls.cfg.preferences?.reasoningEffort,
      reasoningEfforts,
    );
  const reasoningEffort =
    reasoningEffortSelection === DEFAULT_MODEL ? undefined : reasoningEffortSelection;
  // Parse max_concurrent_runs; invalid input falls back to current value.
  const rawMaxCC = String(fv.max_concurrent_runs ?? '').trim();
  const parsedMaxCC = Number(rawMaxCC);
  const maxConcurrentRuns =
    Number.isFinite(parsedMaxCC) && parsedMaxCC >= 1
      ? Math.min(50, Math.floor(parsedMaxCC))
      : getMaxConcurrentRuns(ctx.controls.cfg);
  // Parse run_idle_timeout_minutes. 0 disables; otherwise clamp 1-120.
  // Empty string keeps current value.
  const rawIdle = String(fv.run_idle_timeout_minutes ?? '').trim();
  const currentIdleMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  let runIdleTimeoutMinutes: number;
  if (rawIdle === '') {
    runIdleTimeoutMinutes = currentIdleMinutes;
  } else {
    const parsedIdle = Number(rawIdle);
    if (!Number.isFinite(parsedIdle) || parsedIdle < 0) {
      runIdleTimeoutMinutes = currentIdleMinutes;
    } else if (parsedIdle === 0) {
      runIdleTimeoutMinutes = 0;
    } else {
      runIdleTimeoutMinutes = Math.min(120, Math.max(1, Math.floor(parsedIdle)));
    }
  }
  // Parse require_mention_in_group. Empty / unexpected keeps current.
  const rawRequireMention = String(fv.require_mention_in_group ?? '').trim();
  let requireMentionInGroup: boolean;
  if (rawRequireMention === 'yes') requireMentionInGroup = true;
  else if (rawRequireMention === 'no') requireMentionInGroup = false;
  else requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);
  // Parse reply_in_thread_in_group. Empty / unexpected keeps current.
  const rawReplyInThread = String(fv.reply_in_thread_in_group ?? '').trim();
  let replyInThreadInGroup: boolean;
  if (rawReplyInThread === 'yes') replyInThreadInGroup = true;
  else if (rawReplyInThread === 'no') replyInThreadInGroup = false;
  else replyInThreadInGroup = getReplyInThreadInGroup(ctx.controls.cfg);
  // Parse deployment mode. Empty / unexpected keeps current.
  const rawMode = String(fv.deploy_mode ?? '').trim();
  const mode: ProfileMode =
    rawMode === 'team' || rawMode === 'personal'
      ? rawMode
      : ctx.controls.profileConfig.mode;
  const rawLarkCliIdentity = String(fv.lark_cli_identity ?? '').trim();
  const larkCliIdentity =
    rawLarkCliIdentity === 'user-default' || rawLarkCliIdentity === 'bot-only'
      ? rawLarkCliIdentity
      : ctx.controls.profileConfig.larkCli.identityPreset;
  const rawSlashMode = String(fv.slash_commands_mode ?? '').trim();
  const prevSlashCommands = ctx.controls.profileConfig.slashCommands;
  const slashCommandsMode =
    rawSlashMode === 'off' || rawSlashMode === 'repo' || rawSlashMode === 'all'
      ? rawSlashMode
      : prevSlashCommands.mode;
  const slashModeChanged = slashCommandsMode !== prevSlashCommands.mode;
  const nextSlashCommands: ProfileConfig['slashCommands'] = {
    ...prevSlashCommands,
    mode: slashCommandsMode,
  };
  // Effective preset = what actually gets applied to lark-cli. Team mode forces
  // bot-only regardless of the stored identity select; the select value is still
  // saved verbatim so it comes back when switching to personal mode. Re-apply
  // the lark-cli policy whenever the *effective* preset changes (covers both a
  // direct identity-select change and a personal↔team flip).
  const nextEffectiveIdentity: LarkCliIdentityPreset =
    mode === 'team' ? 'bot-only' : larkCliIdentity;
  const previousEffectiveIdentity = effectiveLarkCliIdentity(ctx.controls.profileConfig);
  const larkCliIdentityChanged = nextEffectiveIdentity !== previousEffectiveIdentity;

  const formMsgId = ctx.msg.messageId;
  const access = ctx.controls.profileConfig.access;

  // Detach: same reason as account submit — Lark's client locks the form
  // while the cardAction handler is running. Wait out FORM_SETTLE_MS *after*
  // returning so the in-place card update sticks.
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    const nextPreferences: AppPreferences = {
      ...(ctx.controls.cfg.preferences ?? {}),
      model,
      reasoningEffort,
      messageReply,
      // Mark the messageReply value as living in the new (post-0.1.27)
      // semantic — `text` now means real plain text, not the lightweight
      // markdown card. Set unconditionally on every submit so a user who
      // explicitly picks any option gets out of the legacy-coerce path.
      messageReplyMigrated: true,
      showToolCalls,
      terminalActions: terminalActionsMode,
      cotMessages,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      replyInThreadInGroup,
      busyMessageMode,
    };

    let failureStep = 'config.save';
    let larkCliPolicyApplied = false;
    try {
      if (larkCliIdentityChanged) {
        failureStep = 'config.lark-cli-policy';
        const applied = await applyConfigLarkCliIdentityPolicy(ctx, nextEffectiveIdentity);
        if (!applied) {
          throw new Error('lark-cli identity policy apply failed');
        }
        larkCliPolicyApplied = true;
        failureStep = 'config.save';
      }
      await savePreferencesConfig(
        ctx,
        nextPreferences,
        requireMentionInGroup,
        larkCliIdentity,
        mode,
        slashModeChanged ? nextSlashCommands : undefined,
      );
    } catch (err) {
      let rollbackFailed = false;
      if (larkCliIdentityChanged) {
        const rolledBack = await applyConfigLarkCliIdentityPolicy(ctx, previousEffectiveIdentity);
        if (!rolledBack) {
          rollbackFailed = true;
          log.warn('command', 'lark-cli-identity-policy-rollback-failed', {
            profile: ctx.controls.profile,
            identity: previousEffectiveIdentity,
          });
        }
      }
      log.fail('command', err, { step: failureStep });
      reportMetric('command_fail', 1, { step: failureStep });
      await waitForSettle();
      await showResultCardInPlace(
        ctx,
        formMsgId,
        configFailedCard(configFailureMessage(failureStep, rollbackFailed, larkCliPolicyApplied)),
      );
      return;
    }

    log.info('command', 'config-saved', {
      mode,
      messageReply,
      showToolCalls,
      cotMessages,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      replyInThreadInGroup,
      busyMessageMode,
      larkCliIdentity,
      allowedUsersCount: access.allowedUsers.length,
      allowedChatsCount: access.allowedChats.length,
      adminsCount: access.admins.length,
    });
    await waitForSettle();
    await showResultCardInPlace(
      ctx,
      formMsgId,
      configSavedCard({
        agentKind,
        mode,
        model: modelSelection,
        models,
        reasoningEffort: reasoningEffortSelection,
        reasoningEfforts,
        messageReply,
        showToolCalls,
        terminalActionsMode,
        cotMessages,
        maxConcurrentRuns,
        runIdleTimeoutMinutes,
        requireMentionInGroup,
        replyInThreadInGroup,
        busyMessageMode,
        larkCliIdentity,
        slashCommandsMode,
        allowedUsers: access.allowedUsers,
        allowedChats: access.allowedChats,
        admins: access.admins,
        knownChats: ctx.controls.knownChats ?? [],
      }),
    );

    // "群里不需要 @ bot" only works if the app can actually receive non-@
    // group messages (`im:message.group_msg`). When the user opts in, verify
    // the scope and, if missing, push a one-click re-authorization link.
    if (!requireMentionInGroup) {
      await promptGroupMsgScopeIfMissing(ctx);
    }
    if (slashModeChanged) {
      const appId = ctx.controls.cfg.accounts.app.id;
      const hasScopes = await hasSlashCommandScopes(ctx.channel, appId);
      if (hasScopes === false) {
        await promptSlashCommandScopeGrant(ctx, appId);
      } else if (asSlashCommandClient(ctx.channel)) {
        const paths = commandProfilePaths(ctx);
        void syncProfileSlashCommands({
          channel: ctx.channel,
          appId,
          profileConfig: ctx.controls.profileConfig,
          profileDir: paths.profileDir,
          stateFile: paths.slashCommandsStateFile,
          commandCatalog: ctx.controls.commandCatalog,
          forceReload: true,
        }).then((res) => {
          if (res.missingPermission) {
            void promptSlashCommandScopeGrant(ctx, appId).catch(() => {});
          } else {
            const payload = {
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
            if (res.failed.length > 0 || res.catalogUnavailable) {
              log.warn('command', 'config-slash-sync-partial', {
                ...payload,
                ...(res.failed[0]?.error ? { error: res.failed[0].error } : {}),
              });
            } else {
              log.info('command', 'config-slash-synced', payload);
            }
          }
        }).catch((err) => {
          log.warn('command', 'config-slash-sync-failed', { err: String(err) });
        });
      }
    }
  })();
}

function configFailureMessage(step: string, rollbackFailed: boolean, larkCliPolicyApplied: boolean): string {
  if (rollbackFailed) {
    return '保存失败，且 lark-cli 身份策略回滚失败。请执行 /status 检查当前状态。';
  }
  if (larkCliPolicyApplied && step === 'config.save') {
    return '保存失败，lark-cli 身份策略已回滚。请重新打开 /config 确认当前状态。';
  }
  if (step === 'config.lark-cli-policy') {
    return 'lark-cli 身份策略未生效，未做任何修改。';
  }
  return '配置未写入，未做任何修改。';
}

async function applyConfigLarkCliIdentityPolicy(
  ctx: CommandContext,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
): Promise<boolean> {
  return configOps.applyProfileLarkCliIdentity(ctx.controls, larkCliIdentity);
}

async function savePreferencesConfig(
  ctx: CommandContext,
  preferences: AppPreferences,
  requireMentionInGroup: boolean,
  larkCliIdentity: ProfileConfig['larkCli']['identityPreset'],
  mode: ProfileMode,
  slashCommands?: ProfileConfig['slashCommands'],
): Promise<void> {
  return configOps.savePreferencesConfig(
    ctx.controls,
    preferences,
    requireMentionInGroup,
    larkCliIdentity,
    mode,
    undefined,
    slashCommands,
  );
}
