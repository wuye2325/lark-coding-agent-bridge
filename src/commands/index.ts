import { cleanMessageForSlash, extractLeadingSlash } from '../bot/slash-routing';
import { log, reportMetric } from '../core/logger';
import { canRunAdminCommand } from '../policy/access';
import { handleAccount, handleInvite, handleRemove } from './access';
import { cancelPendingSlashScopeGrants, handleConfig } from './config';
import {
  handleExit,
  handleHelp,
  handlePs,
  handleReconnect,
  handleStatus,
  handleTimeout,
  handleUsage,
} from './diagnostics';
import { handleDoctor } from './doctor';
import { handleMeeting } from './meeting';
import { handleNew, handleResume, handleStop, resetCurrentSession } from './session';
import { reply, type CommandContext, type Controls, type Handler } from './shared';
import { handleCd, handleDoc, handleWs } from './workspace';

export type { Controls, CommandContext };
export { resetCurrentSession, cancelPendingSlashScopeGrants };

const handlers: Record<string, Handler> = {
  '/new': handleNew,
  '/reset': handleNew,
  '/cd': handleCd,
  '/ws': handleWs,
  '/resume': handleResume,
  '/status': handleStatus,
  '/help': handleHelp,
  '/account': handleAccount,
  '/config': handleConfig,
  '/stop': handleStop,
  '/timeout': handleTimeout,
  '/ps': handlePs,
  '/exit': handleExit,
  '/doctor': handleDoctor,
  '/usage': handleUsage,
  '/reconnect': handleReconnect,
  '/doc': handleDoc,
  '/invite': handleInvite,
  '/remove': handleRemove,
  '/meeting': handleMeeting,
};

/** Built-in slash command names (with leading `/`), exported for manifest contract tests. */
export const BUILTIN_COMMAND_NAMES = Object.freeze(Object.keys(handlers));

/**
 * Commands that can mutate credentials, lifecycle, filesystem reach, or
 * surface sensitive runtime state. Gated by unified access policy; runtime
 * owner is always allowed, while empty admin list means no listed admins.
 */
const ADMIN_COMMANDS = new Set([
  '/account',
  '/config',
  '/ps',
  '/exit',
  '/reconnect',
  '/doctor',
  '/usage',
  '/cd',
  '/ws',
  '/invite',
  '/remove',
  // Joining a meeting makes the bot visible to every participant and exposes
  // meeting content to the agent — owner/admin only.
  '/meeting',
]);

function isAdminCommand(cmd: string): boolean {
  return ADMIN_COMMANDS.has(cmd.startsWith('/') ? cmd : `/${cmd}`);
}

export async function tryHandleCommand(ctx: CommandContext): Promise<boolean> {
  const trimmed = cleanMessageForSlash(
    {
      content: ctx.msg.content,
      resources: ctx.msg.resources ?? [],
      mentionedBot: ctx.msg.mentionedBot,
      mentions: ctx.msg.mentions,
    },
    ctx.channel.botIdentity,
  );
  const parsed = extractLeadingSlash(trimmed);
  if (!parsed) return false;
  const cmd = parsed.rawCommand.toLowerCase();
  const args = parsed.args;
  const h = handlers[cmd];
  if (!h) return false;
  if (
    isAdminCommand(cmd) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd,
      sender: ctx.msg.senderId.slice(-6),
    });
    await reply(ctx, '❌ 此命令仅管理员可用。');
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd });
    reportMetric('command_fail', 1, { step: 'dispatch' });
    await reply(ctx, `⚠️ 执行 \`${cmd}\` 失败，请稍后重试或查看日志。`);
  }
  return true;
}

/** Invoke a named command handler (e.g. from a card button click). */
export async function runCommandHandler(
  name: string,
  args: string,
  ctx: CommandContext,
): Promise<boolean> {
  const normalized = name.toLowerCase();
  const h = handlers[`/${normalized}`];
  if (!h) return false;
  if (
    isAdminCommand(normalized) &&
    !canRunAdminCommand(ctx.controls.profileConfig, ctx.controls, ctx.msg.senderId).ok
  ) {
    log.info('command', 'admin-deny', {
      cmd: name,
      sender: ctx.msg.senderId.slice(-6),
      via: 'card',
    });
    // Card actions can't reply naturally (the `msg` is synthesized); the
    // click is silently denied. The button only renders for users who got
    // the original admin card in the first place, so this is an edge case.
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd: name });
    reportMetric('command_fail', 1, { step: 'handler' });
  }
  return true;
}
