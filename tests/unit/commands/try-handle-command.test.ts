import { describe, expect, it, vi } from 'vitest';
import { tryHandleCommand, type CommandContext } from '../../../src/commands';

function commandContext(
  content: string,
  agentKind: 'claude' | 'codex' | 'antigravity',
  overrides: Partial<CommandContext['msg']> = {},
) {
  const send = vi.fn().mockResolvedValue({ messageId: 'om_reply' });
  const ctx = {
    channel: { send, botIdentity: { openId: 'ou_bot', name: '小吴助手' } },
    msg: {
      content,
      chatId: 'oc_chat',
      messageId: 'om_command',
      senderId: 'ou_user',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionedBot: false,
      ...overrides,
    },
    chatMode: 'p2p',
    agent: {
      displayName:
        agentKind === 'codex'
          ? 'Codex CLI'
          : agentKind === 'antigravity'
            ? 'Antigravity CLI'
            : 'Claude Code',
    },
    controls: { profileConfig: { agentKind } },
  } as unknown as CommandContext;
  return { ctx, send };
}

describe('tryHandleCommand built-in slash commands', () => {
  it('leaves non-builtin slash commands to debounced Agent slash routing', async () => {
    for (const agentKind of ['claude', 'codex', 'antigravity'] as const) {
      const { ctx, send } = commandContext('/retro', agentKind);
      expect(await tryHandleCommand(ctx)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    }
  });

  it('matches built-in commands after stripping image placeholders and leftover @bot mentions', async () => {
    const postHelp = commandContext('![image](img_1)\n/help', 'claude', {
      resources: [{ type: 'image', fileKey: 'img_1' }],
    });
    expect(await tryHandleCommand(postHelp.ctx)).toBe(true);
    expect(postHelp.send).toHaveBeenCalledOnce();

    const groupHelp = commandContext('@小吴助手 /help', 'antigravity', {
      chatType: 'group',
      mentionedBot: true,
      mentions: [{ key: '@_bot', openId: 'ou_bot', name: '小吴助手', isBot: true }],
    });
    expect(await tryHandleCommand(groupHelp.ctx)).toBe(true);
    expect(groupHelp.send).toHaveBeenCalledOnce();
  });

  it('shows unified /<skill> syntax across agents and preserves Codex $skill compatibility in help card', async () => {
    const codex = commandContext('/help', 'codex');
    expect(await tryHandleCommand(codex.ctx)).toBe(true);
    const codexText = JSON.stringify(codex.send.mock.calls[0]?.[1]);
    expect(codexText).toContain('/<skill>');
    expect(codexText).toContain('$skill-name');
    expect(codexText).toContain('/skills');

    const claude = commandContext('/help', 'claude');
    expect(await tryHandleCommand(claude.ctx)).toBe(true);
    expect(JSON.stringify(claude.send.mock.calls[0]?.[1])).toContain('/<skill>');

    const agy = commandContext('/help', 'antigravity');
    expect(await tryHandleCommand(agy.ctx)).toBe(true);
    expect(JSON.stringify(agy.send.mock.calls[0]?.[1])).toContain('/<skill>');
  });
});
