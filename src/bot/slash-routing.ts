import type { NormalizedMessage } from '@larksuite/channel';
import { stripAttachmentRefs } from './run-topic';

/** Match a leading `/command` token followed by whitespace or end-of-text. */
export const SLASH_COMMAND_RE = /^\/([A-Za-z0-9][\w:-]*)([\s]|$)/;

const LEADING_AT_SLASH_RE = /^@\S+\s+(\/[A-Za-z0-9][\w:-]*(?:\s|$))/;

export interface SlashBotIdentity {
  openId?: string;
  name?: string;
}

export interface ParsedLeadingSlash {
  rawCommand: string;
  name: string;
  separator: string;
  args: string;
  fullText: string;
}

export type SlashBatchClassification<T extends NormalizedMessage = NormalizedMessage> =
  | { kind: 'text' }
  | {
      kind: 'slash';
      batch: T[];
      slash: ParsedLeadingSlash;
      mergedArgs: string;
      mergedCommandText: string;
    }
  | {
      kind: 'split-and-slash';
      currentBatch: T[];
      deferredMessages: T[];
      slash: ParsedLeadingSlash;
      mergedArgs: string;
      mergedCommandText: string;
    };

const BLOCKED_TUI_COMMANDS = new Set([
  'color',
  'focus',
  'rename',
  'heapdump',
  'output-style',
  'mcp',
  'fast',
  'autocompact',
  'auto-mode-setup',
  'reload-plugins',
  'reload-skills',
  'import',
  'design-consent',
  'design-revoke',
]);

/**
 * Classify the sender as human or bot from the raw Feishu event
 * (`sender.sender_type`: 'user' = human, 'app' = bot).
 */
export function senderTypeOf(msg: NormalizedMessage): 'user' | 'bot' | undefined {
  const raw = msg.raw as { sender?: { sender_type?: unknown } } | undefined;
  const senderType = raw?.sender?.sender_type;
  if (senderType === 'user') return 'user';
  if (senderType === 'app' || senderType === 'bot') return 'bot';
  return undefined;
}

/** Parse a leading `/command [args]` while preserving multiline arguments. */
export function extractLeadingSlash(text: string): ParsedLeadingSlash | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!;
  const rawCommand = `/${name}`;
  const rest = trimmed.slice(rawCommand.length);
  const args = rest.trim();
  if (!args) {
    return {
      rawCommand,
      name,
      separator: '',
      args: '',
      fullText: rawCommand,
    };
  }
  const leadingWs = rest.slice(0, rest.length - rest.trimStart().length);
  const separator = leadingWs.includes('\n') ? '\n' : ' ';
  return {
    rawCommand,
    name,
    separator,
    args,
    fullText: `${rawCommand}${separator}${args}`,
  };
}

/**
 * Strip attachment placeholders and any leftover leading `@botName` mention
 * (for rich-text `post` / `md` fallbacks when `mentionedBot` is true), without
 * removing human mentions or mentions in command arguments.
 */
export function cleanMessageForSlash(
  msg: Pick<NormalizedMessage, 'content' | 'resources' | 'mentionedBot' | 'mentions'>,
  botIdentity?: SlashBotIdentity,
  extraFileKeys?: readonly string[],
): string {
  const fileKeys =
    extraFileKeys && extraFileKeys.length > 0
      ? extraFileKeys
      : msg.resources.map((r) => r.fileKey);
  let out = stripAttachmentRefs(msg.content, fileKeys).trim();
  if (!out || !msg.mentionedBot) return out;

  const botNames = collectBotNames(msg, botIdentity);
  for (const name of botNames) {
    const prefix = `@${name}`;
    if (!out.startsWith(prefix)) continue;
    const after = out.slice(prefix.length);
    if (after === '' || /^\s/.test(after) || after.startsWith('/')) {
      out = after.trim();
      break;
    }
  }
  return out;
}

function collectBotNames(
  msg: Pick<NormalizedMessage, 'mentions'>,
  botIdentity?: SlashBotIdentity,
): string[] {
  const names = new Set<string>();
  if (botIdentity?.name?.trim()) names.add(botIdentity.name.trim());
  for (const mention of msg.mentions ?? []) {
    if (mention.isBot && mention.name?.trim()) names.add(mention.name.trim());
  }
  return [...names].sort((a, b) => b.length - a.length);
}

/** Narrow intake fast-lane predicate: true only for registered Bridge built-ins. */
export function isRegisteredBuiltinCommand(
  msg: Pick<NormalizedMessage, 'content' | 'resources' | 'mentionedBot' | 'mentions' | 'rawContentType'>,
  botIdentity: SlashBotIdentity | undefined,
  builtinNames: readonly string[],
): boolean {
  if (msg.rawContentType === 'interactive') return false;
  const builtinSet = new Set(builtinNames.map((n) => (n.startsWith('/') ? n : `/${n}`).toLowerCase()));
  const cleaned = cleanMessageForSlash(msg, botIdentity);
  const direct = extractLeadingSlash(cleaned);
  if (direct) return builtinSet.has(direct.rawCommand.toLowerCase());
  const fallbackMatch = LEADING_AT_SLASH_RE.exec(cleaned);
  if (!fallbackMatch?.[1]) return false;
  const afterAt = extractLeadingSlash(fallbackMatch[1]);
  return Boolean(afterAt && builtinSet.has(afterAt.rawCommand.toLowerCase()));
}

