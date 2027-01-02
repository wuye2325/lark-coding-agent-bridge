import type {
  CardActionEvent,
  CardActionResponse,
  NormalizedMessage,
  SendOptions,
  SendResult,
  StreamInput,
} from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../src/agent/types.js';
import { startChannel, type BridgeChannel } from '../../src/bot/channel.js';
import { CallbackRegistryStore } from '../../src/card/callback-registry.js';
import {
  createDefaultProfileConfig, type AgentKind, type ProfileConfig,
} from '../../src/config/profile-schema.js';
import { SessionCatalog } from '../../src/session/catalog.js';
import { SessionStore } from '../../src/session/store.js';
import { WorkspaceStore } from '../../src/workspace/store.js';
import { createTmpProfile, type TmpProfile } from './tmp-profile.js';

// 面向 startChannel 机器人集成测试的共享通道测试桩与桥接启动工厂。
// 与面向命令测试的 fake-channel.ts 保持隔离，避免改动既有 14 处调用方的类型与行为契约。

export type BotCleanupFn = () => Promise<void>;
export type BotChatMode = 'p2p' | 'group' | 'topic';
export type AgentRunOptions = Parameters<AgentAdapter['run']>[0];
export type AgentRunHandle = ReturnType<AgentAdapter['run']>;

export interface BotReactionRecord { messageId: string; emojiType: string; }
export interface BotRemovedReactionRecord { messageId: string; reactionId: string; }

export interface BotHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
  cardAction?: (evt: CardActionEvent) => Promise<void | CardActionResponse> | void | CardActionResponse;
}

export interface BotFakeSentMessage { messageId: string; chatId: string; content: unknown; options?: SendOptions; }

export interface BotFakeStream {
  messageId: string; chatId: string; input: StreamInput; options?: SendOptions; cardUpdates: object[]; markdownContents: string[];
}

export interface BotFakeRawClient {
  request: ReturnType<typeof vi.fn>;
  application: { v6: { application: { get: ReturnType<typeof vi.fn> } } };
  im: { v1: { message: { get: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> }; messageReaction: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> } } };
}

export interface BotFakeRawClientOverrides {
  request?: ReturnType<typeof vi.fn>;
  application?: { v6?: { application?: { get?: ReturnType<typeof vi.fn> } } };
  im?: { v1?: { message?: { get?: ReturnType<typeof vi.fn>; list?: ReturnType<typeof vi.fn> }; messageReaction?: { create?: ReturnType<typeof vi.fn>; delete?: ReturnType<typeof vi.fn> } } };
}

export interface BotFakeChannelHooks {
  botIdentity?: { openId: string; name: string };
  chatMode?: BotChatMode;
  /** 群根开话题 replyInThread 时，自动为发出的消息与流式卡片分配 thread_id 映射。 */
  assignThreadOnReply?: boolean;
  /** 流式调用模式：默认 capture 触发 producer 并记录更新；noop 模拟空实现以走 send 兜底。 */
  streamMode?: 'capture' | 'noop';
  rawClient?: BotFakeRawClientOverrides;
  getChatMode?: (chatId: string) => Promise<BotChatMode>;
  onFetchRawMessage?: (messageId: string) => Promise<Array<{ message_id?: unknown; thread_id?: unknown }>>;
  onSend?: (chatId: string, content: unknown, options?: SendOptions) => Promise<SendResult>;
  onUpdateCard?: (messageId: string, card: unknown) => Promise<void>;
  onStream?: (chatId: string, input: StreamInput, options: SendOptions | undefined, record: BotFakeStream) => Promise<SendResult>;
  onStreamInitial?: (card: object, messageId: string, options?: SendOptions) => void;
  onStreamUpdate?: (messageId: string, card: unknown, options?: SendOptions) => void;
  onRecallMessage?: (messageId: string) => Promise<void>;
  onAddReaction?: (messageId: string, emojiType: string) => Promise<string>;
  onRemoveReaction?: (messageId: string, reactionId: string) => Promise<void>;
}

