import { maskEmails } from '../card/mask-email';

export interface RunTopicMessage {
  content: string;
  rawContentType?: string;
  resources: readonly { fileKey: string }[];
  mentions?: readonly { key?: string; name?: string }[];
}

const DEFAULT_TOPIC_CODE_POINTS = 30;
const TOPIC_TRUNCATION_BOUNDARY = /[\s，。；：！？、,.;:!?）】》」』”’〕〉—–…⋯]/u;
const TOPIC_CLOSING_BOUNDARY = /[）】》」』”’〕〉]/u;
const TOPIC_BOUNDARY_LOOKBACK = 10;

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

function truncateTopic(text: string): string {
  const points = Array.from(text);
  if (points.length <= DEFAULT_TOPIC_CODE_POINTS) return text;
  // 省略号占用 1 个码点，正文最多保留 DEFAULT_TOPIC_CODE_POINTS - 1 个。
  const budget = DEFAULT_TOPIC_CODE_POINTS - 1;
  let cut = budget;
  // 只在接近上限的窗口内找标点，避免为早先的标点牺牲过多正文。
  const lowestBoundary = Math.max(0, budget - TOPIC_BOUNDARY_LOOKBACK);
  for (let index = budget - 1; index >= lowestBoundary; index -= 1) {
    const boundary = points[index] ?? '';
    if (TOPIC_TRUNCATION_BOUNDARY.test(boundary)) {
      // 收尾类标点保留在标题内，其余标点取其之前的正文。
      cut = TOPIC_CLOSING_BOUNDARY.test(boundary) ? index + 1 : index;
      break;
    }
  }
  return `${points.slice(0, cut).join('')}…`;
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
