import type { NormalizedMessage } from '@larksuite/channel';
import type { ChatMode } from './chat-mode-cache';

/**
 * Send options that put a reply where the conversation lives.
 *
 * Group chats answer in-thread under the triggering message: in a topic group
 * that keeps the reply in the user's existing topic; in a regular group it
 * opens a topic anchored at the message (unless `replyInThreadInGroup` is
 * explicitly `false`), so each request and its follow-ups stay together instead
 * of scrolling flat. DMs have no topic to anchor to, and a chat-mode lookup
 * failure falls back to 'group' — chatType keeps them flat.
 *
 * A topic-group event whose threadId could not be recovered stays flat on
 * purpose: guessing a thread would drop the reply into a brand-new topic.
 */
export function replySendOpts(input: {
  chatType: NormalizedMessage['chatType'];
  chatMode: ChatMode;
  threadId?: string;
  messageId: string;
  replyInThreadInGroup?: boolean;
}): { replyTo: string; replyInThread?: true } {
  const threadReply =
    input.chatType === 'group' &&
    ((input.chatMode === 'group' && input.replyInThreadInGroup !== false) ||
      (input.chatMode === 'topic' && Boolean(input.threadId)));
  return {
    replyTo: input.messageId,
    ...(threadReply ? { replyInThread: true as const } : {}),
  };
}
