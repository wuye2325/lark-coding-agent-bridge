import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NEW_PROFILE_REPLY_PRESET,
  NEW_PROFILE_DEFAULT_REPLY_PREFERENCES,
  REPLY_STYLE_PRESETS,
  formatCustomReplyStyleSummary,
  getReplyStylePreset,
  isReplyStylePresetId,
  replyStyleDisplayLabel,
  replyStylePresetPreferences,
  resolveReplyStylePreset,
} from '../../../src/config/reply-style-presets';

describe('reply-style-presets', () => {
  it('defines the 4 agreed presets with expected underlying field mappings', () => {
    expect(REPLY_STYLE_PRESETS.map((p) => p.id)).toEqual([
      'concise_card',
      'transparent_process',
      'cot_bubble',
      'plain_text',
    ]);

    expect(replyStylePresetPreferences('concise_card')).toEqual({
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });
    expect(replyStylePresetPreferences('transparent_process')).toEqual({
      messageReply: 'card',
      showToolCalls: true,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });
    expect(replyStylePresetPreferences('cot_bubble')).toEqual({
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'brief',
      busyMessageMode: 'steer',
    });
    expect(replyStylePresetPreferences('plain_text')).toEqual({
      messageReply: 'text',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'queue',
    });
  });

  it('round-trips every preset id and validates preset ids strictly', () => {
    for (const preset of REPLY_STYLE_PRESETS) {
      expect(isReplyStylePresetId(preset.id)).toBe(true);
      expect(getReplyStylePreset(preset.id)).toEqual(preset);
      expect(resolveReplyStylePreset(replyStylePresetPreferences(preset.id))).toBe(preset.id);
      expect(replyStyleDisplayLabel(preset.id)).toBe(preset.name);
    }

    expect(isReplyStylePresetId('custom')).toBe(false);
    expect(isReplyStylePresetId('markdown')).toBe(false);
    expect(replyStyleDisplayLabel('custom')).toBe('自定义');
  });

  it('resolves non-preset combinations to custom', () => {
    expect(
      resolveReplyStylePreset({
        messageReply: 'markdown',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'steer',
      }),
    ).toBe('custom');
    expect(
      resolveReplyStylePreset({
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'detailed',
        busyMessageMode: 'steer',
      }),
    ).toBe('custom');
    expect(
      resolveReplyStylePreset({
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'queue',
      }),
    ).toBe('custom');
    expect(
      resolveReplyStylePreset({
        messageReply: 'text',
        showToolCalls: true,
        cotMessages: 'off',
        busyMessageMode: 'queue',
      }),
    ).toBe('custom');
  });

  it('defaults new profiles to concise_card with messageReplyMigrated true', () => {
    expect(DEFAULT_NEW_PROFILE_REPLY_PRESET).toBe('concise_card');
    expect(getReplyStylePreset('concise_card').isDefault).toBe(true);
    expect(REPLY_STYLE_PRESETS.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['concise_card']);
    expect(NEW_PROFILE_DEFAULT_REPLY_PREFERENCES).toEqual({
      messageReply: 'card',
      messageReplyMigrated: true,
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });
  });

  it('formats a readable Chinese summary for custom combinations', () => {
    expect(
      formatCustomReplyStyleSummary({
        messageReply: 'markdown',
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
      }),
    ).toBe('流式 Markdown 卡片 / 显示工具 / CoT 过程消息：详细 / 排队等待');

    expect(
      formatCustomReplyStyleSummary({
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'brief',
        busyMessageMode: 'steer',
      }),
    ).toBe('CardKit 2.0 卡片 / 隐藏工具 / CoT 过程消息：简略 / 实时插话（steer）');
  });
});
