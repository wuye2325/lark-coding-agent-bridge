import { GROUP_MSG_SCOPE, hasGroupMsgScope, hasSlashCommandScopes } from '../bot/app-scope';
import {
  SLASH_COMMAND_TENANT_SCOPES,
  asSlashCommandClient,
  formatSlashSyncSummaryText,
  syncProfileSlashCommands,
  toSlashCommandSyncSummary,
} from '../bot/slash-commands';
import { requestScopeGrantLink } from '../bot/wizard';
import {
  formatSlashGrantSummaryStats,
  groupMsgScopeGrantCard,
  groupMsgScopeGrantedCard,
  slashCommandScopeGrantCard,
  slashCommandScopeGrantedCard,
  type SlashCommandSyncSummary,
} from '../card/config-card';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import * as configOps from '../config/config-ops';
import { log } from '../core/logger';
import {
  commandProfilePaths,
  commandReplyOptions,
  reply,
  type CommandContext,
} from './shared';

const activeSlashScopeGrants = new Map<string, AbortController>();

/** Cancel any in-flight `/config slash` scope-grant polling on disconnect or reconnect. */
export function cancelPendingSlashScopeGrants(profile?: string): void {
  const prefix = profile ? `${profile}:` : '';
  for (const [key, controller] of activeSlashScopeGrants) {
    if (!prefix || key.startsWith(prefix)) {
      controller.abort();
      activeSlashScopeGrants.delete(key);
    }
  }
}

export async function handleConfigSlash(ctx: CommandContext, rawMode?: string): Promise<void> {
  const modeArg = rawMode?.trim().toLowerCase();
  if (modeArg !== undefined && modeArg !== '') {
    if (modeArg !== 'off' && modeArg !== 'repo' && modeArg !== 'all') {
      await reply(ctx, '用法：`/config slash` 或 `/config slash off|repo|all`');
      return;
    }
    await configOps.saveSlashCommandsConfig(ctx.controls, (current) => ({
      ...current,
      mode: modeArg,
    }));
  }

  const appId = ctx.controls.cfg.accounts.app.id;
  const hasScopes = await hasSlashCommandScopes(ctx.channel, appId);
  if (hasScopes === false) {
    await promptSlashCommandScopeGrant(ctx, appId);
    return;
  }

  if (!asSlashCommandClient(ctx.channel)) {
    await reply(ctx, '⚠️ 当前通道不支持直接调用斜杠指令接口，请检查运行环境。');
    return;
  }

  const paths = commandProfilePaths(ctx);
  const res = await syncProfileSlashCommands({
    channel: ctx.channel,
    appId,
    profileConfig: ctx.controls.profileConfig,
    profileDir: paths.profileDir,
    stateFile: paths.slashCommandsStateFile,
    commandCatalog: ctx.controls.commandCatalog,
    forceReload: true,
  });
  if (res.missingPermission) {
    await promptSlashCommandScopeGrant(ctx, appId);
    return;
  }
  await reply(ctx, formatSlashSyncSummaryText(res));
}

function formatSlashGrantResultText(summary: SlashCommandSyncSummary): string {
  const stats = formatSlashGrantSummaryStats(summary);
  if (summary.failed > 0) {
    return `⚠️ 斜杠指令权限已生效，但同步存在失败（${stats}，失败 ${summary.failed} 条：${summary.error ?? '未知错误'}）。请稍后重试 \`/config slash\`。`;
  }
  return `✅ 斜杠指令权限已生效，并已自动同步（${stats}）。飞书客户端缓存刷新后，输入 \`/\` 即可看到指令面板。`;
}

