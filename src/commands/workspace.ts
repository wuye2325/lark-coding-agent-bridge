import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { isManaged, sendManagedCard, updateManagedCard } from '../card/managed';
import { workspacesCard } from '../card/templates';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import {
  commandReplyOptions,
  effectiveWorkspaceCwd,
  interruptEffectiveRun,
  reply,
  type CommandContext,
} from './shared';

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

function isAbsoluteOrTilde(p: string): boolean {
  return isAbsolute(p) || p === '~' || p.startsWith('~/');
}

export async function handleCd(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input) {
    await reply(ctx, '用法：`/cd <绝对路径>` 或 `/cd ~/xxx`');
    return;
  }
  if (!isAbsoluteOrTilde(input)) {
    await reply(ctx, '请使用绝对路径，或 `~/xxx` 表示 home 下的子路径。');
    return;
  }
  const absolute = expandTilde(input);
  const workspace = await resolveWorkingDirectory(absolute);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  interruptEffectiveRun(ctx);
  ctx.onFallbackSessionReset?.();
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ 已切换 cwd 到 \`${workspace.cwdRealpath}\`\n（session 已重置）`);
}

export async function handleWs(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/);
  const sub = parts[0] ?? '';
  const name = parts.slice(1).join(' ').trim();
  switch (sub) {
    case '':
    case 'list':
      return handleWsList(ctx);
    case 'save':
      return handleWsSave(name, ctx);
    case 'use':
      return handleWsUse(name, ctx);
    case 'remove':
    case 'rm':
      return handleWsRemove(name, ctx);
    default:
      await reply(ctx, '用法：`/ws [list|save <name>|use <name>|remove <name>]`');
  }
}

async function handleWsList(ctx: CommandContext): Promise<void> {
  const ownScoped = listScopedWorkspacesFor(ctx, ctx.scope, false);
  const named =
    Object.keys(ownScoped).length === 0 && ctx.fallbackGroupScope
      ? listScopedWorkspacesFor(ctx, ctx.fallbackGroupScope)
      : listScopedWorkspaces(ctx);
  const currentCwd = effectiveWorkspaceCwd(ctx);
  const card = workspacesCard(currentCwd, named);
  await sendManagedCard(ctx.channel, ctx.msg.chatId, card, commandReplyOptions(ctx));
}

async function handleWsSave(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws save <name>`');
    return;
  }
  const cwd = effectiveWorkspaceCwd(ctx);
  if (!cwd) {
    await reply(ctx, '当前 chat 未设置 cwd，先用 `/cd` 设置再保存。');
    return;
  }
  ctx.workspaces.saveNamed(scopedWorkspaceName(ctx, name), cwd);
  await reply(ctx, `✓ 工作目录别名已保存：\`${name}\` → ${cwd}`);
}

async function handleWsUse(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws use <name>`');
    return;
  }
  const aliasScope = resolveWorkspaceAliasScope(ctx, name);
  const cwd = getWorkspaceAlias(ctx, name, aliasScope);
  if (!cwd) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  const workspace = await resolveWorkingDirectory(cwd);
  if (!workspace.ok) {
    await reply(ctx, workspace.userVisible);
    return;
  }
  interruptEffectiveRun(ctx);
  ctx.onFallbackSessionReset?.();
  ctx.workspaces.setCwd(ctx.scope, workspace.cwdRealpath);
  ctx.sessions.clear(ctx.scope);
  await refreshWsCardInPlace(ctx, workspace.cwdRealpath, aliasScope);
  await reply(ctx, `✓ 已切换到 \`${name}\` (${workspace.cwdRealpath})\n（session 已重置）`);
}

async function handleWsRemove(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, '用法：`/ws remove <name>`');
    return;
  }
  const aliasScope = resolveWorkspaceAliasScope(ctx, name);
  if (!removeWorkspaceAlias(ctx, name, aliasScope)) {
    await reply(ctx, `未找到工作目录别名：\`${name}\``);
    return;
  }
  await refreshWsCardInPlace(ctx, effectiveWorkspaceCwd(ctx), aliasScope);
  await reply(ctx, `✓ 已删除工作目录别名：\`${name}\``);
}

