import type { NormalizedMessage } from '@larksuite/channel';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdk = vi.hoisted(() => ({ channel: undefined as unknown }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => sdk.channel,
}));

import { startChannel } from '../../../src/bot/channel.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  sdk.channel = undefined;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('Claude 原生实时插话（steer）集成', () => {
  it('steers follow-up messages in arrival order with Get reaction, queues slash commands and fallback on rejection', async () => {
    const firstTurnGate = deferred<void>();
    const steeredPrompts: string[] = [];
    const startedRuns: AgentRunOptions[] = [];
    let allowSteer = true;

    const agent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        startedRuns.push(opts);
        const turnIndex = startedRuns.length;
        return {
          runId: opts.runId,
          steer(prompt: string) {
            if (!allowSteer) return false;
            steeredPrompts.push(prompt);
            return true;
          },
          events: (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'system', sessionId: `sess-${turnIndex}` };
            if (turnIndex === 1) {
              await firstTurnGate.promise;
            }
            yield { type: 'final_text', content: `done-${turnIndex}` };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
          async stop() { firstTurnGate.resolve(); },
          async waitForExit() { return true; },
        };
      },
    };

    const tmp = await createTmpProfile('claude-steer-int-');
    const base = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
      preferences: { busyMessageMode: 'steer' },
    });
    const cfg = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};
    const addReaction = vi.fn(async (_msgId: string, emoji: string) => `r_${emoji}`);

    sdk.channel = {
      botIdentity: { openId: 'ou_bot', name: 'Bridge' },
      on(next: typeof handlers) { Object.assign(handlers, next); },
      async connect() {},
      async disconnect() {},
      async getChatMode() { return 'group'; },
      async getAppInfo() { return { ownerId: 'ou_owner' }; },
      async listChats() { return []; },
      async send() { return { messageId: 'om_sent' }; },
      addReaction,
      async removeReaction() {},
      rawClient: {
        request: vi.fn(async () => ({ data: { items: [] } })),
        im: { v1: { messageReaction: {
          create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
          delete: vi.fn(async () => ({})),
        } } },
      },
    };

    const bridge = await startChannel({
      cfg,
      agent,
      sessions,
      workspaces,
      appPaths: {
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.json'),
        keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
      },
      controls: {
        profile: 'test',
        profileConfig: cfg,
        cfg,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        processId: 'test',
      },
    });
    cleanups.push(async () => {
      firstTurnGate.resolve();
      await bridge.disconnect();
      await Promise.all([sessions.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const deliver = (messageId: string, content: string) =>
      handlers.message?.({
        messageId,
        content,
        resources: [],
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: 'text',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);

    // 1. Start turn 1
    await deliver('om_1', '开始执行长任务');
    await vi.waitFor(() => expect(startedRuns).toHaveLength(1));

    // 2. Concurrent follow-ups should steer in order and receive Get reaction
    await Promise.all([
      deliver('om_steer_1', '插话第一条'),
      deliver('om_steer_2', '插话第二条'),
    ]);
    await vi.waitFor(() => expect(steeredPrompts).toHaveLength(2));
    expect(steeredPrompts[0]).toContain('插话第一条');
    expect(steeredPrompts[1]).toContain('插话第二条');
    await vi.waitFor(() => {
      expect(addReaction).toHaveBeenCalledWith('om_steer_1', 'Get');
      expect(addReaction).toHaveBeenCalledWith('om_steer_2', 'Get');
    });

    // 3. Slash command must NOT steer — it queues for the next turn
    await deliver('om_slash', '/compact');
    expect(steeredPrompts).toHaveLength(2);

    // 4. When steer() returns false, follow-up falls back to pending queue
    allowSteer = false;
    await deliver('om_fallback', '被拒绝后排队的消息');
    expect(steeredPrompts).toHaveLength(2);

    // Release turn 1: queued messages run in turn 2
    firstTurnGate.resolve();
    await vi.waitFor(() => expect(startedRuns.length).toBeGreaterThanOrEqual(2));
    expect(startedRuns[1]!.prompt).toContain('/compact');
  });

  it('defaults to queueing follow-up messages when busyMessageMode is unset', async () => {
    const firstTurnGate = deferred<void>();
    const steer = vi.fn(() => true);
    const startedRuns: AgentRunOptions[] = [];

    const agent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        startedRuns.push(opts);
        const turnIndex = startedRuns.length;
        return {
          runId: opts.runId,
          steer,
          events: (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'system', sessionId: `sess-${turnIndex}` };
            if (turnIndex === 1) await firstTurnGate.promise;
            yield { type: 'final_text', content: `done-${turnIndex}` };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
          async stop() { firstTurnGate.resolve(); },
          async waitForExit() { return true; },
        };
      },
    };

    const tmp = await createTmpProfile('claude-queue-default-');
    const base = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
    });
    const cfg = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};
    const addReaction = vi.fn(async (_msgId: string, emoji: string) => `r_${emoji}`);

    sdk.channel = {
      botIdentity: { openId: 'ou_bot', name: 'Bridge' },
      on(next: typeof handlers) { Object.assign(handlers, next); },
      async connect() {},
      async disconnect() {},
      async getChatMode() { return 'group'; },
      async getAppInfo() { return { ownerId: 'ou_owner' }; },
      async listChats() { return []; },
      async send() { return { messageId: 'om_sent' }; },
      addReaction,
      async removeReaction() {},
      rawClient: {
        request: vi.fn(async () => ({ data: { items: [] } })),
        im: { v1: { messageReaction: {
          create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
          delete: vi.fn(async () => ({})),
        } } },
      },
    };

    const bridge = await startChannel({
      cfg,
      agent,
      sessions,
      workspaces,
      appPaths: {
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.json'),
        keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
      },
      controls: {
        profile: 'test',
        profileConfig: cfg,
        cfg,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        processId: 'test',
      },
    });
    cleanups.push(async () => {
      firstTurnGate.resolve();
      await bridge.disconnect();
      await Promise.all([sessions.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const deliver = (messageId: string, content: string) =>
      handlers.message?.({
        messageId,
        content,
        resources: [],
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: 'text',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);

    await deliver('om_1', '第一轮');
    await vi.waitFor(() => expect(startedRuns).toHaveLength(1));

    await deliver('om_2', '默认应排队的消息');
    expect(steer).not.toHaveBeenCalled();
    expect(addReaction).not.toHaveBeenCalledWith('om_2', 'Get');

    firstTurnGate.resolve();
    await vi.waitFor(() => expect(startedRuns).toHaveLength(2));
    expect(startedRuns[1]!.prompt).toContain('默认应排队的消息');
  });

  it('serializes rapid steers in FIFO order even when the first has a slower quote lookup', async () => {
    const firstTurnGate = deferred<void>();
    const quoteGate = deferred<void>();
    const steeredPrompts: string[] = [];
    const steer = vi.fn((prompt: string) => {
      steeredPrompts.push(prompt);
      return true;
    });
    const startedRuns: AgentRunOptions[] = [];

    const agent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        startedRuns.push(opts);
        return {
          runId: opts.runId,
          steer,
          events: (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'system', sessionId: 'sess-fifo' };
            await firstTurnGate.promise;
            yield { type: 'final_text', content: 'done' };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
          async stop() { firstTurnGate.resolve(); },
          async waitForExit() { return true; },
        };
      },
    };

    const tmp = await createTmpProfile('claude-steer-fifo-');
    const base = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
    });
    const cfg = {
      ...base,
      preferences: { ...base.preferences, busyMessageMode: 'steer' as const },
      workspaces: { ...base.workspaces, default: tmp.workspace },
    };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};

    sdk.channel = {
      botIdentity: { openId: 'ou_bot', name: 'Bridge' },
      on(next: typeof handlers) { Object.assign(handlers, next); },
      async connect() {},
      async disconnect() {},
      async getChatMode() { return 'group'; },
      async getAppInfo() { return { ownerId: 'ou_owner' }; },
      async listChats() { return []; },
      async send() { return { messageId: 'om_sent' }; },
      async addReaction() { return 'r_1'; },
      async removeReaction() {},
      async getMessage(id: string) {
        await quoteGate.promise;
        return {
          messageId: id,
          content: '被引用的消息',
          rawContentType: 'text',
          senderId: 'ou_user',
          senderName: 'User',
        };
      },
      rawClient: {
        request: vi.fn(async () => ({ data: { items: [] } })),
        im: { v1: { messageReaction: {
          create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
          delete: vi.fn(async () => ({})),
        } } },
      },
    };

    const bridge = await startChannel({
      cfg,
      agent,
      sessions,
      workspaces,
      appPaths: {
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.json'),
        keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
      },
      controls: {
        profile: 'test',
        profileConfig: cfg,
        cfg,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        processId: 'test',
      },
    });
    cleanups.push(async () => {
      quoteGate.resolve();
      firstTurnGate.resolve();
      await bridge.disconnect();
      await Promise.all([sessions.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const deliver = (messageId: string, content: string, parentId?: string) =>
      handlers.message?.({
        messageId,
        content,
        ...(parentId ? { parentId } : {}),
        resources: [],
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: 'text',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);

    await deliver('om_1', '第一轮');
    await vi.waitFor(() => expect(startedRuns).toHaveLength(1));

    // Fire msg 2 (with slow quote fetch) and msg 3 (plain text) concurrently.
    const p2 = deliver('om_2', '第一条插话', 'om_quoted');
    const p3 = deliver('om_3', '第二条插话');

    // Release quote fetch after a short delay; msg 2 must still be steered before msg 3.
    await new Promise((r) => setTimeout(r, 20));
    quoteGate.resolve();
    await Promise.all([p2, p3]);

    expect(steeredPrompts).toHaveLength(2);
    expect(steeredPrompts[0]).toContain('第一条插话');
    expect(steeredPrompts[1]).toContain('第二条插话');
  });

  it('does not jump ahead of already-queued pending messages when switching queue -> steer mid-turn', async () => {
    const firstTurnGate = deferred<void>();
    const steer = vi.fn(() => true);
    const startedRuns: AgentRunOptions[] = [];

    const agent: AgentAdapter = {
      id: 'claude',
      displayName: 'Claude Code',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        startedRuns.push(opts);
        const turnIndex = startedRuns.length;
        return {
          runId: opts.runId,
          steer,
          events: (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'system', sessionId: `sess-${turnIndex}` };
            if (turnIndex === 1) await firstTurnGate.promise;
            yield { type: 'final_text', content: `done-${turnIndex}` };
            yield { type: 'done', terminationReason: 'normal' };
          })(),
          async stop() { firstTurnGate.resolve(); },
          async waitForExit() { return true; },
        };
      },
    };

    const tmp = await createTmpProfile('claude-steer-pending-');
    const base = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
    });
    const cfg = {
      ...base,
      preferences: { ...base.preferences, busyMessageMode: 'queue' as 'queue' | 'steer' },
      workspaces: { ...base.workspaces, default: tmp.workspace },
    };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};

    sdk.channel = {
      botIdentity: { openId: 'ou_bot', name: 'Bridge' },
      on(next: typeof handlers) { Object.assign(handlers, next); },
      async connect() {},
      async disconnect() {},
      async getChatMode() { return 'group'; },
      async getAppInfo() { return { ownerId: 'ou_owner' }; },
      async listChats() { return []; },
      async send() { return { messageId: 'om_sent' }; },
      async addReaction() { return 'r_1'; },
      async removeReaction() {},
      rawClient: {
        request: vi.fn(async () => ({ data: { items: [] } })),
        im: { v1: { messageReaction: {
          create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
          delete: vi.fn(async () => ({})),
        } } },
      },
    };

    const controls = {
      profile: 'test',
      profileConfig: cfg,
      cfg,
      ownerRefreshState: 'unknown' as const,
      async refreshOwner() {},
      async restart() {},
      async exit() {},
      configPath: join(tmp.profile, 'config.json'),
      processId: 'test',
    };
    const bridge = await startChannel({
      cfg,
      agent,
      sessions,
      workspaces,
      appPaths: {
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.json'),
        keystoreSaltFile: join(tmp.profile, 'keystore-salt'),
      },
      controls,
    });
    cleanups.push(async () => {
      firstTurnGate.resolve();
      await bridge.disconnect();
      await Promise.all([sessions.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const deliver = (messageId: string, content: string) =>
      handlers.message?.({
        messageId,
        content,
        resources: [],
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: 'text',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);

    await deliver('om_1', '第一轮');
    await vi.waitFor(() => expect(startedRuns).toHaveLength(1));

    // Arrives under queue mode → enters pending queue.
    await deliver('om_2', '先排队的消息');
    expect(steer).not.toHaveBeenCalled();

    // Hot-switch to steer mid-turn and send om_3 → must NOT jump ahead of om_2.
    controls.cfg.preferences.busyMessageMode = 'steer';
    await deliver('om_3', '切换后的消息');
    expect(steer).not.toHaveBeenCalled();

    firstTurnGate.resolve();
    await vi.waitFor(() => expect(startedRuns).toHaveLength(2));
    const idx2 = startedRuns[1]!.prompt.indexOf('先排队的消息');
    const idx3 = startedRuns[1]!.prompt.indexOf('切换后的消息');
    expect(idx2).toBeGreaterThanOrEqual(0);
    expect(idx3).toBeGreaterThan(idx2);
  });
});
