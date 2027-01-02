import type { LarkChannel } from '@larksuite/channel';
import type { CommandCatalogProvider } from '../agent/command-catalog';
import type { AgentKind } from '../config/profile-schema';
import type { Controls } from '../commands';
import { log } from '../core/logger';
import { resolveWorkingDirectory } from '../policy/workspace';
import type { WorkspaceStore } from '../workspace/store';
import type { replySendOpts } from './reply-send-opts';
import { checkBlockedCliCommand, type ParsedLeadingSlash } from './slash-routing';

const AGENT_LABELS: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export interface ResolvedSlashCommand {
  canonicalName: string;
  args: string;
  separator: string;
  skillPath?: string;
  degradedFallback?: boolean;
}

export interface GateSlashCommandInput {
  channel: Pick<LarkChannel, 'send'>;
  chatId: string;
  sendOpts: ReturnType<typeof replySendOpts>;
  scope: string;
  slash: Pick<ParsedLeadingSlash, 'rawCommand' | 'name' | 'separator'>;
  mergedArgs: string;
  commandCatalog: CommandCatalogProvider;
  controls: Pick<Controls, 'profileConfig'>;
  workspaces: Pick<WorkspaceStore, 'cwdFor'>;
  profileDir?: string;
}

/**
 * 在防抖合批后解析并校验 Agent 斜杠指令，避免孤立同窗口内的前置附件，
 * 并让被禁用或未知的指令在拉取附件、引用之前即以 0 Token 拦截。
 */
export async function gateSlashCommand(
  input: GateSlashCommandInput,
): Promise<{ blocked: true } | { blocked: false; resolved?: ResolvedSlashCommand }> {
  const {
    channel,
    chatId,
    sendOpts,
    scope,
    slash,
    mergedArgs,
    commandCatalog,
    controls,
    workspaces,
    profileDir,
  } = input;
  const blockedMsg = checkBlockedCliCommand(slash.name);
  if (blockedMsg) {
    log.info('slash', 'blocked-cli-command', { scope, command: slash.rawCommand });
    await channel.send(chatId, { markdown: blockedMsg }, sendOpts);
    return { blocked: true };
  }
  const agentKind = controls.profileConfig.agentKind;
  const wsReq = workspaces.cwdFor(scope) ?? controls.profileConfig.workspaces.default ?? '';
  const ws = wsReq ? await resolveWorkingDirectory(wsReq) : undefined;
  // 工作区本身无效时不退回降级直通，交由 startRunFlow 以 0 Token 返回工作区错误。
  if (!ws?.ok) {
    return { blocked: false };
  }
  const lookup = await commandCatalog.resolveCommand({
    agentKind,
    cwd: ws.cwdRealpath,
    commandName: slash.name,
    ...(agentKind === 'codex' && controls.profileConfig.codex?.binaryPath
      ? { binaryPath: controls.profileConfig.codex.binaryPath }
      : {}),
    ...(agentKind === 'antigravity' && controls.profileConfig.antigravity?.binaryPath
      ? { binaryPath: controls.profileConfig.antigravity.binaryPath }
      : {}),
    ...(agentKind === 'codex' && controls.profileConfig.codex?.codexHome
      ? { codexHome: controls.profileConfig.codex.codexHome }
      : {}),
    ...(agentKind === 'codex' && controls.profileConfig.codex?.inheritCodexHome !== undefined
      ? { inheritCodexHome: controls.profileConfig.codex.inheritCodexHome }
      : {}),
    ...(profileDir ? { profileStateDir: profileDir } : {}),
  });
  if (lookup.status === 'disabled') {
    log.info('slash', 'disabled-skill', { scope, command: slash.rawCommand });
    await channel.send(
      chatId,
      { markdown: `技能 \`/${lookup.canonicalName}\` 当前在 ${AGENT_LABELS[agentKind]} 中已禁用，未执行。` },
      sendOpts,
    );
    return { blocked: true };
  }
  if (lookup.status === 'unknown') {
    log.info('slash', 'unknown-command', { scope, command: slash.rawCommand, agentKind });
    await channel.send(
      chatId,
      { markdown: `未找到命令或技能 \`/${slash.name}\`。\n\n查看 Bridge 内建命令请发送 \`/help\`。` },
      sendOpts,
    );
    return { blocked: true };
  }
  if (lookup.status === 'found') {
    return {
      blocked: false,
      resolved: {
        canonicalName: lookup.canonicalName,
        args: mergedArgs,
        separator: slash.separator,
        ...(lookup.entry.path ? { skillPath: lookup.entry.path } : {}),
      },
    };
  }
  log.warn('command-catalog', 'probe-unavailable-fallback', {
    scope,
    agentKind,
    command: slash.rawCommand,
    error: lookup.error,
  });
  return {
    blocked: false,
    resolved: {
      canonicalName: slash.name,
      args: mergedArgs,
      separator: slash.separator,
      degradedFallback: true,
    },
  };
}
