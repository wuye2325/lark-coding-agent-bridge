import type { CardActionEvent, CardActionResponse, NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import { CallbackRegistryStore } from '../../../src/card/callback-registry.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeP2pChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
  cardAction?: (evt: CardActionEvent) => Promise<void | CardActionResponse> | void | CardActionResponse;
}

interface FakeP2pChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ messageId: string; chatId: string; content: unknown; options?: unknown }>;
  rawThreadIds: Map<string, string>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: { v6: { application: { get: ReturnType<typeof vi.fn> } } };
    im: {
      v1: {
        message: { get: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };
        messageReaction: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'p2p' | 'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  fetchRawMessage(messageId: string): Promise<Array<{ message_id?: unknown; thread_id?: unknown }>>;
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  recallMessage(messageId: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('p2p 话题内卡片回调端到端续接', () => {
  it('p2p 话题内点击结果卡片后续动作按钮可验签入队并续接原会话', async () => {
    const { channel, runOptions } = await setupBridge('claude', async (opts, runIdx, registry) => {
      if (runIdx === 1 && opts.callbackToken) {
        await registry.addTerminalAction(opts.callbackToken, {
          label: '继续核查',
          prompt: '请输出差异清单',
        });
      }
      return [
        { type: 'system', sessionId: 'sess-p2p-thread' },
        { type: 'final_text', content: `回复 ${runIdx}` },
        { type: 'done', terminationReason: 'normal' },
      ];
    });

    await channel.handlers.message?.(p2pThreadMessage('om_user_1', '开始分析', 'omt_p2p_1'));
    await waitFor(() => channel.sent.length >= 1);

    const cardMsg = channel.sent[0]!;
    channel.rawThreadIds.set(cardMsg.messageId, 'omt_p2p_1');
    const values = terminalActionButtonValues((cardMsg.content as { card?: unknown })?.card);
    const customAction = values.find((v) => v.cmd === 'prompt.custom');
    expect(customAction?.terminal_action_token).toBeTruthy();

    const response = await channel.handlers.cardAction?.({
      messageId: cardMsg.messageId,
      chatId: 'oc_dm',
      operator: { openId: 'ou_user', name: 'User' },
      action: { tag: 'button', value: customAction! },
    } as CardActionEvent);

    expect(response).toEqual({ toast: { type: 'info', content: '已发起，准备处理' } });
    await waitFor(() => channel.sent.length >= 2);
    expect(runOptions).toHaveLength(2);
    expect(runOptions[1]?.sessionId).toBe('sess-p2p-thread');
    expect(runOptions[1]?.prompt).toContain('请输出差异清单');
  });

  it.each(['claude', 'codex', 'antigravity'] as const)(
    'p2p 话题内 %s 的 __bridge_cb 交互卡片按钮按一致 policyFingerprint 回调并续接原会话',
    async (agentKind) => {
      let registrationId = '';
      const { channel, runOptions } = await setupBridge(agentKind, async (opts, runIdx, registry) => {
        if (runIdx === 1 && opts.callbackToken) {
          const reg = await registry.register(opts.callbackToken, {
            schema: {
              type: 'object',
              properties: { choice: { type: 'string', enum: ['a', 'b'] } },
              required: ['choice'],
            },
          });
          registrationId = reg.id;
          await registry.bind(opts.callbackToken, reg.id, 'om_interactive_card');
        }
        return [
          agentKind === 'codex'
            ? { type: 'system', threadId: 'thread-p2p-cb' }
            : { type: 'system', sessionId: 'sess-p2p-cb' },
          { type: 'final_text', content: `回复 ${runIdx}` },
          { type: 'done', terminationReason: 'normal' },
        ];
      });

      await channel.handlers.message?.(p2pThreadMessage('om_user_1', '给我选择卡', 'omt_p2p_2'));
      await waitFor(() => channel.sent.length >= 1);
      channel.rawThreadIds.set('om_interactive_card', 'omt_p2p_2');

      const response = await channel.handlers.cardAction?.({
        messageId: 'om_interactive_card',
        chatId: 'oc_dm',
        operator: { openId: 'ou_user', name: 'User' },
        action: { tag: 'button', value: { __bridge_cb: true, callback_id: registrationId, choice: 'a' } },
        raw: { header: { event_id: `evt_p2p_cb_${agentKind}` } },
      } as unknown as CardActionEvent);

      expect(response).toEqual({ toast: { type: 'success', content: '已提交，正在处理' } });
      await waitFor(() => channel.sent.length >= 2);
      expect(runOptions).toHaveLength(2);
      expect(runOptions[1]).toMatchObject(
        agentKind === 'codex' ? { threadId: 'thread-p2p-cb' } : { sessionId: 'sess-p2p-cb' },
      );
      const userInput = runOptions[1]!.prompt.match(/<user_input>\s*([\s\S]*?)\s*<\/user_input>/)![1]!;
      expect(JSON.parse(userInput).text).toBe('[card-click] {"choice":"a"}');
    },
  );

  it.each(['claude', 'codex', 'antigravity'] as const)(
    'p2p 主会话发起但卡片落入话题时，%s 交互卡回调与结果卡后续动作均回退并续接原 chatId 会话',
    async (agentKind) => {
      let registrationId = '';
      const { channel, runOptions } = await setupBridge(agentKind, async (opts, runIdx, registry) => {
        if (runIdx === 1 && opts.callbackToken) {
          await registry.addTerminalAction(opts.callbackToken, {
            label: '验证后续动作',
            prompt: '请回复你记得的本轮暗号',
          });
          const reg = await registry.register(opts.callbackToken, {
            schema: {
              type: 'object',
              properties: { choice: { type: 'string', enum: ['a', 'b'] } },
              required: ['choice'],
            },
          });
          registrationId = reg.id;
          await registry.bind(opts.callbackToken, reg.id, 'om_root_interactive_card');
        }
        return [
          agentKind === 'codex'
            ? { type: 'system', threadId: 'thread-p2p-root' }
            : { type: 'system', sessionId: 'sess-p2p-root' },
          { type: 'final_text', content: `主会话回复 ${runIdx}` },
          { type: 'done', terminationReason: 'normal' },
        ];
      });

      // 入站是私聊主会话平铺消息（无 threadId），scope = oc_dm。
      await channel.handlers.message?.(p2pRootMessage('om_root_1', '记住暗号 P2P-ROOT-22'));
      await waitFor(() => channel.sent.length >= 1);

      const resultCardMsg = channel.sent[0]!;
      // 模拟 run 期间交互卡 reply-in-thread 后，飞书给根消息、交互卡和结果卡统一回填 thread_id。
      channel.rawThreadIds.set('om_root_interactive_card', 'omt_retro_1');
      channel.rawThreadIds.set(resultCardMsg.messageId, 'omt_retro_1');

      // 1. 点击交互卡应回退匹配 oc_dm 并续接原主会话。
      const cbResp = await channel.handlers.cardAction?.({
        messageId: 'om_root_interactive_card',
        chatId: 'oc_dm',
        operator: { openId: 'ou_user', name: 'User' },
        action: { tag: 'button', value: { __bridge_cb: true, callback_id: registrationId, choice: 'a' } },
        raw: { header: { event_id: `evt_retro_cb_${agentKind}` } },
      } as unknown as CardActionEvent);
      expect(cbResp).toEqual({ toast: { type: 'success', content: '已提交，正在处理' } });
      await waitFor(() => channel.sent.length >= 2);
      expect(runOptions).toHaveLength(2);
      expect(runOptions[1]).toMatchObject(
        agentKind === 'codex' ? { threadId: 'thread-p2p-root' } : { sessionId: 'sess-p2p-root' },
      );
      const userInput = runOptions[1]!.prompt.match(/<user_input>\s*([\s\S]*?)\s*<\/user_input>/)![1]!;
      expect(JSON.parse(userInput).text).toBe('[card-click] {"choice":"a"}');

      // 2. 点击结果卡后续动作应回退匹配 oc_dm 并继续续接原主会话。
      const values = terminalActionButtonValues((resultCardMsg.content as { card?: unknown })?.card);
      const customAction = values.find((v) => v.cmd === 'prompt.custom');
      expect(customAction?.terminal_action_token).toBeTruthy();

      const actionResp = await channel.handlers.cardAction?.({
        messageId: resultCardMsg.messageId,
        chatId: 'oc_dm',
        operator: { openId: 'ou_user', name: 'User' },
        action: { tag: 'button', value: customAction! },
      } as CardActionEvent);
      expect(actionResp).toEqual({ toast: { type: 'info', content: '已发起，准备处理' } });
      await waitFor(() => channel.sent.length >= 3);
      expect(runOptions).toHaveLength(3);
      expect(runOptions[2]).toMatchObject(
        agentKind === 'codex' ? { threadId: 'thread-p2p-root' } : { sessionId: 'sess-p2p-root' },
      );
      expect(runOptions[2]?.prompt).toContain('请回复你记得的本轮暗号');
    },
  );
});

async function setupBridge(
  agentKind: 'claude' | 'codex' | 'antigravity',
  onRun: (
    opts: Parameters<AgentAdapter['run']>[0],
    runIdx: number,
    registry: CallbackRegistryStore,
  ) => Promise<AgentEvent[]>,
) {
  const tmp = await createTmpProfile('p2p-thread-card-callback-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_user'] },
    ...(agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    ...(agentKind === 'antigravity' ? { antigravity: { binaryPath: '/usr/local/bin/agy' } } : {}),
    preferences: { messageReply: 'card', showToolCalls: false, cotMessages: 'off' },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: { ...baseProfileConfig.workspaces, default: workspace },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const registry = new CallbackRegistryStore(join(tmp.profile, 'callback-registry.json'));

  const handlers: MessageHandlerMap = {};
  const sent: FakeP2pChannel['sent'] = [];
  const rawThreadIds = new Map<string, string>();
  const channel: FakeP2pChannel = {
    handlers,
    sent,
    rawThreadIds,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: { application: { get: vi.fn(async () => ({ data: { app: { owner: { owner_id: 'ou_owner' } } } })) } },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
            list: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'r1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(next) { Object.assign(handlers, next); },
    async connect() {},
    async disconnect() {},
    async getChatMode() { return 'p2p'; },
    getConnectionStatus() { return { state: 'connected', reconnectAttempts: 0 }; },
    async fetchRawMessage(messageId) {
      const threadId = rawThreadIds.get(messageId);
      return [threadId ? { message_id: messageId, thread_id: threadId } : { message_id: messageId }];
    },
    async send(chatId, content, options) {
      const messageId = `om_sent_${sent.length + 1}`;
      sent.push({ messageId, chatId, content, options });
      return { messageId };
    },
    async stream() {},
    async recallMessage() {},
    async addReaction() { return 'r1'; },
    async removeReaction() {},
  };
  sdkMock.channel = channel;

  const runOptions: Parameters<AgentAdapter['run']>[0][] = [];
  const agent: AgentAdapter = {
    id: agentKind,
    displayName: agentKind,
    isAvailable: async () => true,
    run(opts) {
      runOptions.push(opts);
      const runIdx = runOptions.length;
      return {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: (async function* (): AsyncIterable<AgentEvent> {
          const evts = await onRun(opts, runIdx, registry);
          for (const e of evts) yield e;
        })(),
      };
    },
  };

  const controls = {
    profile: agentKind,
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(tmp.profile, 'config.json'),
    cfg: profileConfig,
    processId: 'proc_p2p_cb',
  };

  const bridge = await startChannel({
    cfg: profileConfig,
    agent,
    sessions,
    sessionCatalog,
    workspaces,
    controls,
    debounceMs: 20,
    appPaths: {
      mediaDir: join(tmp.profile, 'media'),
      secretsFile: join(tmp.profile, 'secrets.enc'),
      keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
    },
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush(), registry.flush()]);
    await tmp.cleanup();
  });
  return { channel, runOptions };
}

function p2pRootMessage(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1760000001000,
  };
}

function p2pThreadMessage(messageId: string, content: string, threadId: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType: 'p2p',
    threadId,
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1760000001000,
  };
}

function terminalActionButtonValues(card: unknown): Array<Record<string, unknown>> {
  type Button = { behaviors?: Array<{ value?: Record<string, unknown> }> };
  type Column = { elements?: Button[] };
  type Element = { tag?: string; columns?: Column[] };
  const elements = (card as { body?: { elements?: Element[] } } | undefined)?.body?.elements ?? [];
  return elements.flatMap((element) =>
    element.tag === 'column_set'
      ? (element.columns ?? []).flatMap((column) =>
          (column.elements ?? []).flatMap((button) =>
            button.behaviors?.flatMap((behavior) => (behavior.value ? [behavior.value] : [])) ?? [],
          ),
        )
      : [],
  );
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
