import { warmAntigravityCatalog } from '../agent/antigravity-catalog';
import { warmClaudeCatalog } from '../agent/claude-catalog';
import { modelCatalogOptions, resolveAvailableModels, resolveReasoningLevels } from '../agent/claude-models';
import { hasSlashCommandScopes } from '../bot/app-scope';
import {
  asSlashCommandClient,
  formatSkippedDetails,
  syncProfileSlashCommands,
} from '../bot/slash-commands';
import { configFailedCard, configSavedCard } from '../card/config-card';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import {
  applyPreferencesMutation,
  configCardFormToPatch,
} from '../config/preferences-mutation';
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
  const catalog = {
    models: resolveAvailableModels(agentKind, catalogOptions),
    reasoningEfforts: resolveReasoningLevels(agentKind, catalogOptions),
  };
  const patch = configCardFormToPatch(ctx.formValue ?? {});
  const formMsgId = ctx.msg.messageId;
  const access = ctx.controls.profileConfig.access;

  // 飞书客户端在 cardAction 处理期间锁定表单，需先返回再等待 FORM_SETTLE_MS 原地刷新。
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    const result = await applyPreferencesMutation(ctx.controls, patch, { catalog });
    if (!result.ok) {
      if (result.rollbackFailed) {
        log.warn('command', 'lark-cli-identity-policy-rollback-failed', {
          profile: ctx.controls.profile,
          identity: result.previousEffectiveIdentity,
        });
      }
      log.fail('command', result.error, { step: result.step });
      reportMetric('command_fail', 1, { step: result.step });
      await waitForSettle();
      await showResultCardInPlace(ctx, formMsgId, configFailedCard(result.message));
      return;
    }

    const p = result.parsed;
    log.info('command', 'config-saved', {
      mode: p.mode,
      messageReply: p.messageReply,
      showToolCalls: p.showToolCalls,
      cotMessages: p.cotMessages,
      maxConcurrentRuns: p.maxConcurrentRuns,
      runIdleTimeoutMinutes: p.runIdleTimeoutMinutes,
      requireMentionInGroup: p.requireMentionInGroup,
      replyInThreadInGroup: p.replyInThreadInGroup,
      busyMessageMode: p.busyMessageMode,
      larkCliIdentity: p.larkCliIdentity,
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
        mode: p.mode,
        model: p.modelSelection,
        models: p.models,
        reasoningEffort: p.reasoningEffortSelection,
        reasoningEfforts: p.reasoningEfforts,
        messageReply: p.messageReply,
        showToolCalls: p.showToolCalls,
        terminalActionsMode: p.terminalActionsMode,
        cotMessages: p.cotMessages,
        maxConcurrentRuns: p.maxConcurrentRuns,
        runIdleTimeoutMinutes: p.runIdleTimeoutMinutes,
        requireMentionInGroup: p.requireMentionInGroup,
        replyInThreadInGroup: p.replyInThreadInGroup,
        busyMessageMode: p.busyMessageMode,
        larkCliIdentity: p.larkCliIdentity,
        slashCommandsMode: p.slashCommands.mode,
        allowedUsers: access.allowedUsers,
        allowedChats: access.allowedChats,
        admins: access.admins,
        knownChats: ctx.controls.knownChats ?? [],
      }),
    );

    if (!p.requireMentionInGroup) {
      await promptGroupMsgScopeIfMissing(ctx);
    }
    if (p.slashCommandsModeChanged) {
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
