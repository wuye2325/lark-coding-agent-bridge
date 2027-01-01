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

  it('先脱敏再按视觉宽度截断，避免邮箱泄露裸 @ 或切半 emoji', () => {
    const emailTopic = extractRunTopic([{
      content: `${'前'.repeat(8)}foo@example.com`,
      mentions: [],
      resources: [],
    }]);
    expect(emailTopic).toBe(`${'前'.repeat(8)}foo[…`);
    expect(emailTopic).not.toContain('@');

    expect(extractRunTopic([{ content: `${'😀'.repeat(11)}`, mentions: [], resources: [] }]))
      .toBe('😀'.repeat(11));
    const emojiTopic = extractRunTopic([{ content: `${'😀'.repeat(12)}`, mentions: [], resources: [] }]);
    expect(emojiTopic).toBe(`${'😀'.repeat(10)}…`);
    expect(Array.from(emojiTopic ?? '')).toHaveLength(11);

    // 复合 emoji（ZWJ、肤色修饰符、国旗区位符）按字素簇原子截断，不留残片。
    expect(extractRunTopic([{
      content: `${'前'.repeat(9)}👨‍💻${'后'.repeat(5)}`,
      mentions: [],
      resources: [],
    }])).toBe(`${'前'.repeat(9)}👨‍💻…`);
    expect(extractRunTopic([{
      content: `${'前'.repeat(10)}👨‍💻后`,
      mentions: [],
      resources: [],
    }])).toBe(`${'前'.repeat(10)}…`);
    expect(extractRunTopic([{
      content: `${'前'.repeat(9)}👍🏽${'后'.repeat(5)}`,
      mentions: [],
      resources: [],
    }])).toBe(`${'前'.repeat(9)}👍🏽…`);
    expect(extractRunTopic([{
      content: '🇨🇳'.repeat(11),
      mentions: [],
      resources: [],
    }])).toBe('🇨🇳'.repeat(11));
    expect(extractRunTopic([{
      content: '🇨🇳'.repeat(12),
      mentions: [],
      resources: [],
    }])).toBe(`${'🇨🇳'.repeat(10)}…`);
  });

  it('视觉宽度 22 以内完整保留，超出时在接近上限的标点或括号边界收尾', () => {
    expect(extractRunTopic([{ content: '甲'.repeat(11), mentions: [], resources: [] }]))
      .toBe('甲'.repeat(11));
    expect(extractRunTopic([{ content: '甲'.repeat(12), mentions: [], resources: [] }]))
      .toBe(`${'甲'.repeat(10)}…`);
    expect(extractRunTopic([{ content: 'a'.repeat(22), mentions: [], resources: [] }]))
      .toBe('a'.repeat(22));
    expect(extractRunTopic([{ content: 'a'.repeat(25), mentions: [], resources: [] }]))
      .toBe(`${'a'.repeat(20)}…`);
    expect(extractRunTopic([{
      content: '严格按灰度顺序先通过 uu-ssh duanyu 升级 /Users/wuye/Downloads',
      mentions: [],
      resources: [],
    }])).toBe('严格按灰度顺序先通过…');
    expect(extractRunTopic([{
      content: '审查合同付款条款，然后再看附件',
      mentions: [],
      resources: [],
    }])).toBe('审查合同付款条款…');
    expect(extractRunTopic([{
      content: '合同审查（一期）补充内容说明',
      mentions: [],
      resources: [],
    }])).toBe('合同审查（一期）…');
  });

  it('优先使用非空 runTopicHint 作初始标题，纯空白时回退到正文', () => {
    expect(extractRunTopic([{
      content: '这是一段非常非常长的按钮背后提示词，不应该直接显示在手机卡片顶栏上',
      runTopicHint: '  串行升段煜+邓  ',
      mentions: [],
      resources: [],
    }])).toBe('串行升段煜+邓');

    expect(extractRunTopic([{
      content: '普通短问题',
      runTopicHint: '   ',
      mentions: [],
      resources: [],
    }])).toBe('普通短问题');

    expect(extractRunTopic([
      { content: '首条消息标题', mentions: [], resources: [] },
      { content: '次条长提示词', runTopicHint: '不应覆盖首条', mentions: [], resources: [] },
    ])).toBe('首条消息标题');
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
