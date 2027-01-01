import { maskEmails } from '../card/mask-email';

export interface RunTopicMessage {
  content: string;
  runTopicHint?: string;
  rawContentType?: string;
  resources: readonly { fileKey: string }[];
  mentions?: readonly { key?: string; name?: string }[];
}

const DEFAULT_TOPIC_MAX_WIDTH = 22;
const ELLIPSIS_DISPLAY_WIDTH = 2;
const TOPIC_BOUNDARY_LOOKBACK_WIDTH = 6;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ZERO_WIDTH_CODE_POINT = /^[\p{Mark}\p{Emoji_Modifier}\u200D\uFE0E\uFE0F]$/u;
const WIDE_GRAPHEME_PATTERN = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
const WIDE_CODE_POINT =
  /[\u1100-\u115F\u2E80-\u303E\u3040-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]/u;
const TOPIC_TRUNCATION_BOUNDARY = /[\s，。；：！？、,.;:!?）】》」』”’〕〉—–…⋯]/u;
const TOPIC_CLOSING_BOUNDARY = /[）】》」』”’〕〉]/u;

const REACTION_EMOJI_LABELS: Record<string, string> = {
  OK: 'OK',
  THUMBSUP: '点赞',
  DONE: '完成',
  SMILE: '微笑',
  HEART: '爱心',
  APPLAUSE: '鼓掌',
  CLAP: '鼓掌',
  JIAYI: '+1',
  FISTBUMP: '碰拳',
  THANKS: '谢谢',
  LGTM: 'LGTM',
  CHECKMARK: '已确认',
  CROSSMARK: '叉号',
  MUSCLE: '加油',
  FIRE: '火',
  PARTY: '庆祝',
  THINKING: '思考',
  EYES: '在看',
  SALUTE: '致敬',
  ROSE: '玫瑰',
  COFFEE: '咖啡',
  BEER: '干杯',
  GET: '收到',
  ONIT: '处理中',
  YES: '同意',
  NO: '不同意',
  LAUGH: '大笑',
  JOYFUL: '开心',
  CRY: '流泪',
  SOB: '大哭',
  SURPRISED: '惊讶',
  SLAP: '捂脸',
  FACEPALM: '捂脸',
  WAVE: '挥手',
  HANDSHAKE: '握手',
  PRAY: '拜托',
  '100': '满分',
  STAR: '收藏',
  PIN: '置顶',
};

function isReactionMessage(message: RunTopicMessage): boolean {
  return (
    message.rawContentType === 'reaction' ||
    message.content.trim().startsWith('[reaction]')
  );
}

function isStickerOnlyMessage(message: RunTopicMessage): boolean {
  const trimmed = message.content.trim();
  if (message.rawContentType === 'sticker') return true;
  return /^<sticker\b[^>]*\/?>$/i.test(trimmed);
}

function isMergeForwardMessage(message: RunTopicMessage): boolean {
  return (
    message.rawContentType === 'merge_forward' ||
    message.content.trim().startsWith('<forwarded_messages')
  );
}

function extractFallbackNonTextTopic(message: RunTopicMessage): string | undefined {
  if (isReactionMessage(message)) {
    const trimmed = message.content.trim();
    const rawJson = trimmed.replace(/^\[reaction\]\s*/i, '');
    let action: string | undefined;
    let emojiType: string | undefined;
    try {
      const parsed = JSON.parse(rawJson) as { action?: unknown; emojiType?: unknown };
      if (typeof parsed?.action === 'string') action = parsed.action;
      if (typeof parsed?.emojiType === 'string') emojiType = parsed.emojiType.trim();
    } catch {
      // Fallback to generic reaction label when JSON payload is malformed.
    }
    const label = emojiType
      ? (REACTION_EMOJI_LABELS[emojiType.toUpperCase()] ?? emojiType)
      : undefined;
    if (action === 'removed') {
      return label ? `取消表情回复：${label}` : '取消表情回复';
    }
    return label ? `表情回复：${label}` : '表情回复';
  }
  if (isStickerOnlyMessage(message)) {
    return '表情消息';
  }
  if (isMergeForwardMessage(message)) {
    return '合并转发消息';
  }
  return undefined;
}

