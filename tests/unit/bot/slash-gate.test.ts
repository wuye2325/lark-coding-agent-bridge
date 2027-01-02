import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandCatalogProvider } from '../../../src/agent/command-catalog';
import type { AgentKind, ProfileConfig } from '../../../src/config/profile-schema';
import { gateSlashCommand, type ResolvedSlashCommand } from '../../../src/bot/slash-gate';
import { checkBlockedCliCommand } from '../../../src/bot/slash-routing';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lca-slash-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeInput(overrides: {
  agentKind?: AgentKind;
  workspace?: string;
  slash?: { rawCommand: string; name: string; separator: string };
  mergedArgs?: string;
  profileDir?: string;
  codex?: ProfileConfig['codex'];
  antigravity?: ProfileConfig['antigravity'];
  resolveCommand?: CommandCatalogProvider['resolveCommand'];
}) {
  const send = vi.fn().mockResolvedValue({ messageId: 'om_sent' });
  const resolveCommand =
    overrides.resolveCommand ??
    vi.fn().mockResolvedValue({
      status: 'found' as const,
      canonicalName: 'retro',
      entry: { name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' },
    });
  const workspace = overrides.workspace ?? makeTempWorkspace();
  const profileConfig = {
    agentKind: overrides.agentKind ?? 'claude',
    workspaces: { default: workspace },
    ...(overrides.codex ? { codex: overrides.codex } : {}),
    ...(overrides.antigravity ? { antigravity: overrides.antigravity } : {}),
  } as ProfileConfig;

  return {
    send,
    resolveCommand,
    workspace,
    input: {
      channel: { send },
      chatId: 'oc_chat',
      sendOpts: { replyTo: 'om_1' },
      scope: 'oc_chat',
      slash: overrides.slash ?? { rawCommand: '/retro', name: 'retro', separator: ' ' },
      mergedArgs: overrides.mergedArgs ?? '总结本周',
      commandCatalog: { resolveCommand } as unknown as CommandCatalogProvider,
      controls: { profileConfig },
      workspaces: { cwdFor: ((_scope: string) => undefined) as (scope: string) => string | undefined },
      ...(overrides.profileDir ? { profileDir: overrides.profileDir } : {}),
    },
  };
}

describe('gateSlashCommand', () => {
  it('blocks disallowed CLI commands before touching the command catalog', async () => {
    const { input, send, resolveCommand } = makeInput({
      slash: { rawCommand: '/clear', name: 'clear', separator: '' },
      mergedArgs: '',
    });

    const result = await gateSlashCommand(input);

    expect(result).toEqual({ blocked: true });
    expect(resolveCommand).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      'oc_chat',
      { markdown: checkBlockedCliCommand('clear') },
      { replyTo: 'om_1' },
    );
  });

  it('returns unblocked without degraded fallback when the workspace directory is invalid', async () => {
    const { input, send, resolveCommand } = makeInput({
      workspace: join(tmpdir(), 'lca-nonexistent-slash-gate-dir-xyz'),
    });

    const result = await gateSlashCommand(input);

    expect(result).toEqual({ blocked: false });
    expect(resolveCommand).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', 'Claude'],
    ['codex', 'Codex'],
    ['antigravity', 'Antigravity'],
  ] as const)('blocks disabled skills with the %s label', async (agentKind, label) => {
    const { input, send } = makeInput({
      agentKind,
      resolveCommand: vi.fn().mockResolvedValue({
        status: 'disabled',
        canonicalName: 'retro',
      }),
    });

    const result = await gateSlashCommand(input);

    expect(result).toEqual({ blocked: true });
    expect(send).toHaveBeenCalledWith(
      'oc_chat',
      { markdown: `技能 \`/retro\` 当前在 ${label} 中已禁用，未执行。` },
      { replyTo: 'om_1' },
    );
  });

  it('blocks unknown Agent slash commands with /help guidance', async () => {
    const { input, send } = makeInput({
      slash: { rawCommand: '/missing', name: 'missing', separator: '' },
      mergedArgs: '',
      resolveCommand: vi.fn().mockResolvedValue({ status: 'unknown' }),
    });

    const result = await gateSlashCommand(input);

    expect(result).toEqual({ blocked: true });
    expect(send).toHaveBeenCalledWith(
      'oc_chat',
      { markdown: '未找到命令或技能 `/missing`。\n\n查看 Bridge 内建命令请发送 `/help`。' },
      { replyTo: 'om_1' },
    );
  });

  it('resolves found commands with canonical name, skill path, and agent options', async () => {
    const { input, resolveCommand } = makeInput({
      agentKind: 'codex',
      slash: { rawCommand: '/Retro', name: 'Retro', separator: ' ' },
      mergedArgs: '检查一下',
      profileDir: '/tmp/profile',
      codex: {
        binaryPath: '/usr/local/bin/codex',
        codexHome: '/tmp/codex-home',
        inheritCodexHome: false,
      } as ProfileConfig['codex'],
    });

    const result = await gateSlashCommand(input);
    const expected: ResolvedSlashCommand = {
      canonicalName: 'retro',
      args: '检查一下',
      separator: ' ',
      skillPath: '/repo/.agents/skills/retro/SKILL.md',
    };

    expect(result).toEqual({ blocked: false, resolved: expected });
    expect(resolveCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        commandName: 'Retro',
        binaryPath: '/usr/local/bin/codex',
        codexHome: '/tmp/codex-home',
        inheritCodexHome: false,
        profileStateDir: '/tmp/profile',
      }),
    );
  });

  it('passes through with degradedFallback when command catalog probe is unavailable', async () => {
    const { input, send } = makeInput({
      slash: { rawCommand: '/retro', name: 'retro', separator: '\n' },
      mergedArgs: '第一行',
      resolveCommand: vi.fn().mockResolvedValue({
        status: 'unavailable',
        error: 'timeout',
      }),
    });

    const result = await gateSlashCommand(input);

    expect(result).toEqual({
      blocked: false,
      resolved: {
        canonicalName: 'retro',
        args: '第一行',
        separator: '\n',
        degradedFallback: true,
      },
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('prefers scope cwd override, forwards antigravity binaryPath, and skips catalog when workspace is empty', async () => {
    const scopeWorkspace = makeTempWorkspace();
    const { input, resolveCommand, send } = makeInput({
      agentKind: 'antigravity',
      antigravity: { binaryPath: '/usr/local/bin/agy' } as ProfileConfig['antigravity'],
    });
    input.workspaces = { cwdFor: (scope) => (scope === 'oc_chat' ? scopeWorkspace : undefined) };

    const found = await gateSlashCommand(input);
    expect(found.blocked).toBe(false);
    expect(resolveCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'antigravity',
        binaryPath: '/usr/local/bin/agy',
      }),
    );

    const noWs = makeInput({ workspace: '' });
    const emptyResult = await gateSlashCommand(noWs.input);
    expect(emptyResult).toEqual({ blocked: false });
    expect(noWs.resolveCommand).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
