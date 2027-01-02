import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { capabilityForProfile } from '../../../src/agent/capability';
import type { ProfileConfig } from '../../../src/config/profile-schema';
import type { CallbackRegistryStore } from '../../../src/card/callback-registry';
import type { SessionStore } from '../../../src/session/store';
import type { WorkspaceStore } from '../../../src/workspace/store';
import {
  createOpenedTopicBinder,
  createThreadModeOverrideLogger,
  findMatchingOpeningGroupThread,
  isOpeningNewGroupTopic,
  registerOpeningGroupThread,
  type OpeningGroupThread,
} from '../../../src/bot/opening-threads';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

  it('logs thread mode override once as warn and subsequently as info, and binds opened topic state', async () => {
    const logger = createThreadModeOverrideLogger();
    expect(() => logger({ chatId: 'oc_chat', resolvedMode: 'group', threadId: 'omt_1' })).not.toThrow();
    expect(() => logger({ chatId: 'oc_chat', resolvedMode: 'group', threadId: 'omt_2' })).not.toThrow();

    const cwd = mkdtempSync(join(tmpdir(), 'lca-topic-bind-'));
    tempDirs.push(cwd);
    const setCwd = vi.fn();
    const setIdleTimeoutMinutes = vi.fn();
    const setSession = vi.fn();
    const rebindRunScope = vi.fn().mockResolvedValue(true);
    const lastRunModelByScope = new Map<string, string>();
    const profileConfig = {
      agentKind: 'claude',
      access: {
        admins: [],
        allowedUsers: ['ou_user'],
        allowedChats: ['oc_chat'],
        requireMentionInGroup: false,
      },
      workspaces: { default: cwd, allowedRoots: [cwd] },
      permissions: { defaultAccess: 'write', allowDangerouslySkipPermissions: true },
      attachments: {
        maxBytes: 1024,
        maxImageBytes: 1024,
        maxPerBatch: 5,
        allowedMimePrefixes: ['text/', 'image/'],
      },
      codex: {},
    } as unknown as ProfileConfig;
    const entry: OpeningGroupThread = {
      runScope: 'oc_chat:opening:om_1',
      anchorMessageIds: new Set(['om_1']),
      linkedChildScopes: new Set(),
      discoveredThreadId: 'omt_new',
    };
    const binder = createOpenedTopicBinder({
      openingNewGroupTopic: true,
      openingEntry: entry,
      channel: {} as LarkChannel,
      chatId: 'oc_chat',
      runScope: entry.runScope,
      runId: 'run_1',
      anchorMessageId: 'om_1',
      scopeContext: { source: 'im', chatId: 'oc_chat', actorId: 'ou_user' },
      policyAttachments: [],
      prompt: 'hi',
      cwd,
      accessDecision: { ok: true, reason: 'allowed-user' },
      capability: capabilityForProfile(profileConfig),
      controls: { profileConfig },
      sessions: {
        getIdleTimeoutMinutes: (scope: string) => (scope === 'oc_chat' ? 15 : undefined),
        setIdleTimeoutMinutes,
        set: setSession,
      } as unknown as SessionStore,
      workspaces: {
        cwdFor: (scope: string) => (scope === 'oc_chat' ? cwd : undefined),
        setCwd,
      } as unknown as WorkspaceStore,
      lastRunModelByScope,
      modelSelection: 'default',
      callbackRegistry: { rebindRunScope } as unknown as CallbackRegistryStore,
    });
    binder.observeSystemEvent({ type: 'system', sessionId: 'sess_new' });
    await binder.tryBind();

    expect(binder.getBoundTopic()?.scope).toBe('oc_chat:omt_new');
    expect(setCwd).toHaveBeenCalledWith('oc_chat:omt_new', cwd);
    expect(setIdleTimeoutMinutes).toHaveBeenCalledWith('oc_chat:omt_new', 15);
    expect(lastRunModelByScope.get('oc_chat:omt_new')).toBe('default');
    expect(rebindRunScope).toHaveBeenCalledWith('run_1', 'oc_chat:omt_new', expect.any(String));
    expect(setSession).toHaveBeenCalledWith('oc_chat:omt_new', 'sess_new', cwd);

    // sessionReset 后不再回绑。
    const resetEntry: OpeningGroupThread = { ...entry, sessionReset: true, discoveredThreadId: 'omt_reset' };
    const resetBinder = createOpenedTopicBinder({
      openingNewGroupTopic: true,
      openingEntry: resetEntry,
      channel: {} as LarkChannel,
      chatId: 'oc_chat',
      runScope: resetEntry.runScope,
      runId: 'run_2',
      anchorMessageId: 'om_2',
      scopeContext: { source: 'im', chatId: 'oc_chat', actorId: 'ou_user' },
      policyAttachments: [],
      prompt: 'hi',
      cwd,
      accessDecision: { ok: true, reason: 'allowed-user' },
      capability: capabilityForProfile(profileConfig),
      controls: { profileConfig },
      sessions: { getIdleTimeoutMinutes: () => undefined, setIdleTimeoutMinutes, set: setSession } as unknown as SessionStore,
      workspaces: { cwdFor: () => undefined, setCwd } as unknown as WorkspaceStore,
      lastRunModelByScope,
      modelSelection: 'default',
    });
    await resetBinder.tryBind();
    expect(resetBinder.getBoundTopic()).toBeUndefined();
  });
});
