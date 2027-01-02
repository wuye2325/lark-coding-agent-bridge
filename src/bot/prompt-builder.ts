import type { NormalizedMessage } from '@larksuite/channel';
import {
  buildAgentPrompt,
  buildAntigravitySlashDelta,
  buildSlashCommandPrompt,
  type AgentPromptBundle,
  type BridgePromptInteractiveCard,
  type BridgePromptMention,
  type BridgePromptQuotedMessage,
  type BridgePromptTopicMessage,
} from '../agent/prompt';
import type { AgentKind } from '../config/profile-schema';
import { toPromptAttachment } from '../media/attachment';
import type { LocalAttachment } from '../media/cache';
import type { ChatMode } from './chat-mode-cache';
import type { QuotedContext } from './quote';
import { stripAttachmentRefs } from './run-topic';
import type { ResolvedSlashCommand } from './slash-gate';
import {
  classifySlashBatch,
  formatCodexSkillUserText,
  formatSlashCommandText,
  senderTypeOf,
  type SlashBotIdentity,
} from './slash-routing';

export const BRIDGE_AGENT_INSTRUCTIONS = [
  '你在 bridge 进程中运行，普通 lark-cli 会继承 LARK_CHANNEL=1 并进入 bridge-bound 模式。',
  '不要 unset LARK_CHANNEL / LARK_CHANNEL_HOME / LARK_CHANNEL_PROFILE / LARKSUITE_CLI_CONFIG_DIR，也不要用 env -u LARK_CHANNEL 绕回本机普通配置。',
  'Codex bridge 默认使用 danger-full-access 对齐 Claude bridge 的 bypassPermissions 行为，因此 lark-cli 应能像用户本机终端一样访问 keychain。',
  '如果提示 lark-channel context detected but not bound，停止当前操作并请用户重启 bridge 或运行 bridge doctor/preflight；不要改用普通 profile，不要自行 bind，也不要直接读取 config.json 里的账号或密钥。',
];

export const CODEX_REPLY_ROUTING_INSTRUCTION =
  '过程说明只通过 assistant 中间输出交给 Bridge 投递到 COT；COT 关闭或不可用时由 Bridge 省略。' +
  '不得调用 lark-cli、HTTP 或消息工具发送过程说明。需要用户回答的澄清问题、授权请求和最终结果仍正常回复。';

export const CODEX_COT_PROGRESS_INSTRUCTION =
  '本轮启用了 COT。开始处理时，先通过 assistant 中间输出提供一条简短、面向用户的进度说明，由 Bridge 展示在 COT 气泡中，概括正在核对或准备采取的动作；' +
  '不要输出内部推理，也不要复述用户问题。若任务有多步或调用工具，只在关键状态变化时再更新；最后仍需正常回答用户。';

export const STEER_INSTRUCTION =
  '这是一条在任务执行过程中的实时插话（steer）。请结合当前进度调整方向，不要把它当成一个全新的独立任务重新开始。';

