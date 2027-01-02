import type { CardActionEvent, CardActionResponse, NormalizedMessage } from '@larksuite/channel';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import { CallbackRegistryStore } from '../../../src/card/callback-registry.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { log } from '../../../src/core/logger.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeGroupChannel | undefined,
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

interface FakeGroupChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ messageId: string; chatId: string; content: unknown; options?: { replyTo?: string; replyInThread?: boolean } }>;
  streams: Array<{ messageId: string; chatId: string; content: unknown; options?: { replyTo?: string; replyInThread?: boolean } }>;
  streamLatestCards: Map<string, unknown>;
  rawThreadIds: Map<string, string>;
  threadByReplyTo: Map<string, string>;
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
  send(chatId: string, content: unknown, options?: { replyTo?: string; replyInThread?: boolean }): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: { replyTo?: string; replyInThread?: boolean }): Promise<{ messageId: string }>;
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

describe('普通群开话题回复 session 交接与隔离 (#25)', () => {
  it.each(['claude', 'codex'] as const)(
    '%s 普通群群根开话题首轮 fresh、不覆盖群级 session，话题内追问 resume 首轮 session 并保留群自定义 cwd',
    async (agentKind) => {
      const infoSpy = vi.spyOn(log, 'info');
      const h = await setupBridge({
        agentKind,
        chatMode: 'group',
        messageReply: 'card',
        onRun: async (_opts, runIdx) => [
          {
            type: 'system',
            ...(agentKind === 'claude'
              ? { sessionId: `sess-opened-${runIdx}` }
              : { threadId: `thread-opened-${runIdx}` }),
          },
          { type: 'final_text', content: `回复 ${runIdx}` },
          { type: 'done', terminationReason: 'normal' },
        ],
      });

      const customDir = join(h.tmp.root, 'custom-group-ws');
      await mkdir(customDir, { recursive: true });
      const customCwd = await realpath(customDir);
      h.workspaces.setCwd('oc_group', customCwd);
      h.sessions.setIdleTimeoutMinutes('oc_group', 17);

      // 预置群级历史 session（Claude 用 SessionStore，Codex 用 SessionCatalog）。
      h.sessions.set('oc_group', 'sess-legacy-group', customCwd);
      h.sessionCatalog.upsertActive({
        scopeId: 'oc_group',
        agentId: agentKind,
        cwdRealpath: customCwd,
        policyFingerprint: 'fp-legacy',
        ...(agentKind === 'claude'
          ? { sessionId: 'sess-legacy-group' }
          : { threadId: 'thread-legacy-group' }),
      });

      await h.channel.handlers.message?.(groupRootMessage('om_root_1', '@Bridge /grill-me 需求'));
      await waitFor(() =>
        agentKind === 'claude'
          ? completedStreamCardCount(h.channel) === 1
          : h.channel.sent.length === 1,
      );

      expect(h.runOptions).toHaveLength(1);
      if (agentKind === 'claude') {
        expect(h.runOptions[0]?.sessionId).toBeUndefined();
      } else {
        expect(h.runOptions[0]?.threadId).toBeUndefined();
      }
      expect(h.runOptions[0]?.cwd).toBe(customCwd);

      // 群级历史 session 必须未被覆盖。
      expect(h.sessions.getRaw('oc_group')?.sessionId).toBe('sess-legacy-group');
      expect(infoSpy.mock.calls.some(([phase, event]) => phase === 'session' && event === 'fresh')).toBe(true);

      const firstMsgId = agentKind === 'claude'
        ? h.channel.streams[0]!.messageId
        : h.channel.sent[0]!.messageId;
      const openedThreadId = h.channel.rawThreadIds.get(firstMsgId)!;
      expect(openedThreadId).toBe('omt_om_root_1');
      expect(h.workspaces.cwdFor(`oc_group:${openedThreadId}`)).toBe(customCwd);
      expect(h.sessions.getIdleTimeoutMinutes(`oc_group:${openedThreadId}`)).toBe(17);

      infoSpy.mockClear();
      await h.channel.handlers.message?.(
        groupThreadMessage('om_followup_1', 'om_root_1', openedThreadId, '@Bridge 回答问卷'),
      );
      await waitFor(() =>
        agentKind === 'claude'
          ? completedStreamCardCount(h.channel) === 2
          : h.channel.sent.length === 2,
      );

      expect(h.runOptions).toHaveLength(2);
      expect(h.runOptions[1]?.cwd).toBe(customCwd);
      if (agentKind === 'claude') {
        expect(h.runOptions[1]?.sessionId).toBe('sess-opened-1');
      } else {
        expect(h.runOptions[1]?.threadId).toBe('thread-opened-1');
      }
      expect(
        infoSpy.mock.calls.some(
          ([phase, event, fields]) =>
            phase === 'session' &&
            event === 'resume' &&
            (fields as Record<string, unknown> | undefined)?.sessionId ===
              (agentKind === 'claude' ? 'sess-opened-1' : 'thread-opened-1'),
        ),
      ).toBe(true);
    },
  );

  it('普通群并行开两个话题时各自并发启动、拥有独立 session 且互不串上下文', async () => {
    const releaseA = deferred();
    const releaseB = deferred();
    const startedByPrompt = new Map<string, number>();
    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'group',
      busyMessageMode: 'steer',
      onRun: async (opts, runIdx) => {
        if (opts.prompt.includes('TOPIC-A')) {
          startedByPrompt.set('A', runIdx);
          await releaseA.promise;
          return [
            { type: 'system', sessionId: 'sess-topic-A' },
            { type: 'final_text', content: 'A首轮' },
            { type: 'done', terminationReason: 'normal' },
          ];
        }
        if (opts.prompt.includes('TOPIC-B')) {
          startedByPrompt.set('B', runIdx);
          await releaseB.promise;
          return [
            { type: 'system', sessionId: 'sess-topic-B' },
            { type: 'final_text', content: 'B首轮' },
            { type: 'done', terminationReason: 'normal' },
          ];
        }
        return [
          { type: 'final_text', content: `追问-${runIdx}` },
          { type: 'done', terminationReason: 'normal' },
        ];
      },
      customRun: (opts, runIdx, base) => {
        const events = (async function* (): AsyncIterable<AgentEvent> {
          if (opts.prompt.includes('TOPIC-A')) {
            startedByPrompt.set('A', runIdx);
            yield { type: 'system', sessionId: 'sess-topic-A' };
            await releaseA.promise;
            yield { type: 'final_text', content: 'A首轮' };
            yield { type: 'done', terminationReason: 'normal' };
            return;
          }
          if (opts.prompt.includes('TOPIC-B')) {
            startedByPrompt.set('B', runIdx);
            yield { type: 'system', sessionId: 'sess-topic-B' };
            await releaseB.promise;
            yield { type: 'final_text', content: 'B首轮' };
            yield { type: 'done', terminationReason: 'normal' };
            return;
          }
          yield { type: 'final_text', content: `追问-${runIdx}` };
          yield { type: 'done', terminationReason: 'normal' };
        })();
        return { ...base, events };
      },
    });

    await h.channel.handlers.message?.(groupRootMessage('om_root_A', '@Bridge TOPIC-A'));
    await waitFor(() => startedByPrompt.has('A'));

    await h.channel.handlers.message?.(groupRootMessage('om_root_B', '@Bridge TOPIC-B'));
    await waitFor(() => startedByPrompt.has('B'), 2000);
    expect(h.runOptions).toHaveLength(2);
    expect(h.runOptions[0]?.sessionId).toBeUndefined();
    expect(h.runOptions[1]?.sessionId).toBeUndefined();

    releaseA.resolve();
    releaseB.resolve();
    await waitFor(() => completedStreamCardCount(h.channel) === 2);

    await h.channel.handlers.message?.(
      groupThreadMessage('om_fu_A', 'om_root_A', 'omt_om_root_A', '@Bridge FOLLOWUP-A'),
    );
    await h.channel.handlers.message?.(
      groupThreadMessage('om_fu_B', 'om_root_B', 'omt_om_root_B', '@Bridge FOLLOWUP-B'),
    );
    await waitFor(() => completedStreamCardCount(h.channel) === 4);
    expect(h.channel.sent).toHaveLength(0);

    const fuA = h.runOptions.find((o) => o.prompt.includes('FOLLOWUP-A'));
    const fuB = h.runOptions.find((o) => o.prompt.includes('FOLLOWUP-B'));
    expect(fuA?.sessionId).toBe('sess-topic-A');
    expect(fuB?.sessionId).toBe('sess-topic-B');
  });

  it('首轮仍在运行时话题内有新消息进来：排队等首轮结束后 resume 同一个 session，不新开', async () => {
    const finishFirst = deferred();
    let firstStarted = false;
    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'group',
      customRun: (opts, runIdx, base) => ({
        ...base,
        events: (async function* (): AsyncIterable<AgentEvent> {
          if (runIdx === 1) {
            firstStarted = true;
            yield { type: 'system', sessionId: 'sess-serial-1' };
            await finishFirst.promise;
            yield { type: 'final_text', content: '首轮完成' };
            yield { type: 'done', terminationReason: 'normal' };
            return;
          }
          yield { type: 'final_text', content: `追问-${opts.sessionId ?? 'fresh'}` };
          yield { type: 'done', terminationReason: 'normal' };
        })(),
      }),
    });

    await h.channel.handlers.message?.(groupRootMessage('om_root_s', '@Bridge 第一轮'));
    await waitFor(() => firstStarted);

    await h.channel.handlers.message?.(
      groupThreadMessage('om_fu_s', 'om_root_s', 'omt_om_root_s', '@Bridge 追问'),
    );
    await new Promise((r) => setTimeout(r, 750));
    expect(h.runOptions).toHaveLength(1);

    finishFirst.resolve();
    await waitFor(() => completedStreamCardCount(h.channel) === 2, 2500);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.runOptions).toHaveLength(2);
    expect(h.runOptions[1]?.sessionId).toBe('sess-serial-1');
  });

  it('话题群既有按话题隔离 session 行为保持不变', async () => {
    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'topic',
      onRun: async (opts, runIdx) => [
        { type: 'system', sessionId: `sess-tg-${opts.prompt.includes('T1') ? '1' : '2'}-${runIdx}` },
        { type: 'final_text', content: `ok-${runIdx}` },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    const cwd = await realpath(h.tmp.workspace);
    h.sessions.set('oc_group:omt_t1', 'sess-tg-existing-1', cwd);

    await h.channel.handlers.message?.(
      groupThreadMessage('om_t1', 'om_t1_root', 'omt_t1', '@Bridge T1'),
    );
    await h.channel.handlers.message?.(
      groupThreadMessage('om_t2', 'om_t2_root', 'omt_t2', '@Bridge T2'),
    );
    await waitFor(() => completedStreamCardCount(h.channel) === 2);
    expect(h.channel.sent).toHaveLength(0);

    const r1 = h.runOptions.find((o) => o.prompt.includes('T1'));
    const r2 = h.runOptions.find((o) => o.prompt.includes('T2'));
    expect(r1?.sessionId).toBe('sess-tg-existing-1');
    expect(r2?.sessionId).toBeUndefined();
  });

  it.each(['claude', 'codex'] as const)(
    '%s 普通群开话题后，结果卡终态动作（直接开话题与流先开话题）及 __bridge_cb 交互卡回调均落在 chatId:threadId 并 resume 首轮 session',
    async (agentKind) => {
      let registrationId = '';
      const h = await setupBridge({
        agentKind,
        chatMode: 'group',
        messageReply: 'card',
        onRun: async (opts, runIdx, registry) => {
          if (runIdx === 1 && opts.callbackToken) {
            await registry.addTerminalAction(opts.callbackToken, {
              label: '继续验证',
              prompt: '验证暗号是否还在',
            });
            const reg = await registry.register(opts.callbackToken, {
              schema: {
                type: 'object',
                properties: { choice: { type: 'string', enum: ['yes', 'no'] } },
                required: ['choice'],
              },
            });
            registrationId = reg.id;
            await registry.bind(opts.callbackToken, reg.id, 'om_open_interactive');
          }
          return [
            {
              type: 'system',
              ...(agentKind === 'claude'
                ? { sessionId: 'sess-card-open' }
                : { threadId: 'thread-card-open' }),
            },
            { type: 'final_text', content: `答复-${runIdx}` },
            { type: 'done', terminationReason: 'normal' },
          ];
        },
      });

      await h.channel.handlers.message?.(groupRootMessage('om_card_root', '@Bridge 生成卡片'));
      await waitFor(() =>
        agentKind === 'claude'
          ? completedStreamCardCount(h.channel) === 1
          : h.channel.sent.length === 1,
      );

      const cardMessageId = agentKind === 'claude'
        ? h.channel.streams[0]!.messageId
        : h.channel.sent[0]!.messageId;
      const cardPayload = agentKind === 'claude'
        ? h.channel.streamLatestCards.get(cardMessageId)
        : (h.channel.sent[0]!.content as { card?: unknown })?.card;
      const openedThreadId = h.channel.rawThreadIds.get(cardMessageId)!;
      expect(openedThreadId).toBe('omt_om_card_root');
      h.channel.rawThreadIds.set('om_open_interactive', openedThreadId);

      // 1. __bridge_cb 交互卡回调：须匹配 oc_group:omt_om_card_root 的 policyFingerprint 并 resume。
      const cbResp = await h.channel.handlers.cardAction?.({
        messageId: 'om_open_interactive',
        chatId: 'oc_group',
        operator: { openId: 'ou_user', name: 'User' },
        action: { tag: 'button', value: { __bridge_cb: true, callback_id: registrationId, choice: 'yes' } },
        raw: { header: { event_id: `evt_open_cb_${agentKind}` } },
      } as unknown as CardActionEvent);
      expect(cbResp).toEqual({ toast: { type: 'success', content: '已提交，正在处理' } });
      await waitFor(() =>
        agentKind === 'claude'
          ? completedStreamCardCount(h.channel) === 2
          : h.channel.sent.length === 2,
      );
      expect(h.runOptions[1]).toMatchObject(
        agentKind === 'claude' ? { sessionId: 'sess-card-open' } : { threadId: 'thread-card-open' },
      );

      // 2. 结果卡终态快捷动作按钮：须落到 oc_group:omt_om_card_root 并 resume。
      const values = terminalActionButtonValues(cardPayload);
      const customAction = values.find((v) => v.cmd === 'prompt.custom');
      expect(customAction?.terminal_action_token).toBeTruthy();
      const actionResp = await h.channel.handlers.cardAction?.({
        messageId: cardMessageId,
        chatId: 'oc_group',
        operator: { openId: 'ou_user', name: 'User' },
        action: { tag: 'button', value: customAction! },
      } as CardActionEvent);
      expect(actionResp).toEqual({ toast: { type: 'info', content: '已发起，准备处理' } });
      await waitFor(() =>
        agentKind === 'claude'
          ? completedStreamCardCount(h.channel) === 3
          : h.channel.sent.length === 3,
      );
      expect(h.runOptions[2]).toMatchObject(
        agentKind === 'claude' ? { sessionId: 'sess-card-open' } : { threadId: 'thread-card-open' },
      );
      expect(h.runOptions[2]?.prompt).toContain('验证暗号是否还在');
    },
  );

  it('普通群 markdown 流先开话题时，流式卡原地留存（不另发卡不撤回），绑定话题 scope 并 resume 首轮 session', async () => {
    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'group',
      messageReply: 'markdown',
      onRun: async () => [
        { type: 'system', sessionId: 'sess-md-open' },
        { type: 'text', delta: '流式进展' },
        { type: 'final_text', content: 'MD答复' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    const recallSpy = vi.spyOn(h.channel, 'recallMessage');
    await h.channel.handlers.message?.(groupRootMessage('om_md_root', '@Bridge 流式开话题'));
    await waitFor(() => h.channel.streams.length === 1);
    await waitFor(() => h.runOptions.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
    expect(recallSpy).not.toHaveBeenCalled();
    const openedThreadId = h.channel.rawThreadIds.get(h.channel.streams[0]!.messageId)!;
    expect(openedThreadId).toBe('omt_om_md_root');

    await h.channel.handlers.message?.(
      groupThreadMessage('om_md_followup', 'om_md_root', openedThreadId, '@Bridge 继续聊'),
    );
    await waitFor(() => h.runOptions.length === 2);
    expect(h.runOptions[1]?.sessionId).toBe('sess-md-open');
  });

  it('并行开两个话题时，进度卡终止按钮只中断对应话题的运行，不影响另一个话题', async () => {
    const stopA = deferred();
    const stopB = deferred();
    let stoppedA = false;
    let stoppedB = false;
    let streamCardA: unknown;
    let streamCardB: unknown;
    let streamMsgIdA = '';
    let streamMsgIdB = '';

    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'group',
      messageReply: 'card',
      onStreamUpdate: (msgId, card, opts) => {
        if (opts?.replyTo === 'om_stop_A') {
          streamMsgIdA = msgId;
          streamCardA = card;
        } else if (opts?.replyTo === 'om_stop_B') {
          streamMsgIdB = msgId;
          streamCardB = card;
        }
      },
      customRun: (opts, _runIdx, base) => {
        const isA = opts.prompt.includes('RUN-A');
        return {
          ...base,
          stop: async () => {
            if (isA) {
              stoppedA = true;
              stopA.resolve();
            } else {
              stoppedB = true;
              stopB.resolve();
            }
          },
          events: (async function* (): AsyncIterable<AgentEvent> {
            yield { type: 'system', sessionId: isA ? 'sess-stop-A' : 'sess-stop-B' };
            yield { type: 'text', delta: isA ? 'A运行中' : 'B运行中' };
            await (isA ? stopA.promise : stopB.promise);
            yield { type: 'error', message: 'interrupted', terminationReason: 'interrupted' };
          })(),
        };
      },
    });

    await h.channel.handlers.message?.(groupRootMessage('om_stop_A', '@Bridge RUN-A'));
    await waitFor(() => Boolean(stopButtonValue(streamCardA)?.bridge_token));
    await h.channel.handlers.message?.(groupRootMessage('om_stop_B', '@Bridge RUN-B'));
    await waitFor(() => Boolean(stopButtonValue(streamCardB)?.bridge_token));

    const stopValA = stopButtonValue(streamCardA)!;
    await h.channel.handlers.cardAction?.({
      messageId: streamMsgIdA,
      chatId: 'oc_group',
      operator: { openId: 'ou_user', name: 'User' },
      action: { tag: 'button', value: stopValA },
    } as CardActionEvent);

    await waitFor(() => stoppedA);
    expect(stoppedB).toBe(false);
    expect(streamMsgIdB).toBeTruthy();

    stopB.resolve();
    await waitFor(() => h.channel.streams.length === 2);
  });

  it('首轮运行中在话题内发 /new 会中断首轮，且首轮结束不会把旧 session 回写到话题 scope', async () => {
    const stopFirst = deferred();
    let stoppedFirst = false;
    const h = await setupBridge({
      agentKind: 'claude',
      chatMode: 'group',
      customRun: (_opts, runIdx, base) => ({
        ...base,
        stop: async () => {
          if (runIdx === 1) {
            stoppedFirst = true;
            stopFirst.resolve();
          }
        },
        events: (async function* (): AsyncIterable<AgentEvent> {
          if (runIdx === 1) {
            yield { type: 'system', sessionId: 'sess-aborted-by-new' };
            await stopFirst.promise;
            yield { type: 'error', message: 'interrupted', terminationReason: 'interrupted' };
            return;
          }
          yield { type: 'system', sessionId: 'sess-fresh-after-new' };
          yield { type: 'final_text', content: '新会话回复' };
          yield { type: 'done', terminationReason: 'normal' };
        })(),
      }),
    });

    await h.channel.handlers.message?.(groupRootMessage('om_new_root', '@Bridge 长任务'));
    await waitFor(() => h.runOptions.length === 1);

    await h.channel.handlers.message?.(
      groupThreadMessage('om_new_cmd', 'om_new_root', 'omt_om_new_root', '/new'),
    );
    await waitFor(() => stoppedFirst);
    await waitFor(() =>
      h.channel.sent.some((m) => JSON.stringify(m.content).includes('已中断当前任务并开始新会话')),
    );

    // 确认首轮收尾没有把 sess-aborted-by-new 写回话题 scope。
    await new Promise((r) => setTimeout(r, 80));
    expect(h.sessions.getRaw('oc_group:omt_om_new_root')?.sessionId).toBeUndefined();

    await h.channel.handlers.message?.(
      groupThreadMessage('om_after_new', 'om_new_root', 'omt_om_new_root', '@Bridge 开始新话题'),
    );
    await waitFor(() => h.runOptions.length === 2);
    expect(h.runOptions[1]?.sessionId).toBeUndefined();
  });
});