async function refreshWsCardInPlace(
  ctx: CommandContext,
  currentCwd: string | undefined,
  displayScope: string,
): Promise<void> {
  if (!ctx.fromCardAction || !isManaged(ctx.msg.messageId)) return;
  const refreshed = workspacesCard(currentCwd, listScopedWorkspacesFor(ctx, displayScope));
  await updateManagedCard(ctx.channel, ctx.msg.messageId, refreshed).catch((err) => {
    log.warn('command', 'ws-card-update-failed', { err: String(err) });
  });
}

export async function handleDoc(args: string, ctx: CommandContext): Promise<void> {
  void args;
  await reply(ctx, '云文档评论现在不需要绑定工作区；在支持的文档评论里 @bot 即可触发回复。');
}

const WORKSPACE_NAME_SEPARATOR = '\u001f';

function scopedWorkspaceNameFor(ctx: CommandContext, scope: string, name: string): string {
  return [
    ctx.controls.profile,
    ctx.controls.botOwnerId ?? 'owner-unknown',
    scope,
    name,
  ].join(WORKSPACE_NAME_SEPARATOR);
}

function scopedWorkspaceName(ctx: CommandContext, name: string): string {
  return scopedWorkspaceNameFor(ctx, ctx.scope, name);
}

function resolveWorkspaceAliasScope(ctx: CommandContext, name: string): string {
  if (ctx.workspaces.getNamed(scopedWorkspaceNameFor(ctx, ctx.scope, name))) return ctx.scope;
  if (ctx.fallbackGroupScope) {
    if (ctx.workspaces.getNamed(scopedWorkspaceNameFor(ctx, ctx.fallbackGroupScope, name))) {
      return ctx.fallbackGroupScope;
    }
    const currentScopedCount = Object.keys(listScopedWorkspacesFor(ctx, ctx.scope, false)).length;
    const fallbackScopedCount = Object.keys(listScopedWorkspacesFor(ctx, ctx.fallbackGroupScope, false)).length;
    if (currentScopedCount === 0 && fallbackScopedCount > 0) {
      return ctx.fallbackGroupScope;
    }
  }
  return ctx.scope;
}

function workspaceAliasKeys(ctx: CommandContext, name: string, scope = ctx.scope): string[] {
  return [scopedWorkspaceNameFor(ctx, scope, name), name];
}

function getWorkspaceAlias(ctx: CommandContext, name: string, scope = ctx.scope): string | undefined {
  for (const key of workspaceAliasKeys(ctx, name, scope)) {
    const cwd = ctx.workspaces.getNamed(key);
    if (cwd) return cwd;
  }
  return undefined;
}

function removeWorkspaceAlias(ctx: CommandContext, name: string, scope = ctx.scope): boolean {
  const scopedKey = scopedWorkspaceNameFor(ctx, scope, name);
  if (ctx.workspaces.removeNamed(scopedKey)) return true;
  return ctx.workspaces.removeNamed(name);
}

function isLegacyWorkspaceAlias(key: string): boolean {
  return key !== '' && !key.includes(WORKSPACE_NAME_SEPARATOR);
}

function listScopedWorkspacesFor(
  ctx: CommandContext,
  scope: string,
  includeLegacy = true,
): Record<string, string> {
  const prefix = scopedWorkspaceNameFor(ctx, scope, '');
  const named = ctx.workspaces.listNamed();
  const scoped: Record<string, string> = {};
  for (const [key, cwd] of Object.entries(named)) {
    if (!key.startsWith(prefix)) continue;
    const displayName = key.slice(prefix.length);
    if (displayName) scoped[displayName] = cwd;
  }
  if (includeLegacy) {
    for (const [key, cwd] of Object.entries(named)) {
      if (isLegacyWorkspaceAlias(key) && scoped[key] === undefined) scoped[key] = cwd;
    }
  }
  return scoped;
}

function listScopedWorkspaces(ctx: CommandContext): Record<string, string> {
  return listScopedWorkspacesFor(ctx, ctx.scope);
}
