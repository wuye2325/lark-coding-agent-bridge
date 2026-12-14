import { describe, expect, it } from 'vitest';
import { replySendOpts } from '../../../src/bot/reply-send-opts';

describe('replySendOpts', () => {
  it('threads a regular-group reply under the message that triggered it', () => {
    expect(
      replySendOpts({ chatType: 'group', chatMode: 'group', messageId: 'om_root' }),
    ).toEqual({ replyTo: 'om_root', replyInThread: true });
  });

  it('keeps a topic-group reply in its existing topic', () => {
    expect(
      replySendOpts({
        chatType: 'group',
        chatMode: 'topic',
        threadId: 'omt_topic',
        messageId: 'om_in_topic',
      }),
    ).toEqual({ replyTo: 'om_in_topic', replyInThread: true });
  });

  it('stays flat when a topic-group event lost its threadId', () => {
    expect(
      replySendOpts({ chatType: 'group', chatMode: 'topic', messageId: 'om_no_thread' }),
    ).toEqual({ replyTo: 'om_no_thread' });
  });

  it('stays flat in a DM even when chat-mode resolution fell back to group', () => {
    expect(
      replySendOpts({ chatType: 'p2p', chatMode: 'group', messageId: 'om_dm' }),
    ).toEqual({ replyTo: 'om_dm' });
  });
});
