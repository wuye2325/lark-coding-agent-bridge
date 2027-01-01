import type { AppPreferences, BusyMessageMode, CotMessagesMode, MessageReplyMode } from './schema';

export type ReplyStylePresetId =
  | 'concise_card'
  | 'transparent_process'
  | 'cot_bubble'
  | 'plain_text';

export type ReplyStyleSelection = ReplyStylePresetId | 'custom';

export interface ReplyStylePreferences {
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  cotMessages: CotMessagesMode;
  busyMessageMode: BusyMessageMode;
}

export interface ReplyStylePreset {
  id: ReplyStylePresetId;
  name: string;
  optionLabel: string;
  shortDesc: string;
  isDefault?: boolean;
  preferences: ReplyStylePreferences;
}

export const REPLY_STYLE_PRESETS: readonly ReplyStylePreset[] = [
  {
    id: 'concise_card',
    name: '简洁卡片',
    optionLabel: '简洁卡片（推荐默认）',
    shortDesc: '卡片流式进度，跑完只留干净结果，支持随时插话',
    isDefault: true,
    preferences: {
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    },
  },
  {
    id: 'transparent_process',
    name: '透明过程',
    optionLabel: '透明过程',
    shortDesc: '卡片展示工具步骤，跑完折叠进「过程详情」，支持随时插话',
    preferences: {
      messageReply: 'card',
      showToolCalls: true,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    },
  },
  {
    id: 'cot_bubble',
    name: '独立思考气泡',
    optionLabel: '独立思考气泡',
    shortDesc: '卡片主回复 + 独立 CoT 过程消息气泡，支持随时插话',
    preferences: {
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'brief',
      busyMessageMode: 'steer',
    },
  },
  {
    id: 'plain_text',
    name: '极简纯文字',
    optionLabel: '极简纯文字',
    shortDesc: '仅发普通文字回复，新消息自动排队等待',
    preferences: {
      messageReply: 'text',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'queue',
    },
  },
];

export const DEFAULT_NEW_PROFILE_REPLY_PRESET: ReplyStylePresetId = 'concise_card';

export const NEW_PROFILE_DEFAULT_REPLY_PREFERENCES: Pick<
  AppPreferences,
  'messageReply' | 'messageReplyMigrated' | 'showToolCalls' | 'cotMessages' | 'busyMessageMode'
> = {
  ...replyStylePresetPreferences(DEFAULT_NEW_PROFILE_REPLY_PRESET),
  messageReplyMigrated: true,
};

export function isReplyStylePresetId(value: string): value is ReplyStylePresetId {
  return REPLY_STYLE_PRESETS.some((preset) => preset.id === value);
}

export function getReplyStylePreset(id: ReplyStylePresetId): ReplyStylePreset {
  const preset = REPLY_STYLE_PRESETS.find((item) => item.id === id);
  if (!preset) {
    throw new Error(`unknown reply style preset: ${id}`);
  }
  return preset;
}

export function replyStylePresetPreferences(id: ReplyStylePresetId): ReplyStylePreferences {
  return { ...getReplyStylePreset(id).preferences };
}

export function resolveReplyStylePreset(prefs: ReplyStylePreferences): ReplyStyleSelection {
  const match = REPLY_STYLE_PRESETS.find(
    ({ preferences }) =>
      preferences.messageReply === prefs.messageReply &&
      preferences.showToolCalls === prefs.showToolCalls &&
      preferences.cotMessages === prefs.cotMessages &&
      preferences.busyMessageMode === prefs.busyMessageMode,
  );
  return match ? match.id : 'custom';
}

export function replyStyleDisplayLabel(selection: ReplyStyleSelection): string {
  if (selection === 'custom') return '自定义';
  return getReplyStylePreset(selection).name;
}

export function replyModeLabel(mode: MessageReplyMode): string {
  if (mode === 'card') return 'CardKit 2.0 卡片';
  if (mode === 'markdown') return '流式 Markdown 卡片';
  return '纯文本';
}

export function cotMessagesLabel(mode: CotMessagesMode): string {
  if (mode === 'brief') return '简略';
  if (mode === 'detailed') return '详细';
  return '关闭';
}

export function busyMessageModeLabel(mode: BusyMessageMode): string {
  return mode === 'steer' ? '实时插话（steer）' : '排队等待';
}

export function formatCustomReplyStyleSummary(prefs: ReplyStylePreferences): string {
  const tools = prefs.showToolCalls ? '显示工具' : '隐藏工具';
  return `${replyModeLabel(prefs.messageReply)} / ${tools} / CoT 过程消息：${cotMessagesLabel(prefs.cotMessages)} / ${busyMessageModeLabel(prefs.busyMessageMode)}`;
}
