import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { ProfileConfig } from '../../../src/config/profile-schema';
import type { Controls } from '../../../src/commands';
import type { ChatModeCache } from '../../../src/bot/chat-mode-cache';
import {
  createDebouncedPendingQueue,
  handleReactionIntake,
  isForwardFetchFailed,
  type FlushBatchInput,
} from '../../../src/bot/intake';
import type { PendingQueue } from '../../../src/bot/pending-queue';

afterEach(() => {
  vi.useRealTimers();
});

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_group',
    chatType: 'group',
    senderId: 'ou_user',
    content: 'hello',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1,
    ...overrides,
  };
}

describe('intake', () => {
  it('detects only merge_forward fetch_failed sentinels', () => {
    expect(
      isForwardFetchFailed(
        makeMsg({
          rawContentType: 'merge_forward',
          content: '  <forwarded_messages status="fetch_failed"/>  ',
        }),
      ),
    ).toBe(true);
    expect(
      isForwardFetchFailed(
        makeMsg({
          rawContentType: 'merge_forward',
          content: '<forwarded_messages/>',
        }),
      ),
    ).toBe(false);
    expect(
      isForwardFetchFailed(
        makeMsg({
          rawContentType: 'text',
          content: '<forwarded_messages status="fetch_failed"/>',
        }),
      ),
    ).toBe(false);
  });

  it('overrides stale group chatMode with topic when batched message carries threadId and respects debounceMs', async () => {
    vi.useFakeTimers();
    const flushed: FlushBatchInput[] = [];
    const invalidateIfStale = vi.fn().mockReturnValue(true);
    const logThreadModeOverride = vi.fn();
    const chatModeCache = {
      resolve: vi.fn().mockResolvedValue('group'),
      invalidateIfStale,
    } as unknown as ChatModeCache;

    const pending = createDebouncedPendingQueue({
      channel: {} as LarkChannel,
      controls: {
        cfg: { preferences: { replyInThreadInGroup: true } },
        profileConfig: {} as ProfileConfig,
      } as Controls,
      chatModeCache,
      logThreadModeOverride,
      debounceMs: 50,
      onFlush: async (input) => {
        flushed.push(input);
      },
    });

    pending.push('oc_group:omt_1', makeMsg({ threadId: 'omt_1' }));
    await vi.advanceTimersByTimeAsync(49);
    expect(flushed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.mode).toBe('topic');
    expect(flushed[0]?.scope).toBe('oc_group:omt_1');
    expect(invalidateIfStale).toHaveBeenCalledTimes(1);
    expect(logThreadModeOverride).toHaveBeenCalledWith({
      chatId: 'oc_group',
      resolvedMode: 'group',
      threadId: 'omt_1',
    });
  });

  it('enqueues allowed bot-target reactions and acks DONE only on added events', async () => {
    const push = vi.fn();
    const addReaction = vi.fn().mockResolvedValue(undefined);
    const channel = {
      botIdentity: { openId: 'ou_bot' },
      addReaction,
      rawClient: {
        im: {
          v1: {
            message: {
              get: vi.fn().mockResolvedValue({
                data: {
                  items: [{ chat_id: 'oc_dm', sender: { id: 'ou_bot' } }],
                },
              }),
            },
          },
        },
      },
    } as unknown as LarkChannel;
    const controls = {
      profileConfig: {
        access: { dmMode: 'allowlist', allowedUsers: ['ou_user'], admins: [], allowedChats: [] },
      },
    } as unknown as Controls;
    const chatModeCache = { resolve: vi.fn().mockResolvedValue('p2p') } as unknown as ChatModeCache;
    const reactionIntakes = new Map<string, Promise<void>>();

    await handleReactionIntake({
      evt: {
        messageId: 'om_bot_msg',
        action: 'added',
        emojiType: 'THUMBSUP',
        operator: { openId: 'ou_user' },
        actionTime: 123,
      },
      reactionIntakes,
      channel,
      appId: 'cli_app',
      controls,
      chatModeCache,
      pending: { push } as unknown as PendingQueue,
    });
    expect(push).toHaveBeenCalledWith(
      'oc_dm',
      expect.objectContaining({ rawContentType: 'reaction', messageId: 'om_bot_msg' }),
    );
    expect(addReaction).toHaveBeenCalledWith('om_bot_msg', 'DONE');

    addReaction.mockClear();
    await handleReactionIntake({
      evt: {
        messageId: 'om_bot_msg',
        action: 'removed',
        emojiType: 'THUMBSUP',
        operator: { openId: 'ou_user' },
        actionTime: 124,
      },
      reactionIntakes,
      channel,
      appId: 'cli_app',
      controls,
      chatModeCache,
      pending: { push } as unknown as PendingQueue,
    });
    expect(addReaction).not.toHaveBeenCalled();

    push.mockClear();
    await handleReactionIntake({
      evt: {
        messageId: 'om_bot_msg',
        action: 'added',
        emojiType: 'THUMBSUP',
        operator: { openId: 'ou_stranger' },
        actionTime: 125,
      },
      reactionIntakes,
      channel,
      appId: 'cli_app',
      controls,
      chatModeCache,
      pending: { push } as unknown as PendingQueue,
    });
    expect(push).not.toHaveBeenCalled();
  });
});
