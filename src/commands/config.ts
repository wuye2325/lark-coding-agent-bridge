import { modelCatalogOptions, resolveAvailableModels, resolveReasoningLevels } from '../agent/claude-models';
import { normalizeModelSelection, normalizeReasoningEffort } from '../agent/models';
import { fetchKnownChats } from '../bot/lark-info';
import { configCancelledCard, configFormCard } from '../card/config-card';
import { sendManagedCard } from '../card/managed';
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
} from '../config/schema';
import { isAlive } from '../runtime/registry';
import { readUiSidecar } from '../ui/sidecar';
import { cancelPendingSlashScopeGrants, handleConfigSlash } from './config-grants';
import {
  showResultCardInPlace,
  submitConfig,
  warmAntigravityCatalogBounded,
  warmClaudeCatalogBounded,
} from './config-submit';
import {
  FORM_SETTLE_MS,
  commandProfilePaths,
  commandReplyOptions,
  recallMessage,
  reply,
  type CommandContext,
} from './shared';

export { cancelPendingSlashScopeGrants };

export async function handleConfig(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const sub = parts[0] ?? '';
  switch (sub) {
    case '':
      return showConfigForm(ctx);
    case 'submit':
      return submitConfig(ctx);
    case 'cancel':
      return cancelConfig(ctx);
    case 'slash':
      return handleConfigSlash(ctx, parts[1]);
    default:
      await reply(ctx, '用法：`/config` 或 `/config slash [off|repo|all]`');
  }
}

async function showConfigForm(ctx: CommandContext): Promise<void> {
  await Promise.all([
    ctx.controls.refreshOwner(ctx.channel).catch(() => {}),
    fetchKnownChats(ctx.channel)
      .then((chats) => {
        if (chats.length > 0) ctx.controls.knownChats = chats;
      })
      .catch(() => {}),
  ]);

  const ms = getRunIdleTimeoutMs(ctx.controls.cfg);
  const access = ctx.controls.profileConfig.access;
  // Surface the local web console URL when the supervisor (`--web-ui`) is
  // running — read from the host sidecar and confirm the owning process is
  // alive so we don't advertise a stale address.
  const sidecar = await readUiSidecar(commandProfilePaths(ctx).hostUiFile).catch(() => undefined);
  const consoleUrl = sidecar && isAlive(sidecar.pid) ? sidecar.url : undefined;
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
  const card = configFormCard({
    agentKind,
    mode: ctx.controls.profileConfig.mode,
    model: normalizeModelSelection(
      agentKind,
      ctx.controls.cfg.preferences?.model,
      models,
    ),
    models,
    reasoningEfforts,
    reasoningEffort: normalizeReasoningEffort(
      agentKind,
      ctx.controls.cfg.preferences?.reasoningEffort,
      reasoningEfforts,
    ),
    messageReply: getMessageReplyMode(ctx.controls.cfg),
    showToolCalls: getShowToolCalls(ctx.controls.cfg),
    terminalActionsMode: getTerminalActionsMode(ctx.controls.cfg),
    cotMessages: getCotMessages(ctx.controls.cfg),
    maxConcurrentRuns: getMaxConcurrentRuns(ctx.controls.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(ctx.controls.cfg),
    replyInThreadInGroup: getReplyInThreadInGroup(ctx.controls.cfg),
    busyMessageMode: getBusyMessageMode(ctx.controls.cfg),
    larkCliIdentity: ctx.controls.profileConfig.larkCli.identityPreset,
    slashCommandsMode: ctx.controls.profileConfig.slashCommands.mode,
    allowedUsers: access.allowedUsers,
    allowedChats: access.allowedChats,
    admins: access.admins,
    knownChats: ctx.controls.knownChats ?? [],
    ...(consoleUrl ? { consoleUrl } : {}),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function cancelConfig(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await showResultCardInPlace(ctx, formMsgId, configCancelledCard());
    })();
  }
}