export function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  topicContext: QuotedContext[] = [],
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
  agentKind?: AgentKind,
  resolvedSlash?: ResolvedSlashCommand,
): AgentPromptBundle {
  const first = batch[0];
  if (!first) return { mode: 'text', prompt: '' };

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // 防抖窗口合并了多条消息（群聊机器人互 @ 场景常来自多名发送者）时，
  // 给每段加上发送者标注便于区分；单条消息保持原文。
  const annotate = batch.length > 1;
  const texts = batch
    .map((m) => {
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return annotate ? `${senderAnnotation(m)} ${text}` : text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : attachments.length > 0
        ? '请看下面的附件。'
        : quotes.length > 0
          ? '用户仅 @ 了你，请根据其引用的消息识别并处理请求；不要将此视为普通 ping。'
          : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  const senderType = senderTypeOf(first);
  const mentions = mergeMentions(batch);

  const context = {
    chatId: first.chatId,
    chatType: first.chatType,
    senderId: first.senderId,
    ...(first.senderName ? { senderName: first.senderName } : {}),
    ...(senderType ? { senderType } : {}),
    ...(botIdentity?.openId ? { botOpenId: botIdentity.openId } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(first.threadId ? { threadId: first.threadId } : {}),
    messageIds: batch.map((m) => m.messageId),
    source: 'im' as const,
  };
  const instructions =
    extraInstructions && extraInstructions.length > 0
      ? [...BRIDGE_AGENT_INSTRUCTIONS, ...extraInstructions]
      : BRIDGE_AGENT_INSTRUCTIONS;

  const effectiveSlash =
    resolvedSlash ?? resolveImplicitSlash(batch, botIdentity, agentKind);
  if (effectiveSlash) {
    if (agentKind === 'claude') {
      return buildSlashCommandPrompt({
        command: formatSlashCommandText(
          effectiveSlash.canonicalName,
          effectiveSlash.args,
          effectiveSlash.separator,
        ),
        context,
        instructions,
        topicContext: topicContext.map(toPromptTopicMessage),
        quotedMessages: quotes.map(toPromptQuote),
        attachments: attachments.map(toPromptAttachment),
      });
    }
    if (agentKind === 'antigravity') {
      return {
        mode: 'slash-command',
        prompt: formatSlashCommandText(
          effectiveSlash.canonicalName,
          effectiveSlash.args,
          effectiveSlash.separator,
        ),
        appendSystemPrompt: buildAntigravitySlashDelta({
          context,
          extraInstructions,
          topicContext: topicContext.map(toPromptTopicMessage),
          quotedMessages: quotes.map(toPromptQuote),
          attachments: attachments.map(toPromptAttachment),
        }),
      };
    }
    if (agentKind === 'codex') {
      const codexUserInput = formatCodexSkillUserText(
        effectiveSlash.canonicalName,
        effectiveSlash.args,
        effectiveSlash.separator,
      );
      return {
        mode: 'slash-command',
        prompt: buildAgentPrompt({
          context,
          instructions,
          userInput: codexUserInput,
          ...(topicContext.length > 0 ? { topicContext: topicContext.map(toPromptTopicMessage) } : {}),
          quotedMessages: quotes.map(toPromptQuote),
          interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
          attachments: attachments.map(toPromptAttachment),
        }),
        ...(effectiveSlash.skillPath
          ? { skills: [{ name: effectiveSlash.canonicalName, path: effectiveSlash.skillPath }] }
          : {}),
      };
    }
  }

  return {
    mode: 'text',
    prompt: buildAgentPrompt({
      context,
      instructions,
      userInput: userPart,
      ...(topicContext.length > 0 ? { topicContext: topicContext.map(toPromptTopicMessage) } : {}),
      quotedMessages: quotes.map(toPromptQuote),
      interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
      attachments: attachments.map(toPromptAttachment),
    }),
  };
}

export function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // 飞书话题群里普通跟帖也会携带 root_id/parent_id 指向话题根锚点，按结构关系忽略而非引用。
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

// 仅兼容未预解析的直接调用路径；生产入站运行须先经 gateSlashCommand 完成指令目录与权限门禁。
function resolveImplicitSlash(
  batch: NormalizedMessage[],
  botIdentity: SlashBotIdentity | undefined,
  agentKind?: AgentKind,
): ResolvedSlashCommand | undefined {
  if (agentKind !== 'claude' && agentKind !== 'antigravity') return undefined;
  const classified = classifySlashBatch(batch, botIdentity);
  if (classified.kind !== 'slash') return undefined;
  return {
    canonicalName: classified.slash.name,
    args: classified.mergedArgs,
    separator: classified.slash.separator,
  };
}

function senderAnnotation(msg: NormalizedMessage): string {
  const name = msg.senderName ?? msg.senderId;
  const type = senderTypeOf(msg);
  return type ? `[${name} (${type})]:` : `[${name}]:`;
}

function mergeMentions(batch: NormalizedMessage[]): BridgePromptMention[] {
  const seen = new Set<string>();
  const out: BridgePromptMention[] = [];
  for (const msg of batch) {
    for (const mention of msg.mentions ?? []) {
      const dedupeKey = mention.openId ?? `${mention.name ?? ''}:${mention.key}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        ...(mention.isBot !== undefined ? { isBot: mention.isBot } : {}),
      });
    }
  }
  return out;
}

function toPromptQuote(q: QuotedContext): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptTopicMessage(q: QuotedContext): BridgePromptTopicMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: parseJsonOrRaw(rawContent),
  };
}

function parseJsonOrRaw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
