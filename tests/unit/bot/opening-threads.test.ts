import { describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  findMatchingOpeningGroupThread,
  isOpeningNewGroupTopic,
  registerOpeningGroupThread,
  type OpeningGroupThread,
} from '../../../src/bot/opening-threads';

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: 'ou_user',
    content: 'hi',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1,
    ...overrides,
  };
}

describe('opening-threads', () => {
  it('treats replyInThread without threadId as opening a new topic unless batch contains a card_action', () => {
    expect(isOpeningNewGroupTopic([makeMsg()], { replyInThread: true }, undefined)).toBe(true);
    expect(isOpeningNewGroupTopic([makeMsg()], { replyInThread: true }, 'omt_1')).toBe(false);
    expect(isOpeningNewGroupTopic([makeMsg()], {}, undefined)).toBe(false);
    expect(
      isOpeningNewGroupTopic(
        [makeMsg({ rawContentType: 'card_action' })],
        { replyInThread: true },
        undefined,
      ),
    ).toBe(false);
  });

  it('matches opening threads by discoveredThreadId, anchor rootId, or sole active entry', () => {
    const entryA: OpeningGroupThread = {
      runScope: 'oc_chat:opening:om_a',
      anchorMessageIds: new Set(['om_a']),
      linkedChildScopes: new Set(),
      discoveredThreadId: 'omt_a',
    };
    const entryB: OpeningGroupThread = {
      runScope: 'oc_chat:opening:om_b',
      anchorMessageIds: new Set(['om_b']),
      linkedChildScopes: new Set(),
    };
    const entries = new Set([entryA, entryB]);

    expect(findMatchingOpeningGroupThread(undefined, makeMsg())).toBeUndefined();
    expect(findMatchingOpeningGroupThread(entries, makeMsg({ threadId: 'omt_a' }))).toBe(entryA);
    expect(findMatchingOpeningGroupThread(entries, makeMsg({ rootId: 'om_b' }))).toBe(entryB);
    expect(findMatchingOpeningGroupThread(entries, makeMsg({ rootId: 'om_unknown' }))).toBeUndefined();
    expect(findMatchingOpeningGroupThread(entries, makeMsg())).toBeUndefined();
    expect(findMatchingOpeningGroupThread(new Set([entryB]), makeMsg())).toBe(entryB);
  });

  it('registers opening entry, cleans up map when empty, and unblocks all linked child scopes on release', () => {
    const map = new Map<string, Set<OpeningGroupThread>>();
    const unblock = vi.fn();

    const handle = registerOpeningGroupThread(
      map,
      'oc_chat',
      'oc_chat:opening:om_1',
      [makeMsg({ messageId: 'om_1' }), makeMsg({ messageId: 'om_2' })],
    );

    expect(map.get('oc_chat')?.size).toBe(1);
    expect(handle.entry.anchorMessageIds).toEqual(new Set(['om_1', 'om_2']));
    handle.entry.linkedChildScopes.add('oc_chat:omt_1');
    handle.entry.linkedChildScopes.add('oc_chat:omt_2');

    handle.release({ unblock });
    expect(map.has('oc_chat')).toBe(false);
    expect(unblock).toHaveBeenCalledWith('oc_chat:omt_1');
    expect(unblock).toHaveBeenCalledWith('oc_chat:omt_2');
  });
});
