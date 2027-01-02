import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import type { QuotedContext } from '../../../src/bot/quote';
import type { LocalAttachment } from '../../../src/media/cache';
import {
  buildPrompt,
  replyQuoteTargetForMessage,
} from '../../../src/bot/prompt-builder';

const BOT = { openId: 'ou_bot', name: '小吴助手' };

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: 'ou_user',
    content: '你好',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1,
    ...overrides,
  };
}

function makeQuote(overrides: Partial<QuotedContext> = {}): QuotedContext {
  return {
    messageId: 'om_quote',
    senderId: 'ou_quoted',
    senderName: '张三',
    senderType: 'user',
    createdAt: '2026-01-01T00:00:00.000Z',
    content: '引用内容',
    rawContentType: 'text',
    ...overrides,
  };
}

const sampleAttachment = {
  absPath: '/tmp/sample.txt',
  kind: 'file',
  requiredness: 'optional',
  decision: 'accepted',
} as LocalAttachment;

describe('prompt-builder', () => {
  describe('replyQuoteTargetForMessage', () => {
    it('returns undefined when replyToMessageId is absent', () => {
      expect(replyQuoteTargetForMessage(makeMsg(), 'group')).toBeUndefined();
    });

    it('drops structural topic root anchor replies in topic mode', () => {
      const msg = makeMsg({
        threadId: 'omt_1',
        rootId: 'om_root',
        replyToMessageId: 'om_root',
      });
      expect(replyQuoteTargetForMessage(msg, 'topic')).toBeUndefined();
      expect(replyQuoteTargetForMessage(msg, 'group')).toBe('om_root');
    });

    it('keeps explicit replies to non-root messages in topic mode', () => {
      const msg = makeMsg({
        threadId: 'omt_1',
        rootId: 'om_root',
        replyToMessageId: 'om_reply',
      });
      expect(replyQuoteTargetForMessage(msg, 'topic')).toBe('om_reply');
    });
  });

  describe('buildPrompt context serialization and fallbacks', () => {
    it('annotates multi-sender batches with sender name and type while deduplicating mentions', () => {
      const bundle = buildPrompt(
        [
          makeMsg({
            messageId: 'om_a',
            senderId: 'ou_a',
            senderName: 'Alice',
            mentions: [
              { key: '@_1', openId: 'ou_bot', name: '小吴助手', isBot: true },
              { key: '@_2', openId: 'ou_b', name: 'Bob', isBot: false },
            ],
            content: '第一句',
          }),
          makeMsg({
            messageId: 'om_b',
            senderId: 'ou_b',
            senderName: 'Bob',
            raw: { sender: { sender_type: 'app' } },
            mentions: [
              { key: '@_3', openId: 'ou_bot', name: '小吴助手', isBot: true },
              { key: '@_4', name: '无ID用户', isBot: false },
              { key: '@_4', name: '无ID用户', isBot: false },
            ],
            content: '第二句',
          }),
        ],
        [],
        [],
        [],
        BOT,
      );

      expect(bundle.mode).toBe('text');
      expect(bundle.prompt).toContain('[Alice]: 第一句');
      expect(bundle.prompt).toContain('[Bob (bot)]: 第二句');
      const contextMatch = bundle.prompt.match(/<bridge_context>\n([^\n]+)\n<\/bridge_context>/);
      const context = JSON.parse(contextMatch?.[1] ?? '{}') as {
        mentions?: Array<{ openId?: string; name?: string }>;
      };
      expect(context.mentions).toEqual([
        { openId: 'ou_bot', name: '小吴助手', isBot: true },
        { openId: 'ou_b', name: 'Bob', isBot: false },
        { name: '无ID用户', isBot: false },
      ]);
    });

    it('serializes interactive card JSON payloads and falls back to raw string when invalid JSON', () => {
      const bundle = buildPrompt(
        [
          makeMsg({
            messageId: 'om_card_json',
            rawContentType: 'interactive',
            content: '[card]',
            raw: { message: { content: JSON.stringify({ title: '审批卡', ok: true }) } },
          }),
          makeMsg({
            messageId: 'om_card_raw',
            rawContentType: 'interactive',
            content: '[card]',
            raw: { message: { content: '{not-json' } },
          }),
        ],
        [],
      );

      expect(bundle.prompt).toContain('"title":"审批卡"');
      expect(bundle.prompt).toContain('{not-json');
    });

    it('uses appropriate placeholder user text for attachment-only, quote-only, and bare ping batches', () => {
      const withAttachment = buildPrompt(
        [
          makeMsg({
            content: '<file key="f1" name="a.txt"/>',
            resources: [{ type: 'file', fileKey: 'f1', fileName: 'a.txt' }],
          }),
        ],
        [sampleAttachment],
      );
      expect(withAttachment.prompt).toContain('请看下面的附件。');

      const withQuote = buildPrompt([makeMsg({ content: '   ' })], [], [makeQuote()]);
      expect(withQuote.prompt).toContain('请根据其引用的消息识别并处理请求');

      const barePing = buildPrompt([makeMsg({ content: '   ' })], []);
      expect(barePing.prompt).toContain('（ping）');
    });

    it('appends extra instructions and preserves topicContext sender metadata', () => {
      const bundle = buildPrompt(
        [makeMsg({ content: '继续' })],
        [],
        [makeQuote()],
        [makeQuote({ messageId: 'om_topic', senderType: 'bot', content: '话题前文' })],
        BOT,
        ['附加指令A'],
        'claude',
      );

      expect(bundle.prompt).toContain('附加指令A');
      expect(bundle.prompt).toContain('不要 unset LARK_CHANNEL');
      expect(bundle.prompt).toContain('话题前文');
      expect(bundle.prompt).toContain('引用内容');
    });
  });
});
