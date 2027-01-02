import { describe, expect, it, vi } from 'vitest';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { ProfileConfig } from '../../../src/config/profile-schema';
import type { Controls } from '../../../src/commands';
import type { MediaCache } from '../../../src/media/cache';
import type { ActiveRuns } from '../../../src/bot/active-runs';
import type { PendingQueue } from '../../../src/bot/pending-queue';
import { enqueueScopeChain, shouldAttemptSteer, tryRouteSteer } from '../../../src/bot/steer-router';

function makeMsg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    messageId: 'om_steer',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_user',
    content: '改用方案 B',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1,
    ...overrides,
  };
}

function makeControls(busyMessage: 'queue' | 'steer' = 'steer', agentKind: 'claude' | 'codex' | 'antigravity' = 'claude'): Controls {
  return {
    cfg: { preferences: { busyMessageMode: busyMessage } },
    profileConfig: {
      agentKind,
      attachments: {},
    } as ProfileConfig,
  } as Controls;
}

describe('steer-router', () => {
  it('serializes async tasks per scope key in FIFO order without blocking other keys', async () => {
    const chains = new Map<string, Promise<void>>();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = enqueueScopeChain(chains, 's1', async () => {
      order.push('s1-1-start');
      await firstGate;
      order.push('s1-1-end');
    });
    const p2 = enqueueScopeChain(chains, 's1', async () => {
      order.push('s1-2');
    });
    const p3 = enqueueScopeChain(chains, 's2', async () => {
      order.push('s2-1');
    });

    await p3;
    expect(order).toEqual(['s1-1-start', 's2-1']);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['s1-1-start', 's2-1', 's1-1-end', 's1-2']);
    expect(chains.size).toBe(0);
  });

  it('skips steer for queue mode, matched opening topics, slash-prefixed messages, or runs without steer()', () => {
    const steer = vi.fn();
    const activeRuns = { get: () => ({ run: { steer }, interrupted: false }) } as unknown as ActiveRuns;
    const bot = { openId: 'ou_bot' };

    expect(shouldAttemptSteer({ controls: makeControls('queue'), matchedOpening: false, emsg: makeMsg(), botIdentity: bot, activeRuns, scope: 'oc_chat' })).toBe(false);
    expect(shouldAttemptSteer({ controls: makeControls('steer'), matchedOpening: true, emsg: makeMsg(), botIdentity: bot, activeRuns, scope: 'oc_chat' })).toBe(false);
    expect(shouldAttemptSteer({ controls: makeControls('steer'), matchedOpening: false, emsg: makeMsg({ content: '/stop' }), botIdentity: bot, activeRuns, scope: 'oc_chat' })).toBe(false);
    expect(shouldAttemptSteer({ controls: makeControls('steer'), matchedOpening: false, emsg: makeMsg(), botIdentity: bot, activeRuns: { get: () => ({ run: {}, interrupted: false }) } as unknown as ActiveRuns, scope: 'oc_chat' })).toBe(false);
    expect(shouldAttemptSteer({ controls: makeControls('steer'), matchedOpening: false, emsg: makeMsg(), botIdentity: bot, activeRuns, scope: 'oc_chat' })).toBe(true);
  });

  it('injects accepted steer directly with images for Codex and falls back to pending when rejected', async () => {
    const steer = vi.fn().mockResolvedValue(true);
    const activeRun = { run: { steer }, interrupted: false };
    const activeRuns = { get: () => activeRun } as unknown as ActiveRuns;
    const push = vi.fn().mockReturnValue(1);
    const pending = { has: () => false, push } as unknown as PendingQueue;
    const addReaction = vi.fn().mockResolvedValue('r_steer');
    const channel = { botIdentity: { openId: 'ou_bot' }, addReaction } as unknown as LarkChannel;
    const media = {
      resolve: vi.fn().mockResolvedValue([
        { path: '/tmp/a.png', kind: 'image', requiredness: 'optional', decision: 'accepted' },
      ]),
    } as unknown as MediaCache;
    const steerWrites = new Map<string, Promise<void>>();

    await tryRouteSteer({
      channel,
      controls: makeControls('steer', 'codex'),
      activeRuns,
      pending,
      media,
      steerWrites,
      scope: 'oc_chat',
      chatMode: 'p2p',
      emsg: makeMsg(),
      matchedOpening: false,
      debounceMs: 600,
    });

    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]?.[0]).toContain('实时插话');
    expect(steer.mock.calls[0]?.[0]).toContain('改用方案 B');
    expect(steer.mock.calls[0]?.[1]).toEqual({ images: ['/tmp/a.png'] });
    expect(addReaction).toHaveBeenCalledWith('om_steer', expect.any(String));
    expect(push).not.toHaveBeenCalled();

    addReaction.mockClear();
    steer.mockResolvedValueOnce(false);
    await tryRouteSteer({
      channel,
      controls: makeControls('steer', 'codex'),
      activeRuns,
      pending,
      media,
      steerWrites,
      scope: 'oc_chat',
      chatMode: 'p2p',
      emsg: makeMsg({ messageId: 'om_fallback' }),
      matchedOpening: false,
      debounceMs: 600,
    });

    expect(addReaction).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith('oc_chat', expect.objectContaining({ messageId: 'om_fallback' }));

    steer.mockRejectedValueOnce(new Error('steer transport failed'));
    await tryRouteSteer({
      channel,
      controls: makeControls('steer', 'claude'),
      activeRuns,
      pending,
      media,
      steerWrites,
      scope: 'oc_chat',
      chatMode: 'p2p',
      emsg: makeMsg({ messageId: 'om_throw' }),
      matchedOpening: false,
      debounceMs: 600,
    });

    expect(steer.mock.calls[2]?.[1]).toBeUndefined();
    expect(push).toHaveBeenCalledWith('oc_chat', expect.objectContaining({ messageId: 'om_throw' }));

    steer.mockClear();
    await tryRouteSteer({
      channel,
      controls: makeControls('steer', 'claude'),
      activeRuns,
      pending: { has: () => true, push } as unknown as PendingQueue,
      media,
      steerWrites,
      scope: 'oc_chat',
      chatMode: 'p2p',
      emsg: makeMsg({ messageId: 'om_queued_guard' }),
      matchedOpening: false,
      debounceMs: 600,
    });
    expect(steer).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith('oc_chat', expect.objectContaining({ messageId: 'om_queued_guard' }));
  });
});
