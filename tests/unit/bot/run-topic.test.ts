import { describe, expect, it } from 'vitest';
import { extractRunTopic } from '../../../src/bot/run-topic.js';

describe('任务主题提取', () => {
  it('跳过纯 @ 与附件消息，清洗下一条有正文的消息且不拼接后续批次', () => {
    expect(extractRunTopic([
      {
        content: "@_user_1 <file key='file-a'>",
        mentions: [{ key: '@_user_1', name: 'Bridge' }],
        resources: [{ fileKey: 'file-a' }],
      },
      {
        content: '  ，。\r\n审查   XX 合同付款条款！  ',
        mentions: [],
        resources: [],
      },
      {
        content: '这条合并消息不能追加到标题',
        mentions: [],
        resources: [],
      },
    ])).toBe('审查 XX 合同付款条款');
  });

  it('先脱敏再按 Unicode 码点截断，避免邮箱被切成未识别的 @ 片段', () => {
    expect(extractRunTopic([{
      content: `${'前'.repeat(22)}foo@example.com`,
      mentions: [],
      resources: [],
    }])).toBe(`${'前'.repeat(22)}foo[at]…`);
    const emojiTopic = extractRunTopic([{ content: `${'😀'.repeat(30)}尾`, mentions: [], resources: [] }]);
    expect(emojiTopic).toBe(`${'😀'.repeat(29)}…`);
    expect(Array.from(emojiTopic ?? '')).toHaveLength(30);
  });

  it('30 码点以内完整保留，超出时在接近上限的标点处收尾', () => {
    expect(extractRunTopic([{
      content: '甲'.repeat(30),
      mentions: [],
      resources: [],
    }])).toBe('甲'.repeat(30));
    expect(extractRunTopic([{
      content: `${'甲'.repeat(22)}，${'乙'.repeat(20)}`,
      mentions: [],
      resources: [],
    }])).toBe(`${'甲'.repeat(22)}…`);
    expect(extractRunTopic([{
      content: `${'第'.repeat(25)}（一期）${'内容'.repeat(10)}`,
      mentions: [],
      resources: [],
    }])).toBe(`${'第'.repeat(25)}（一期）…`);
  });

  it('有正文时保留结构化的人类 @ 对象，纯 @ 消息才跳过', () => {
    expect(extractRunTopic([
      { content: '@_user_1', mentions: [{ key: '@_user_1', name: 'Alice' }], resources: [] },
      { content: '请 @Alice 复核合同', mentions: [{ key: '@_user_2', name: 'Alice' }], resources: [] },
    ])).toBe('请 @Alice 复核合同');
    expect(extractRunTopic([{
      content: 'x@y.com @Alice 复核',
      mentions: [{ key: '@_user_3', name: 'Alice' }],
      resources: [],
    }])).toBe('x[at]y.com @Alice 复核');
  });

  it('将表情回复转为中文标题，并覆盖常见映射、取消、未知表情与畸形载荷', () => {
    expect(extractRunTopic([{
      content: '[reaction] {"action":"added","emojiType":"OK","operatorOpenId":"ou_1","messageId":"om_1"}',
      rawContentType: 'reaction',
      mentions: [],
      resources: [],
    }])).toBe('表情回复：OK');
    expect(extractRunTopic([{
      content: '[reaction] {"action":"added","emojiType":"OK"}',
      mentions: [],
      resources: [],
    }])).toBe('表情回复：OK');
    expect(extractRunTopic([{
      content: '[reaction] {"action":"added","emojiType":"THUMBSUP"}',
      rawContentType: 'reaction',
      mentions: [],
      resources: [],
    }])).toBe('表情回复：点赞');
    expect(extractRunTopic([{
      content: '[reaction] {"action":"removed","emojiType":"OK"}',
      rawContentType: 'reaction',
      mentions: [],
      resources: [],
    }])).toBe('取消表情回复：OK');
    expect(extractRunTopic([{
      content: '[reaction] {"action":"added","emojiType":"CUSTOM_WAVE"}',
      rawContentType: 'reaction',
      mentions: [],
      resources: [],
    }])).toBe('表情回复：CUSTOM_WAVE');
    expect(extractRunTopic([{
      content: '[reaction] not-json',
      rawContentType: 'reaction',
      mentions: [],
      resources: [],
    }])).toBe('表情回复');
  });

  it('同批次存在真实正文时优先正文标题，非正文消息（表情/合并转发）作为兜底', () => {
    expect(extractRunTopic([
      {
        content: '[reaction] {"action":"added","emojiType":"OK"}',
        rawContentType: 'reaction',
        mentions: [],
        resources: [],
      },
      {
        content: '顺便看下这个 PR',
        mentions: [],
        resources: [],
      },
    ])).toBe('顺便看下这个 PR');
    expect(extractRunTopic([{
      content: '<sticker key="sticker_key"/>',
      rawContentType: 'sticker',
      mentions: [],
      resources: [],
    }])).toBe('表情消息');
    expect(extractRunTopic([{
      content: '<sticker key="sticker_key"/>',
      mentions: [],
      resources: [{ fileKey: 'sticker_key' }],
    }])).toBe('表情消息');
    expect(extractRunTopic([{
      content: '<sticker key="sticker_key"/> 看看这个',
      mentions: [],
      resources: [{ fileKey: 'sticker_key' }],
    }])).toBe('看看这个');
    expect(extractRunTopic([{
      content: '<forwarded_messages><msg>hi</msg></forwarded_messages>',
      rawContentType: 'merge_forward',
      mentions: [],
      resources: [],
    }])).toBe('合并转发消息');
  });
});