export interface BotFakeChannel {
  botIdentity: { openId: string; name: string };
  handlers: BotHandlerMap;
  sent: BotFakeSentMessage[];
  streams: BotFakeStream[];
  readonly streamOpened: number;
  /** 流式卡片 producer 调用 ctrl.update() 产生的所有更新记录（不含 initial）；避免与 fake-channel.ts 直接 updateCard 的 cardUpdates 混淆。 */
  streamCardUpdates: object[];
  /** 直接调用 channel.updateCard() 的更新记录。 */
  directCardUpdates: Array<{ messageId: string; card: unknown }>;
  streamLatestCards: Map<string, unknown>;
  recalled: string[];
  addedReactions: BotReactionRecord[];
  removedReactions: BotRemovedReactionRecord[];
  rawThreadIds: Map<string, string>;
  threadByReplyTo: Map<string, string>;
  rawClient: BotFakeRawClient;
  on(handlers: BotHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<BotChatMode>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  fetchRawMessage(messageId: string): Promise<Array<{ message_id?: unknown; thread_id?: unknown }>>;
  send(chatId: string, content: unknown, options?: SendOptions): Promise<SendResult>;
  updateCard(messageId: string, card: unknown): Promise<void>;
  stream(chatId: string, input: StreamInput, options?: SendOptions): Promise<SendResult | void>;
  recallMessage(messageId: string): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

function createDefaultBotRawClient(overrides?: BotFakeRawClientOverrides): BotFakeRawClient {
  const msg = overrides?.im?.v1?.message;
  const rx = overrides?.im?.v1?.messageReaction;
  return {
    request: overrides?.request ?? vi.fn(async () => ({ data: { items: [] } })),
    application: { v6: { application: { get: overrides?.application?.v6?.application?.get ?? vi.fn(async () => ({ data: { app: { owner: { owner_id: 'ou_owner' } } } })) } } },
    im: {
      v1: {
        message: { get: msg?.get ?? vi.fn(async () => ({ data: { items: [] } })), list: msg?.list ?? vi.fn(async () => ({ data: { items: [] } })) },
        messageReaction: { create: rx?.create ?? vi.fn(async () => ({ data: { reaction_id: 'r1' } })), delete: rx?.delete ?? vi.fn(async () => ({})) },
      },
    },
  };
}

export function createBotFakeChannel(options: BotFakeChannelHooks = {}): BotFakeChannel {
  if (
    options.streamMode === 'noop' &&
    (options.onStream || options.onStreamInitial || options.onStreamUpdate)
  ) {
    throw new Error("streamMode 'noop' cannot be combined with onStream/onStreamInitial/onStreamUpdate");
  }
  const handlers: BotHandlerMap = {};
  const sent: BotFakeSentMessage[] = [];
  const streams: BotFakeStream[] = [];
  const streamCardUpdates: object[] = [];
  const directCardUpdates: Array<{ messageId: string; card: unknown }> = [];
  const streamLatestCards = new Map<string, unknown>();
  const recalled: string[] = [];
  const addedReactions: BotReactionRecord[] = [];
  const removedReactions: BotRemovedReactionRecord[] = [];
  const rawThreadIds = new Map<string, string>();
  const threadByReplyTo = new Map<string, string>();
  const rawClient = createDefaultBotRawClient(options.rawClient);
  const defaultChatMode = options.chatMode ?? 'p2p';

  const assignThreadIfOpening = (messageId: string, sendOptions?: SendOptions): void => {
    if (!messageId || !options.assignThreadOnReply || !sendOptions?.replyInThread || !sendOptions.replyTo) return;
    const threadId = threadByReplyTo.get(sendOptions.replyTo) ?? `omt_${sendOptions.replyTo}`;
    threadByReplyTo.set(sendOptions.replyTo, threadId);
    rawThreadIds.set(messageId, threadId);
  };

  return {
    botIdentity: options.botIdentity ?? { openId: 'ou_bot', name: 'Bridge' },
    handlers,
    sent,
    streams,
    get streamOpened() {
      return streams.length;
    },
    streamCardUpdates,
    directCardUpdates,
    streamLatestCards,
    recalled,
    addedReactions,
    removedReactions,
    rawThreadIds,
    threadByReplyTo,
    rawClient,
    on(next) {
      Object.assign(handlers, next);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode(chatId) {
      return options.getChatMode ? options.getChatMode(chatId) : defaultChatMode;
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async fetchRawMessage(messageId) {
      if (options.onFetchRawMessage) return options.onFetchRawMessage(messageId);
      const threadId = rawThreadIds.get(messageId);
      return [threadId ? { message_id: messageId, thread_id: threadId } : { message_id: messageId }];
    },
    async send(chatId, content, sendOptions) {
      const result = options.onSend
        ? await options.onSend(chatId, content, sendOptions)
        : { messageId: `om_sent_${sent.length + 1}` };
      sent.push({ messageId: result.messageId, chatId, content, options: sendOptions });
      assignThreadIfOpening(result.messageId, sendOptions);
      return result;
    },
    async updateCard(messageId, card) {
      if (options.onUpdateCard) await options.onUpdateCard(messageId, card);
      directCardUpdates.push({ messageId, card });
    },
    async stream(chatId, input, streamOptions) {
      if (options.streamMode === 'noop') return;
      const record: BotFakeStream = {
        messageId: `om_stream_${streams.length + 1}`,
        chatId,
        input,
        options: streamOptions,
        cardUpdates: [],
        markdownContents: [],
      };
      streams.push(record);

      if (options.onStream) {
        const result = await options.onStream(chatId, input, streamOptions, record);
        if (result?.messageId) {
          record.messageId = result.messageId;
          assignThreadIfOpening(result.messageId, streamOptions);
        }
        return result;
      }

      assignThreadIfOpening(record.messageId, streamOptions);
      if ('card' in input) {
        let current = input.card.initial;
        streamLatestCards.set(record.messageId, current);
        options.onStreamInitial?.(current, record.messageId, streamOptions);
        options.onStreamUpdate?.(record.messageId, current, streamOptions);
        await input.card.producer({
          messageId: record.messageId,
          get current() {
            return current;
          },
          async update(next) {
            const resolved =
              typeof next === 'function' ? (next as (prev: object) => object)(current) : next;
            current = resolved;
            record.cardUpdates.push(resolved);
            streamCardUpdates.push(resolved);
            streamLatestCards.set(record.messageId, resolved);
            options.onStreamUpdate?.(record.messageId, resolved, streamOptions);
          },
        });
      } else if ('markdown' in input) {
        await input.markdown({
          messageId: record.messageId,
          async append(chunk) {
            record.markdownContents.push(`${record.markdownContents.at(-1) ?? ''}${chunk}`);
          },
          async setContent(markdown) {
            record.markdownContents.push(markdown);
          },
        });
      }
      return { messageId: record.messageId };
    },
    async recallMessage(messageId) {
      if (options.onRecallMessage) await options.onRecallMessage(messageId);
      recalled.push(messageId);
    },
    async addReaction(messageId, emojiType) {
      const reactionId = options.onAddReaction
        ? await options.onAddReaction(messageId, emojiType)
        : `r_${addedReactions.length + 1}`;
      addedReactions.push({ messageId, emojiType });
      return reactionId;
    },
    async removeReaction(messageId, reactionId) {
      if (options.onRemoveReaction) await options.onRemoveReaction(messageId, reactionId);
      removedReactions.push({ messageId, reactionId });
    },
  };
}

export interface BotBridgeHarnessOptions extends BotFakeChannelHooks {
  tmpPrefix: string;
  agentKind: AgentKind;
  /** 将新建通道注入测试文件顶层 vi.mock('@larksuite/channel') 的槽位。 */
  attachChannel: (channel: BotFakeChannel) => void;
  /** 可选清理栈，传入后会在 afterEach 逆序回收桥接与临时目录。 */
  cleanups?: BotCleanupFn[];
  allowedChats?: string[];
  allowedUsers?: string[];
  preferences?: Partial<ProfileConfig['preferences']>;
  processId?: string;
  debounceMs?: number;
  deferInterruptedRunRecovery?: boolean;
  silentWaitTimings?: { initialMs: number; intervalMs: number };
  workingReactionDeferMs?: number;
  seedLegacySession?: { scopeId: string; sessionId: string; cwd?: string };
  agent?: AgentAdapter;
  hasSession?: AgentAdapter['hasSession'];
  prepareRun?: AgentAdapter['prepareRun'];
  runEvents?: (opts: AgentRunOptions, runIdx: number, registry: CallbackRegistryStore) => AsyncIterable<AgentEvent>;
  customRun?: (opts: AgentRunOptions, runIdx: number, base: AgentRunHandle, registry: CallbackRegistryStore) => AgentRunHandle;
  onCleanup?: () => void | Promise<void>;
}

export interface BotBridgeHarness {
  tmp: TmpProfile; workspace: string; workspaceName: string; profileConfig: ProfileConfig;
  channel: BotFakeChannel; bridge: BridgeChannel;
  sessions: SessionStore; sessionCatalog: SessionCatalog; workspaces: WorkspaceStore; registry: CallbackRegistryStore;
  runOptions: AgentRunOptions[]; sent: BotFakeSentMessage[]; streamCardUpdates: object[]; recalled: string[];
  addedReactions: BotReactionRecord[]; removedReactions: BotRemovedReactionRecord[];
  sendUserMessage(messageId: string, content: string, overrides?: Partial<NormalizedMessage>): Promise<void>;
  cleanup(): Promise<void>;
}

export async function startBotBridgeHarness(
  options: BotBridgeHarnessOptions,
): Promise<BotBridgeHarness> {
  const tmp = await createTmpProfile(options.tmpPrefix);
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: {
      ...(options.allowedChats ? { allowedChats: options.allowedChats } : {}),
      allowedUsers: options.allowedUsers ?? ['ou_user'],
    },
    ...(options.agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    ...(options.agentKind === 'antigravity' ? { antigravity: { binaryPath: '/usr/local/bin/agy' } } : {}),
    preferences: {
      messageReply: 'card',
      showToolCalls: false,
      cotMessages: 'off',
      ...options.preferences,
    },
  });
  const profileConfig: ProfileConfig = {
    ...baseProfileConfig,
    workspaces: { ...baseProfileConfig.workspaces, default: workspace },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'session-catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const registry = new CallbackRegistryStore(join(tmp.profile, 'callback-registry.json'));

  if (options.seedLegacySession) {
    sessions.set(
      options.seedLegacySession.scopeId,
      options.seedLegacySession.sessionId,
      options.seedLegacySession.cwd ?? workspace,
    );
  }

  const channel = createBotFakeChannel(options);
  options.attachChannel(channel);

  const runOptions: AgentRunOptions[] = [];
  const agent: AgentAdapter = options.agent ?? {
    id: options.agentKind,
    displayName: options.agentKind,
    isAvailable: async () => true,
    ...(options.hasSession ? { hasSession: options.hasSession } : {}),
    ...(options.prepareRun ? { prepareRun: options.prepareRun } : {}),
    run(opts) {
      runOptions.push(opts);
      const runIdx = runOptions.length;
      const base: AgentRunHandle = {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: options.runEvents ? options.runEvents(opts, runIdx, registry) : (async function* () {})(),
      };
      return options.customRun ? options.customRun(opts, runIdx, base, registry) : base;
    },
  };

  const flushAll = async (): Promise<void> => {
    await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush(), registry.flush()]);
  };
  const runTeardown = async (bridge?: BridgeChannel): Promise<void> => {
    await runCleanupSteps([
      async () => { await options.onCleanup?.(); },
      ...(bridge ? [() => bridge.disconnect()] : []),
      flushAll,
      () => tmp.cleanup(),
    ]);
  };

  let bridge: BridgeChannel;
  try {
    bridge = await startChannel({
      cfg: profileConfig,
      agent,
      sessions,
      sessionCatalog,
      workspaces,
      controls: {
        profile: options.agentKind,
        profileConfig,
        ownerRefreshState: 'unknown',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.profile, 'config.json'),
        cfg: profileConfig,
        processId: options.processId ?? `proc_${options.agentKind}`,
      },
      ...(options.deferInterruptedRunRecovery !== undefined ? { deferInterruptedRunRecovery: options.deferInterruptedRunRecovery } : {}),
      ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
      ...(options.silentWaitTimings ? { silentWaitTimings: options.silentWaitTimings } : {}),
      ...(options.workingReactionDeferMs !== undefined ? { workingReactionDeferMs: options.workingReactionDeferMs } : {}),
      appPaths: {
        profileDir: tmp.profile,
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, '.keystore.salt'),
      },
    });
  } catch (err) {
    await runTeardown();
    throw err;
  }

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await runTeardown(bridge);
  };
  options.cleanups?.push(cleanup);

  return {
    tmp, workspace, workspaceName: basename(workspace), profileConfig, channel, bridge,
    sessions, sessionCatalog, workspaces, registry, runOptions,
    sent: channel.sent, streamCardUpdates: channel.streamCardUpdates, recalled: channel.recalled,
    addedReactions: channel.addedReactions, removedReactions: channel.removedReactions,
    async sendUserMessage(messageId, content, overrides = {}) {
      await channel.handlers.message?.(buildBotMessage({ messageId, content, ...overrides }));
    },
    cleanup,
  };
}

export function buildBotMessage(
  overrides: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'messageId' | 'content'>,
): NormalizedMessage {
  return {
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: 'ou_user',
    senderName: 'User',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
    ...overrides,
  };
}

export function terminalActionButtonValues(card: unknown): Array<Record<string, unknown>> {
  type Button = { behaviors?: Array<{ value?: Record<string, unknown> }> };
  type Column = { elements?: Button[] };
  type Element = { tag?: string; columns?: Column[] };
  const elements = (card as { body?: { elements?: Element[] } } | undefined)?.body?.elements ?? [];
  return elements.flatMap((element) =>
    element.tag === 'column_set'
      ? (element.columns ?? []).flatMap((column) =>
          (column.elements ?? []).flatMap(
            (button) =>
              button.behaviors?.flatMap((behavior) => (behavior.value ? [behavior.value] : [])) ?? [],
          ),
        )
      : [],
  );
}

export async function runCleanups(cleanups: BotCleanupFn[]): Promise<void> {
  await runCleanupSteps(cleanups.splice(0).reverse());
}

async function runCleanupSteps(steps: BotCleanupFn[]): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      errors.push(err);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'multiple cleanup steps failed');
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
