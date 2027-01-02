import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { buildPrompt } from '../../../src/bot/channel';
import type { QuotedContext } from '../../../src/bot/quote';
import type { LocalAttachment } from '../../../src/media/cache';

const BOT = { openId: 'ou_bot' };

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_user',
    content: '/implement 修复登录问题',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1,
    ...overrides,
  };
}

function quote(): QuotedContext {
  return {
    messageId: 'om_quote',
    senderId: 'ou_quoted',
    createdAt: '2026-01-01T00:00:00.000Z',
    content: '被引用的内容',
    rawContentType: 'text',
  };
}

const attachment = {
  absPath: '/tmp/file.txt',
  kind: 'file',
  requiredness: 'optional',
  decision: 'accepted',
} as LocalAttachment;

describe('buildPrompt slash command passthrough', () => {
  it('keeps a single slash command verbatim and moves context to the system prompt', () => {
    const bundle = buildPrompt([message()], [], [], [], BOT, undefined, 'claude');

    expect(bundle.prompt).toBe('/implement 修复登录问题');
    expect(bundle.mode).toBe('slash-command');
    expect(bundle.appendSystemPrompt).toContain('bridge_context');
    expect(bundle.appendSystemPrompt).toContain('oc_chat');
    expect(bundle.prompt).not.toContain('bridge_context');
  });

  it('passes the first topic slash command through with topic history in the system prompt', () => {
    const bundle = buildPrompt(
      [message({ chatType: 'group', threadId: 'omt_topic' })],
      [],
      [],
      [quote()],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.prompt).toBe('/implement 修复登录问题');
    expect(bundle.prompt[0]).toBe('/');
    expect(bundle.mode).toBe('slash-command');
    expect(bundle.appendSystemPrompt).toContain('<bridge_context>');
    expect(bundle.appendSystemPrompt).toContain('<topic_context>');
    expect(bundle.appendSystemPrompt).toContain('被引用的内容');
  });

  it('keeps ordinary messages on the structured prompt path', () => {
    const bundle = buildPrompt(
      [message({ content: '看看这个合同' })],
      [],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('text');
    expect(bundle.appendSystemPrompt).toBeUndefined();
    expect(bundle.prompt).toContain('<bridge_context>');
    expect(bundle.prompt).toContain('<user_input>');
  });

  it('keeps ordinary topic messages on the structured path with their history', () => {
    const bundle = buildPrompt(
      [message({ chatType: 'group', threadId: 'omt_topic', content: '继续检查' })],
      [],
      [],
      [quote()],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('text');
    expect(bundle.prompt.startsWith('<bridge_context>')).toBe(true);
    expect(bundle.prompt).toContain('<topic_context>');
    expect(bundle.prompt).toContain('继续检查');
    expect(bundle.appendSystemPrompt).toBeUndefined();
  });

  it('preserves multiline command arguments and mentions after trimming outer whitespace', () => {
    const bundle = buildPrompt(
      [message({ content: '  /be-ambitious\n给 @张三 做个方案\n保留第二行  ' })],
      [], [], [quote()], BOT, undefined, 'claude',
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.prompt).toBe('/be-ambitious\n给 @张三 做个方案\n保留第二行');
  });

  it('returns an explicit text mode for an empty batch', () => {
    expect(buildPrompt([], [])).toEqual({ mode: 'text', prompt: '' });
  });

  it('passes slash commands with quotes through and moves quoted_messages to the system prompt', () => {
    const bundle = buildPrompt(
      [message({ content: '/procurement-review 审这个文件' })],
      [],
      [quote()],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.prompt).toBe('/procurement-review 审这个文件');
    expect(bundle.appendSystemPrompt).toContain('<quoted_messages>');
    expect(bundle.appendSystemPrompt).toContain('被引用的内容');
  });

  it('passes slash commands with attachments through and strips file refs from the command', () => {
    const bundle = buildPrompt(
      [
        message({
          content: '/procurement-review 审这个文件\n<file key="file_v3_1" name="a.docx"/>',
          resources: [{ type: 'file', fileKey: 'file_v3_1', fileName: 'a.docx' }],
        }),
      ],
      [attachment],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.prompt).toBe('/procurement-review 审这个文件');
    expect(bundle.appendSystemPrompt).toContain('<attachments>');
    expect(bundle.appendSystemPrompt).toContain('/tmp/file.txt');
  });

  it('keeps attachment-only messages without slash text on the structured prompt path', () => {
    const bundle = buildPrompt(
      [
        message({
          content: '<file key="file_v3_1" name="a.docx"/>',
          resources: [{ type: 'file', fileKey: 'file_v3_1', fileName: 'a.docx' }],
        }),
      ],
      [attachment],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('text');
    expect(bundle.appendSystemPrompt).toBeUndefined();
  });

  it.each([
    [
      'active interactive card',
      (history: QuotedContext[]) => buildPrompt([message({ rawContentType: 'interactive' })], [], [], history, BOT, undefined, 'claude'),
    ],
    [
      'bot sender',
      (history: QuotedContext[]) =>
        buildPrompt(
          [message({ raw: { sender: { sender_type: 'app' } } })],
          [],
          [],
          history,
          BOT,
          undefined,
          'claude',
        ),
    ],
    [
      'mixed senders in batch',
      (history: QuotedContext[]) =>
        buildPrompt(
          [message({ senderId: 'ou_a' }), message({ senderId: 'ou_b', content: '补充' })],
          [],
          [],
          history,
          BOT,
          undefined,
          'claude',
        ),
    ],
    [
      'multiple slash commands in batch without split',
      (history: QuotedContext[]) =>
        buildPrompt(
          [message({ content: '/first a' }), message({ content: '/second b' })],
          [],
          [],
          history,
          BOT,
          undefined,
          'claude',
        ),
    ],
    ['codex profile without resolved skill', (history: QuotedContext[]) => buildPrompt([message()], [], [], history, BOT, undefined, 'codex')],
  ])('does not pass through for %s', (_label, build) => {
    for (const history of [[], [quote()]]) {
      const bundle = build(history);

      expect(bundle.mode).toBe('text');
      expect(bundle.appendSystemPrompt).toBeUndefined();
      expect(bundle.prompt).toContain('<bridge_context>');
    }
  });

  it('merges same-sender image-before-slash and follow-up text into a single slash turn for Claude', () => {
    const bundle = buildPrompt(
      [
        message({
          messageId: 'om_img',
          content: '<image key="img_1"/>',
          resources: [{ type: 'image', fileKey: 'img_1' }],
        }),
        message({ messageId: 'om_cmd', content: '/implement 第一段' }),
        message({ messageId: 'om_extra', content: '第二段补充' }),
      ],
      [attachment],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.prompt).toBe('/implement 第一段\n\n第二段补充');
    expect(bundle.appendSystemPrompt).toContain('<attachments>');
  });

  it('passes Antigravity slash turns through with minimal delta and no static instructions', () => {
    const bundle = buildPrompt(
      [
        message({
          chatType: 'group',
          mentionedBot: true,
          mentions: [{ key: '@_bot', openId: 'ou_bot', name: '小吴助手', isBot: true }],
          content: '@小吴助手 /retro 总结',
        }),
      ],
      [attachment],
      [quote()],
      [],
      { openId: 'ou_bot', name: '小吴助手' },
      ['模型已切换'],
      'antigravity',
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.prompt).toBe('/retro 总结');
    expect(bundle.appendSystemPrompt).toContain('仅作用于本轮');
    expect(bundle.appendSystemPrompt).toContain('模型已切换');
    expect(bundle.appendSystemPrompt).toContain('<quoted_messages>');
    expect(bundle.appendSystemPrompt).toContain('<attachments>');
    expect(bundle.appendSystemPrompt).not.toContain('danger-full-access');
  });

  it('rewrites Codex slash commands to $skill and attaches structured skill input when resolved', () => {
    const bundle = buildPrompt(
      [message({ content: '/Retro 检查一下' })],
      [attachment],
      [],
      [],
      BOT,
      undefined,
      'codex',
      {
        canonicalName: 'retro',
        args: '检查一下',
        separator: ' ',
        skillPath: '/repo/.agents/skills/retro/SKILL.md',
      },
    );

    expect(bundle.mode).toBe('slash-command');
    expect(bundle.skills).toEqual([{ name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' }]);
    expect(bundle.prompt).toContain('<bridge_context>');
    expect(bundle.prompt).toContain('"$retro 检查一下"');
    expect(bundle.prompt).toContain('/tmp/file.txt');
  });

  it('passes commands through for human senders', () => {
    const bundle = buildPrompt(
      [message({ raw: { sender: { sender_type: 'user' } } })],
      [],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.prompt).toBe('/implement 修复登录问题');
  });

  it('does not treat a non-command leading slash as a slash command', () => {
    const bundle = buildPrompt(
      [message({ content: '/ usr/local 是路径' })],
      [],
      [],
      [],
      BOT,
      undefined,
      'claude',
    );

    expect(bundle.mode).toBe('text');
    expect(bundle.appendSystemPrompt).toBeUndefined();
    expect(bundle.prompt).toContain('<user_input>');
  });
});