export function extractRunTopic(messages: readonly RunTopicMessage[]): string | undefined {
  const fileKeys = messages.flatMap((message) => message.resources.map(({ fileKey }) => fileKey));
  for (const message of messages) {
    if (isReactionMessage(message) || isMergeForwardMessage(message)) continue;
    const hint = message.runTopicHint ? normalizeTopicText(message.runTopicHint) : '';
    if (hint) {
      return truncateTopic(maskEmails(hint));
    }
    const withAttachmentsRemoved = stripAttachmentRefs(message.content, fileKeys)
      .replace(/<sticker\b[^>]*\/?>/gi, '');
    const withoutMentions = normalizeTopicText(stripMentionRefs(withAttachmentsRemoved, message.mentions));
    const text = normalizeTopicText(withoutMentions ? withAttachmentsRemoved : withoutMentions);
    if (!text) continue;
    return truncateTopic(maskEmails(text));
  }
  for (const message of messages) {
    const fallback = extractFallbackNonTextTopic(message);
    if (!fallback) continue;
    return truncateTopic(maskEmails(fallback));
  }
  return undefined;
}

function graphemeDisplayWidth(grapheme: string): number {
  if (WIDE_GRAPHEME_PATTERN.test(grapheme)) return 2;
  let width = 0;
  for (const ch of Array.from(grapheme)) {
    if (ZERO_WIDTH_CODE_POINT.test(ch)) continue;
    width += WIDE_CODE_POINT.test(ch) ? 2 : 1;
  }
  return width;
}

function truncateTopic(text: string): string {
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (item) => item.segment);
  const cumulativeWidths: number[] = [];
  let totalWidth = 0;
  for (const grapheme of graphemes) {
    totalWidth += graphemeDisplayWidth(grapheme);
    cumulativeWidths.push(totalWidth);
  }
  if (totalWidth <= DEFAULT_TOPIC_MAX_WIDTH) return text;
  // 省略号按宽 2 计算，正文最多保留 DEFAULT_TOPIC_MAX_WIDTH - 2。
  const budget = DEFAULT_TOPIC_MAX_WIDTH - ELLIPSIS_DISPLAY_WIDTH;
  let cut = 0;
  while (cut < graphemes.length && (cumulativeWidths[cut] ?? 0) <= budget) {
    cut += 1;
  }
  const cutWidth = cut > 0 ? (cumulativeWidths[cut - 1] ?? 0) : 0;
  const lowestWidth = Math.max(0, cutWidth - TOPIC_BOUNDARY_LOOKBACK_WIDTH);
  // 只在接近上限的视觉宽度窗口内找标点，避免为早先的标点牺牲过多正文。
  for (let index = cut - 1; index > 0; index -= 1) {
    const widthAfter = cumulativeWidths[index] ?? 0;
    if (widthAfter < lowestWidth) break;
    const boundary = graphemes[index] ?? '';
    if (TOPIC_TRUNCATION_BOUNDARY.test(boundary)) {
      const candidate = TOPIC_CLOSING_BOUNDARY.test(boundary) ? index + 1 : index;
      if (candidate > 0) {
        cut = candidate;
        break;
      }
    }
  }
  return `${graphemes.slice(0, cut).join('').trimEnd()}…`;
}

function normalizeTopicText(text: string): string {
  return text
    .replace(/\r\n?|\n/g, ' ')
    .trim()
    .replace(/^\p{P}+|\p{P}+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function stripAttachmentRefs(text: string, fileKeys: readonly string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    out = out.replace(
      new RegExp(
        `<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`,
        'gi',
      ),
      '',
    );
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

function stripMentionRefs(text: string, mentions: RunTopicMessage['mentions']): string {
  let out = text;
  for (const mention of mentions ?? []) {
    if (mention.key) out = out.split(mention.key).join('');
    if (mention.name) {
      const token = `@${mention.name}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(^|[\\s\\p{P}])${token}(?=$|[\\s\\p{P}])`, 'gu'), '$1');
    }
  }
  return out;
}