async function setupBridge(options: {
  agentKind: 'claude' | 'codex';
  chatMode: 'group' | 'topic';
  messageReply?: 'card' | 'markdown' | 'text';
  busyMessageMode?: 'queue' | 'steer';
  onRun?: (
    opts: Parameters<AgentAdapter['run']>[0],
    runIdx: number,
    registry: CallbackRegistryStore,
  ) => Promise<AgentEvent[]>;
  customRun?: (
    opts: Parameters<AgentAdapter['run']>[0],
    runIdx: number,
    base: ReturnType<AgentAdapter['run']>,
  ) => ReturnType<AgentAdapter['run']>;
  onStreamUpdate?: (
    messageId: string,
    card: unknown,
    opts?: { replyTo?: string; replyInThread?: boolean },
  ) => void;
}) {
  const tmp = await createTmpProfile('group-topic-handoff-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind,
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: { allowedChats: ['oc_group'], allowedUsers: ['ou_user'] },
    ...(options.agentKind === 'codex' ? { codex: { binaryPath: '/usr/local/bin/codex' } } : {}),
    preferences: {
      messageReply: options.messageReply ?? 'card',
      showToolCalls: false,
      cotMessages: 'off',
      replyInThreadInGroup: true,
      ...(options.busyMessageMode ? { busyMessageMode: options.busyMessageMode } : {}),
    },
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
  const sent: FakeGroupChannel['sent'] = [];
  const streams: FakeGroupChannel['streams'] = [];
  const streamLatestCards = new Map<string, unknown>();
  const rawThreadIds = new Map<string, string>();
  const threadByReplyTo = new Map<string, string>();
  const assignThreadIfOpening = (
    messageId: string,
    opts?: { replyTo?: string; replyInThread?: boolean },
  ) => {
    if (!opts?.replyInThread || !opts.replyTo) return;
    const tid = threadByReplyTo.get(opts.replyTo) ?? `omt_${opts.replyTo}`;
    threadByReplyTo.set(opts.replyTo, tid);
    rawThreadIds.set(messageId, tid);
  };

  const channel: FakeGroupChannel = {
    handlers,
    sent,
    streams,
    streamLatestCards,
    rawThreadIds,
    threadByReplyTo,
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
    async getChatMode() { return options.chatMode; },
    getConnectionStatus() { return { state: 'connected', reconnectAttempts: 0 }; },
    async fetchRawMessage(messageId) {
      const threadId = rawThreadIds.get(messageId);
      return [threadId ? { message_id: messageId, thread_id: threadId } : { message_id: messageId }];
    },
    async send(chatId, content, sendOptions) {
      const messageId = `om_sent_${sent.length + 1}`;
      sent.push({ messageId, chatId, content, options: sendOptions });
      assignThreadIfOpening(messageId, sendOptions);
      return { messageId };
    },
    async stream(chatId, input, streamOptions) {
      const messageId = `om_stream_${streams.length + 1}`;
      streams.push({ messageId, chatId, content: input, options: streamOptions });
      assignThreadIfOpening(messageId, streamOptions);
      if (input && typeof input === 'object' && 'card' in input) {
        const cardInput = input as {
          card: { initial?: unknown; producer: (ctrl: { update(next: unknown): Promise<void> }) => Promise<void> };
        };
        if (cardInput.card.initial) {
          streamLatestCards.set(messageId, cardInput.card.initial);
          options.onStreamUpdate?.(messageId, cardInput.card.initial, streamOptions);
        }
        await cardInput.card.producer({
          async update(next) {
            streamLatestCards.set(messageId, next);
            options.onStreamUpdate?.(messageId, next, streamOptions);
          },
        });
      } else if (input && typeof input === 'object' && 'markdown' in input) {
        const mdInput = input as { markdown: (ctrl: { setContent(md: string): Promise<void> }) => Promise<void> };
        await mdInput.markdown({ async setContent() {} });
      }
      return { messageId };
    },
    async recallMessage() {},
    async addReaction() { return 'r1'; },
    async removeReaction() {},
  };
  sdkMock.channel = channel;

  const runOptions: Parameters<AgentAdapter['run']>[0][] = [];
  const agent: AgentAdapter = {
    id: options.agentKind,
    displayName: options.agentKind,
    isAvailable: async () => true,
    run(opts) {
      runOptions.push(opts);
      const runIdx = runOptions.length;
      const base: ReturnType<AgentAdapter['run']> = {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: (async function* (): AsyncIterable<AgentEvent> {
          const evts = (await options.onRun?.(opts, runIdx, registry)) ?? [];
          for (const e of evts) yield e;
        })(),
      };
      return options.customRun ? options.customRun(opts, runIdx, base) : base;
    },
  };

  const controls = {
    profile: options.agentKind,
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: join(tmp.profile, 'config.json'),
    cfg: profileConfig,
    processId: 'proc_group_handoff',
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
  return { tmp, channel, runOptions, sessions, sessionCatalog, workspaces };
}

function groupRootMessage(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_group',
    chatType: 'group',
    rootId: messageId,
    parentId: messageId,
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1760000001000,
  } as NormalizedMessage;
}

function groupThreadMessage(
  messageId: string,
  rootId: string,
  threadId: string,
  content: string,
): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_group',
    chatType: 'group',
    rootId,
    parentId: rootId,
    threadId,
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1760000002000,
  } as NormalizedMessage;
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

function stopButtonValue(card: unknown): Record<string, unknown> | undefined {
  const json = JSON.stringify(card ?? {});
  const match = json.match(/"value":(\{"cmd":"stop"[^}]*\})/);
  if (!match?.[1]) return undefined;
  return JSON.parse(match[1]) as Record<string, unknown>;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}

function completedStreamCardCount(channel: Pick<FakeGroupChannel, 'streamLatestCards'>): number {
  let count = 0;
  for (const card of channel.streamLatestCards.values()) {
    if (JSON.stringify(card).includes('已完成')) count += 1;
  }
  return count;
}