/** True when the cleaned message starts with `/` (skips steer and queues instead). */
export function isSlashPrefixedMessage(
  msg: Pick<NormalizedMessage, 'content' | 'resources' | 'mentionedBot' | 'mentions' | 'rawContentType'>,
  botIdentity?: SlashBotIdentity,
): boolean {
  if (msg.rawContentType === 'interactive') return false;
  return cleanMessageForSlash(msg, botIdentity).startsWith('/');
}

/**
 * Block Agent built-in commands that conflict with Bridge state or only work
 * in an interactive terminal UI, returning Chinese user guidance.
 */
export function checkBlockedCliCommand(name: string): string | undefined {
  const lower = name.trim().replace(/^\//, '').toLowerCase();
  if (!lower) return undefined;
  if (lower === 'clear') {
    return '暂不支持直接调用底层 CLI 的 `/clear`（会与 Bridge 会话状态失步）。请改用 Bridge 内建命令 `/new`（或 `/reset`）开启新会话。';
  }
  if (lower === 'model') {
    return '暂不支持直接调用底层 CLI 的 `/model`（会与 Bridge 配置失步）。请改用 `/config` 调整模型。';
  }
  if (lower === 'effort') {
    return '暂不支持直接调用底层 CLI 的 `/effort`（会与 Bridge 配置失步）。请改用 `/config` 调整思考程度。';
  }
  if (BLOCKED_TUI_COMMANDS.has(lower) || lower.startsWith('__')) {
    return `指令 \`/${name.replace(/^\//, '')}\` 属于终端交互或内部保留指令，暂不支持在飞书侧直接调用。查看可用 Bridge 命令请发送 \`/help\`。`;
  }
  return undefined;
}

/** Classify a debounced batch into ordinary text, single slash turn, or split slash turn. */
export function classifySlashBatch<T extends NormalizedMessage>(
  batch: readonly T[],
  botIdentity?: SlashBotIdentity,
): SlashBatchClassification<T> {
  if (batch.length === 0) return { kind: 'text' };

  const senderId = batch[0]!.senderId;
  for (const msg of batch) {
    if (msg.rawContentType === 'interactive') return { kind: 'text' };
    if (senderTypeOf(msg) === 'bot') return { kind: 'text' };
    if (msg.senderId !== senderId) return { kind: 'text' };
  }

  const allFileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  const cleanedTexts = batch.map((m) => cleanMessageForSlash(m, botIdentity, allFileKeys));
  const slashIndices: number[] = [];
  const parsedByIndex = new Map<number, ParsedLeadingSlash>();

  for (let i = 0; i < cleanedTexts.length; i++) {
    const parsed = extractLeadingSlash(cleanedTexts[i]!);
    if (parsed) {
      slashIndices.push(i);
      parsedByIndex.set(i, parsed);
    }
  }

  if (slashIndices.length === 0) return { kind: 'text' };

  const firstIdx = slashIndices[0]!;
  const firstSlash = parsedByIndex.get(firstIdx)!;
  const hasMultiple = slashIndices.length >= 2;
  const splitIdx = hasMultiple ? slashIndices[1]! : batch.length;
  const currentBatch = batch.slice(0, splitIdx);
  const deferredMessages = hasMultiple ? batch.slice(splitIdx) : [];

  const argParts: string[] = [];
  for (let i = 0; i < splitIdx; i++) {
    if (i === firstIdx) {
      if (firstSlash.args) argParts.push(firstSlash.args);
      continue;
    }
    const extra = cleanedTexts[i]!;
    if (extra) argParts.push(extra);
  }
  const mergedArgs = argParts.join('\n\n');
  const mergedCommandText = formatSlashCommandText(
    firstSlash.name,
    mergedArgs,
    firstSlash.separator,
  );

  if (hasMultiple) {
    return {
      kind: 'split-and-slash',
      currentBatch,
      deferredMessages,
      slash: firstSlash,
      mergedArgs,
      mergedCommandText,
    };
  }
  return {
    kind: 'slash',
    batch: currentBatch,
    slash: firstSlash,
    mergedArgs,
    mergedCommandText,
  };
}

/** Rebuild `/<canonicalName>` with preserved separator and multiline args. */
export function formatSlashCommandText(
  canonicalName: string,
  args: string,
  originalSeparator = ' ',
): string {
  const cleanName = canonicalName.replace(/^\//, '');
  if (!args) return `/${cleanName}`;
  const sep = originalSeparator.includes('\n') ? '\n' : ' ';
  return `/${cleanName}${sep}${args}`;
}

/** Rewrite a matched slash command into Codex `$<canonicalName>` text form. */
export function formatCodexSkillUserText(
  canonicalName: string,
  args: string,
  originalSeparator = ' ',
): string {
  const cleanName = canonicalName.replace(/^\//, '');
  if (!args) return `$${cleanName}`;
  const sep = originalSeparator.includes('\n') ? '\n' : ' ';
  return `$${cleanName}${sep}${args}`;
}
