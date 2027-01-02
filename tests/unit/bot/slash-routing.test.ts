import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  checkBlockedCliCommand,
  classifySlashBatch,
  cleanMessageForSlash,
  extractLeadingSlash,
  formatCodexSkillUserText,
  formatSlashCommandText,
  isRegisteredBuiltinCommand,
  isSlashPrefixedMessage,
  senderTypeOf,
} from '../../../src/bot/slash-routing';

const BOT = { openId: 'ou_bot', name: '小吴助手' };

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_user',
    content: '/retro 总结本周',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1,
    ...overrides,
  };
}

describe('slash-routing', () => {
  describe('extractLeadingSlash', () => {
    it('parses command, separator, and preserves multiline arguments', () => {
      const parsed = extractLeadingSlash('  /be-ambitious\n给 @张三 做个方案\n第二行  ');
      expect(parsed).toEqual({
        rawCommand: '/be-ambitious',
        name: 'be-ambitious',
        separator: '\n',
        args: '给 @张三 做个方案\n第二行',
        fullText: '/be-ambitious\n给 @张三 做个方案\n第二行',
      });
    });

    it('parses plugin-namespaced commands and bare commands', () => {
      expect(extractLeadingSlash('/openviking-memory:ov status')).toEqual({
        rawCommand: '/openviking-memory:ov',
        name: 'openviking-memory:ov',
        separator: ' ',
        args: 'status',
        fullText: '/openviking-memory:ov status',
      });
      expect(extractLeadingSlash('/Retro')).toEqual({
        rawCommand: '/Retro',
        name: 'Retro',
        separator: '',
        args: '',
        fullText: '/Retro',
      });
    });

    it('rejects paths, mid-text slashes, and empty slash tokens', () => {
      expect(extractLeadingSlash('/Users/wuye/project')).toBeUndefined();
      expect(extractLeadingSlash('帮我用 /retro 复盘')).toBeUndefined();
      expect(extractLeadingSlash('/ usr/local')).toBeUndefined();
      expect(extractLeadingSlash('/')).toBeUndefined();
      expect(extractLeadingSlash('')).toBeUndefined();
    });
  });

  describe('cleanMessageForSlash', () => {
    it('strips attachment refs before slash command', () => {
      const msg = makeMsg({
        content: '![image](img_v3_1)\n/retro 看看截图\n<file key="file_v3_2" name="a.pdf"/>',
        resources: [
          { type: 'image', fileKey: 'img_v3_1' },
          { type: 'file', fileKey: 'file_v3_2', fileName: 'a.pdf' },
        ],
      });
      expect(cleanMessageForSlash(msg, BOT)).toBe('/retro 看看截图');
    });

    it('defensively strips leftover leading @botName when mentionedBot is true without touching human mentions', () => {
      const msg1 = makeMsg({
        chatType: 'group',
        mentionedBot: true,
        mentions: [{ key: '@_user_1', openId: 'ou_bot', name: '小吴 - agy', isBot: true }],
        content: '@小吴 - agy /retro @张三 看一下',
      });
      expect(cleanMessageForSlash(msg1, { openId: 'ou_bot', name: '小吴 - agy' })).toBe(
        '/retro @张三 看一下',
      );

      const msg2 = makeMsg({
        chatType: 'group',
        mentionedBot: true,
        content: '@小吴助手/retro',
      });
      expect(cleanMessageForSlash(msg2, BOT)).toBe('/retro');

      const msgHuman = makeMsg({
        chatType: 'group',
        mentionedBot: true,
        mentions: [{ key: '@_user_2', openId: 'ou_zhang', name: '张三', isBot: false }],
        content: '@张三 /retro',
      });
      expect(cleanMessageForSlash(msgHuman, BOT)).toBe('@张三 /retro');

      const msgOtherBot = makeMsg({
        chatType: 'group',
        mentionedBot: true,
        mentions: [
          { key: '@_user_3', openId: 'ou_other_bot', name: '别的机器人', isBot: true },
          { key: '@_user_4', openId: 'ou_bot', name: '小吴助手', isBot: true },
        ],
        content: '@别的机器人 /retro @小吴助手',
      });
      expect(cleanMessageForSlash(msgOtherBot, BOT)).toBe('@别的机器人 /retro @小吴助手');
    });
  });

  describe('isRegisteredBuiltinCommand & isSlashPrefixedMessage', () => {
    const builtins = ['/new', '/reset', '/help', '/doctor', '/config'];

    it('only matches registered builtin commands for the fast intake lane', () => {
      expect(isRegisteredBuiltinCommand(makeMsg({ content: '/help' }), BOT, builtins)).toBe(true);
      expect(isRegisteredBuiltinCommand(makeMsg({ content: '/DOCTOR\n报错堆栈' }), BOT, builtins)).toBe(true);
      expect(
        isRegisteredBuiltinCommand(
          makeMsg({ chatType: 'group', mentionedBot: true, content: '@小吴助手 /new chat' }),
          BOT,
          builtins,
        ),
      ).toBe(true);
      expect(
        isRegisteredBuiltinCommand(
          makeMsg({
            content: '![image](img_1)\n/help',
            resources: [{ type: 'image', fileKey: 'img_1' }],
          }),
          BOT,
          builtins,
        ),
      ).toBe(true);
      expect(
        isRegisteredBuiltinCommand(
          makeMsg({ chatType: 'group', mentionedBot: true, content: '@张三 /new chat' }),
          BOT,
          builtins,
        ),
      ).toBe(false);
      expect(isRegisteredBuiltinCommand(makeMsg({ content: '/retro' }), BOT, builtins)).toBe(false);
      expect(isRegisteredBuiltinCommand(makeMsg({ content: '/help-me' }), BOT, builtins)).toBe(false);
      expect(
        isRegisteredBuiltinCommand(
          makeMsg({ rawContentType: 'interactive', content: '/help' }),
          BOT,
          builtins,
        ),
      ).toBe(false);
    });

    it('flags slash-prefixed messages including image-before-slash post messages and skips interactive cards', () => {
      expect(
        isSlashPrefixedMessage(
          makeMsg({
            content: '![image](img_1)\n/retro',
            resources: [{ type: 'image', fileKey: 'img_1' }],
          }),
          BOT,
        ),
      ).toBe(true);
      expect(
        isSlashPrefixedMessage(
          makeMsg({ rawContentType: 'interactive', content: '/retro' }),
          BOT,
        ),
      ).toBe(false);
      expect(isSlashPrefixedMessage(makeMsg({ content: '普通消息' }), BOT)).toBe(false);
    });
  });

  describe('checkBlockedCliCommand', () => {
    it('blocks conflicting and TUI-only commands with guidance', () => {
      expect(checkBlockedCliCommand('clear')).toContain('/new');
      expect(checkBlockedCliCommand('CLEAR')).toContain('/new');
      expect(checkBlockedCliCommand('model')).toContain('/config');
      expect(checkBlockedCliCommand('effort')).toContain('/config');
      expect(checkBlockedCliCommand('color')).toContain('/help');
      expect(checkBlockedCliCommand('focus')).toContain('/help');
      expect(checkBlockedCliCommand('rename')).toContain('/help');
      expect(checkBlockedCliCommand('heapdump')).toContain('/help');
      expect(checkBlockedCliCommand('output-style')).toContain('/help');
      expect(checkBlockedCliCommand('mcp')).toContain('/help');
      expect(checkBlockedCliCommand('__remote-workflow')).toContain('/help');
    });

    it('allows productive workflow CLI commands and skills', () => {
      for (const name of ['compact', 'plan', 'goal', 'grill-me', 'security-review', 'simplify', 'init', 'retro']) {
        expect(checkBlockedCliCommand(name)).toBeUndefined();
      }
    });
  });

  describe('classifySlashBatch', () => {
    it('merges image-before-slash and follow-up text from the same human sender into one slash execution', () => {
      const img = makeMsg({
        messageId: 'om_img',
        content: '<image key="img_1"/>',
        resources: [{ type: 'image', fileKey: 'img_1' }],
      });
      const cmd = makeMsg({ messageId: 'om_cmd', content: '/retro 第一段' });
      const extra = makeMsg({ messageId: 'om_extra', content: '补充第二段' });

      const result = classifySlashBatch([img, cmd, extra], BOT);
      expect(result.kind).toBe('slash');
      if (result.kind !== 'slash') throw new Error('expected slash');
      expect(result.batch).toEqual([img, cmd, extra]);
      expect(result.slash.name).toBe('retro');
      expect(result.mergedArgs).toBe('第一段\n\n补充第二段');
    });

    it('splits when the same human sender sends multiple slash commands inside one debounce window', () => {
      const img = makeMsg({
        messageId: 'om_img',
        content: '<image key="img_1"/>',
        resources: [{ type: 'image', fileKey: 'img_1' }],
      });
      const cmd1 = makeMsg({ messageId: 'om_c1', content: '/first a' });
      const note = makeMsg({ messageId: 'om_n', content: 'note' });
      const cmd2 = makeMsg({ messageId: 'om_c2', content: '/second b' });

      const result = classifySlashBatch([img, cmd1, note, cmd2], BOT);
      expect(result.kind).toBe('split-and-slash');
      if (result.kind !== 'split-and-slash') throw new Error('expected split-and-slash');
      expect(result.currentBatch).toEqual([img, cmd1, note]);
      expect(result.deferredMessages).toEqual([cmd2]);
      expect(result.slash.name).toBe('first');
      expect(result.mergedArgs).toBe('a\n\nnote');
    });

    it('falls back to text for empty batch, mixed senders, bot senders, and interactive cards', () => {
      expect(classifySlashBatch([], BOT)).toEqual({ kind: 'text' });
      expect(
        classifySlashBatch(
          [makeMsg({ senderId: 'ou_a' }), makeMsg({ senderId: 'ou_b', content: '补充' })],
          BOT,
        ),
      ).toEqual({ kind: 'text' });
      expect(
        classifySlashBatch([makeMsg({ raw: { sender: { sender_type: 'app' } } })], BOT),
      ).toEqual({ kind: 'text' });
      expect(
        classifySlashBatch([makeMsg({ rawContentType: 'interactive' })], BOT),
      ).toEqual({ kind: 'text' });
      expect(senderTypeOf(makeMsg({ raw: { sender: { sender_type: 'app' } } }))).toBe('bot');
      expect(senderTypeOf(makeMsg({ raw: { sender: { sender_type: 'user' } } }))).toBe('user');
    });
  });

  describe('format helpers', () => {
    it('restores canonical command casing and formats Codex $skill text', () => {
      expect(formatSlashCommandText('retro', '本周总结', ' ')).toBe('/retro 本周总结');
      expect(formatSlashCommandText('retro', '第一行\n第二行', '\n')).toBe('/retro\n第一行\n第二行');
      expect(formatSlashCommandText('retro', '', '')).toBe('/retro');
      expect(formatCodexSkillUserText('retro', '本周总结', ' ')).toBe('$retro 本周总结');
      expect(formatCodexSkillUserText('retro', '', '')).toBe('$retro');
    });
  });
});
