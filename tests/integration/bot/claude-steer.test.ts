import type { NormalizedMessage } from '@larksuite/channel';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexCapability } from '../../../src/agent/capability.js';
import type {
  AgentAdapter,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
  AgentSteerOptions,
} from '../../../src/agent/types.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { startRunFlow } from '../../../src/bot/run-flow.js';
import { ProcessPool } from '../../../src/bot/process-pool.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { RunExecutor } from '../../../src/runtime/run-executor.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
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

  it('forwards STEER_INSTRUCTION and accepted image paths for Codex steer, with Get reaction and rejection fallback', async () => {
    const firstTurnGate = deferred<void>();
    const steers: Array<{ prompt: string; opts?: AgentSteerOptions }> = [];
    const startedRuns: AgentRunOptions[] = [];
    let allowSteer = true;

    const agent: AgentAdapter = {
      id: 'codex',
      displayName: 'Codex CLI',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        startedRuns.push(opts);
        const turnIndex = startedRuns.length;
        return {
          runId: opts.runId,
          steer(prompt: string, steerOpts?: AgentSteerOptions) {
            if (!allowSteer) return false;
            steers.push({ prompt, opts: steerOpts });
            return true;
          },
          events: (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'system', threadId: `thread-${turnIndex}` };
            if (turnIndex === 1) await firstTurnGate.promise;
            yield { type: 'final_text', content: `codex-done-${turnIndex}` };
            yield { type: 'done', threadId: `thread-${turnIndex}`, terminationReason: 'normal' };
          })(),
          async stop() { firstTurnGate.resolve(); },
          async waitForExit() { return true; },
        };
      },
    };

    const tmp = await createTmpProfile('codex-steer-int-');
    const base = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
      preferences: { busyMessageMode: 'steer' },
      codex: { binaryPath: 'codex' },
    });
    const cfg = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const handlers: { message?: (message: NormalizedMessage) => Promise<void> | void } = {};
    const addReaction = vi.fn(async (_msgId: string, emoji: string) => `r_${emoji}`);
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);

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
      async downloadResourceToFile(_messageId: string, _key: string, _type: string, dest: string) {
        await writeFile(dest, pngBytes);
        return { contentType: 'image/png' };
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
      firstTurnGate.resolve();
      await bridge.disconnect();
      await Promise.all([sessions.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const deliver = (messageId: string, content: string, resources: NormalizedMessage['resources'] = []) =>
      handlers.message?.({
        messageId,
        content,
        resources,
        chatId: 'oc_chat',
        chatType: 'p2p',
        senderId: 'ou_user',
        senderName: 'User',
        rawContentType: resources.length > 0 ? 'image' : 'text',
        mentions: [],
        mentionedBot: false,
        mentionAll: false,
        createTime: Date.now(),
      } as unknown as NormalizedMessage);

    await deliver('om_c1', '开始 Codex 长任务');
    await vi.waitFor(() => expect(startedRuns).toHaveLength(1));

    await deliver('om_c_img', '参考这张图调整', [
      { type: 'image', fileKey: 'img_key_1', mime: 'image/png', name: 'shot.png' },
    ] as unknown as NormalizedMessage['resources']);
    await vi.waitFor(() => expect(steers).toHaveLength(1));
    expect(steers[0]!.prompt).toContain('这是一条在任务执行过程中的实时插话（steer）');
    expect(steers[0]!.prompt).toContain('参考这张图调整');
    expect(steers[0]!.opts?.images).toHaveLength(1);
    expect(steers[0]!.opts?.images?.[0]).toContain(join(tmp.profile, 'media'));
    await vi.waitFor(() => expect(addReaction).toHaveBeenCalledWith('om_c_img', 'Get'));

    allowSteer = false;
    await deliver('om_c_rej', '拒绝后排队');
    expect(steers).toHaveLength(1);
    firstTurnGate.resolve();
    await vi.waitFor(() => expect(startedRuns).toHaveLength(2));
    expect(startedRuns[1]!.prompt).toContain('拒绝后排队');
  });

  it('archives stale Codex thread, notifies the user, and retries with a fresh thread on missingSessionId', async () => {
    const tmp = await createTmpProfile('codex-missing-thread-');
    const base = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_user'], allowedChats: ['oc_chat'] },
      codex: { binaryPath: 'codex' },
    });
    const cfg = { ...base, workspaces: { ...base.workspaces, default: tmp.workspace } };
    const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
    const sessionCatalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
    const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
    const notices: string[] = [];
    const seenThreadIds: Array<string | undefined> = [];
    let attempt = 0;

    const agent: AgentAdapter = {
      id: 'codex',
      displayName: 'Codex CLI',
      async isAvailable() { return true; },
      run(opts: AgentRunOptions): AgentRun {
        seenThreadIds.push(opts.threadId);
        attempt++;
        const current = attempt;
        return {
          runId: opts.runId,
          events: (async function* (): AsyncGenerator<AgentEvent> {
            if (current === 1) {
              yield {
                type: 'error',
                message: 'no rollout found for thread id thread-stale',
                terminationReason: 'failed',
                missingSessionId: 'thread-stale',
              };
              return;
            }
            yield { type: 'system', threadId: 'thread-new' };
            yield { type: 'final_text', content: 'recovered' };
            yield { type: 'done', threadId: 'thread-new', terminationReason: 'normal' };
          })(),
          async stop() {},
          async waitForExit() { return true; },
        };
      },
    };
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
    });
    cleanups.push(async () => {
      await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush()]);
      await tmp.cleanup();
    });

    const firstFlow = await startRunFlow({
      scopeId: 'oc_chat',
      scope: { source: 'im', chatId: 'oc_chat', actorId: 'ou_user' },
      prompt: 'seed',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: codexCapability(cfg),
      profileConfig: cfg,
      profileDir: tmp.profile,
      sessions,
      sessionCatalog,
      workspaces,
      executor,
      now: Date.now(),
      onSessionReset: async (msg) => { notices.push(msg); },
    });
    expect(firstFlow.ok).toBe(true);
    if (!firstFlow.ok) return;
    // Consume seeded run (which hits missingSessionId when we pre-seed catalog below).
    for await (const _e of firstFlow.execution.subscribe()) { /* drain */ }

    attempt = 0;
    seenThreadIds.length = 0;
    notices.length = 0;
    sessionCatalog.upsertActive({
      scopeId: 'oc_chat',
      agentId: 'codex',
      cwdRealpath: firstFlow.cwdRealpath,
      policyFingerprint: firstFlow.policy.policyFingerprint,
      threadId: 'thread-stale',
    });

    const flow = await startRunFlow({
      scopeId: 'oc_chat',
      scope: { source: 'im', chatId: 'oc_chat', actorId: 'ou_user' },
      prompt: 'continue',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: codexCapability(cfg),
      profileConfig: cfg,
      profileDir: tmp.profile,
      sessions,
      sessionCatalog,
      workspaces,
      executor,
      now: Date.now(),
      onSessionReset: async (msg) => { notices.push(msg); },
    });
    expect(flow.ok).toBe(true);
    if (!flow.ok) return;
    const events: AgentEvent[] = [];
    for await (const evt of flow.execution.subscribe()) events.push(evt);

    expect(seenThreadIds).toEqual(['thread-stale', undefined]);
    expect(notices).toEqual(['旧会话已失效，已开启新会话；关键背景可能需要补充。']);
    expect(sessionCatalog.activeFor({
      scopeId: 'oc_chat',
      agentId: 'codex',
      cwdRealpath: flow.cwdRealpath,
      policyFingerprint: flow.policy.policyFingerprint,
    })).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: 'done', threadId: 'thread-new', terminationReason: 'normal' });
  });
});