export async function promptSlashCommandScopeGrant(
  ctx: CommandContext,
  appId: string,
): Promise<void> {
  const grantKey = `${ctx.controls.profile}:${appId}`;
  activeSlashScopeGrants.get(grantKey)?.abort();
  const controller = new AbortController();
  activeSlashScopeGrants.set(grantKey, controller);

  let link;
  try {
    link = await requestScopeGrantLink({
      appId,
      tenantScopes: [...SLASH_COMMAND_TENANT_SCOPES],
      signal: controller.signal,
    });
  } catch (err) {
    if (activeSlashScopeGrants.get(grantKey) === controller) {
      activeSlashScopeGrants.delete(grantKey);
    }
    if (controller.signal.aborted) return;
    log.warn('command', 'slash-scope-grant-link-failed', { err: String(err) });
    await reply(
      ctx,
      '⚠️ 缺少飞书斜杠指令权限（`application:app_slash_command:read` / `application:app_slash_command:write`），' +
        '且生成一键补授权链接失败。请在飞书开放平台手动开通后重试 `/config slash`。',
    );
    return;
  }

  if (controller.signal.aborted) {
    if (activeSlashScopeGrants.get(grantKey) === controller) {
      activeSlashScopeGrants.delete(grantKey);
    }
    void link.completion.catch(() => {});
    return;
  }

  const expireMins = Math.max(1, Math.round(link.expireIn / 60));
  let sent: { messageId: string } | undefined;
  try {
    sent = await sendManagedCard(
      ctx.channel,
      ctx.msg.chatId,
      slashCommandScopeGrantCard(link.url, expireMins),
      commandReplyOptions(ctx),
    );
  } catch (err) {
    log.warn('command', 'slash-scope-grant-card-send-failed', { err: String(err) });
    await reply(
      ctx,
      `缺少斜杠指令权限，请点此一键补授权（约 ${expireMins} 分钟内有效）：\n${link.url}\n\n_确认授权后会自动同步斜杠指令面板，无需重启 bot。_`,
    );
  }

  void link.completion
    .then(
      async () => {
        if (controller.signal.aborted) {
          if (sent) forgetManagedCard(sent.messageId);
          return;
        }
        log.info('command', 'slash-scope-granted', { appId });
        let summary: SlashCommandSyncSummary;
        if (asSlashCommandClient(ctx.channel)) {
          const paths = commandProfilePaths(ctx);
          const res = await syncProfileSlashCommands({
            channel: ctx.channel,
            appId,
            profileConfig: ctx.controls.profileConfig,
            profileDir: paths.profileDir,
            stateFile: paths.slashCommandsStateFile,
            commandCatalog: ctx.controls.commandCatalog,
            forceReload: true,
            signal: controller.signal,
          });
          if (res.aborted || controller.signal.aborted) {
            if (sent) forgetManagedCard(sent.messageId);
            return;
          }
          summary = toSlashCommandSyncSummary(res);
        } else {
          summary = {
            created: 0,
            existing: 0,
            failed: 1,
            error: '当前通道不支持直接调用斜杠指令接口',
          };
        }
        if (sent) {
          await updateManagedCard(
            ctx.channel,
            sent.messageId,
            slashCommandScopeGrantedCard(summary),
          ).catch(() => {});
          forgetManagedCard(sent.messageId);
        } else {
          await reply(ctx, formatSlashGrantResultText(summary));
        }
      },
      (err) => {
        if (!controller.signal.aborted) {
          log.info('command', 'slash-scope-grant-not-completed', { err: String(err) });
        }
        if (sent) forgetManagedCard(sent.messageId);
      },
    )
    .catch((err) => {
      log.warn('command', 'slash-scope-grant-finalize-failed', { err: String(err) });
      if (sent) forgetManagedCard(sent.messageId);
    })
    .finally(() => {
      if (activeSlashScopeGrants.get(grantKey) === controller) {
        activeSlashScopeGrants.delete(grantKey);
      }
    });
}

/**
 * When the user enables "群里不需要 @ bot", confirm the app holds the
 * `im:message.group_msg` scope. If it's missing, generate an incremental
 * authorization link and push a guidance card; once the user finishes
 * authorizing, swap the card to a success state in place. Best-effort — any
 * failure here is logged and swallowed (the saved-config card already showed).
 */
export async function promptGroupMsgScopeIfMissing(ctx: CommandContext): Promise<void> {
  const appId = ctx.controls.cfg.accounts.app.id;
  // `false` = confirmed missing; `null` = lookup failed → don't nag.
  const has = await hasGroupMsgScope(ctx.channel, appId);
  if (has !== false) return;
  log.info('command', 'group-msg-scope-missing', { appId });

  let link;
  try {
    link = await requestScopeGrantLink({ appId, tenantScopes: [GROUP_MSG_SCOPE] });
  } catch (err) {
    log.warn('command', 'scope-grant-link-failed', { err: String(err) });
    return;
  }

  const expireMins = Math.max(1, Math.round(link.expireIn / 60));
  let sent;
  try {
    sent = await sendManagedCard(
      ctx.channel,
      ctx.msg.chatId,
      groupMsgScopeGrantCard(link.url, expireMins),
      commandReplyOptions(ctx),
    );
  } catch (err) {
    log.warn('command', 'scope-grant-card-send-failed', { err: String(err) });
    return;
  }

  // Detached: flip the card to "授权成功" once the user authorizes (or just
  // clean up the managed-card mapping if the link expires / is aborted).
  void link.completion.then(
    async () => {
      log.info('command', 'group-msg-scope-granted', { appId });
      await updateManagedCard(ctx.channel, sent.messageId, groupMsgScopeGrantedCard()).catch(
        () => {},
      );
      forgetManagedCard(sent.messageId);
    },
    (err) => {
      log.info('command', 'scope-grant-not-completed', { err: String(err) });
      forgetManagedCard(sent.messageId);
    },
  );
}
