import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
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
}

interface FakeLarkChannel {
  sent: Array<{ chatId: string; content: unknown; options: unknown }>;
  streams: Array<{ chatId: string; options: unknown }>;
  cardUpdates: unknown[];
  botIdentity: { openId: string; name: string };
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    im: {
      v1: {
        message: {
          list: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  getAppInfo: ReturnType<typeof vi.fn>;
  listChats: ReturnType<typeof vi.fn>;
  fetchRawMessage: ReturnType<typeof vi.fn>;
  recallMessage: ReturnType<typeof vi.fn>;
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<{ messageId: string }>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('topic message quote handling', () => {
  it('does not quote the topic root when a user directly mentions the bot inside the topic', async () => {
    const h = await createHarness();

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_direct_at',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions).toHaveLength(1);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(prompt).not.toContain('topic root content');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
  });

  it('treats messages with threadId as topic messages even when chat mode cache says group', async () => {
    // The agent has to say something for a progress stream to exist at all —
    // see "does not open a progress stream when the agent produces no content".
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_converted_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_converted_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_converted_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_converted_topic',
      replyInThread: true,
    });
  });

  it('backfills a missing threadId in topic groups so the reply threads into the topic', async () => {
    // Feishu drops thread_id on a chunk of topic-group events (notably the
    // message that opens a topic). getChatMode still reports 'topic', so we
    // recover the thread_id from the raw message instead of letting the reply
    // escape into a brand-new topic.
    const h = await createHarness({
      chatMode: 'topic',
      rawThreadIds: { om_topic_start: 'omt_backfilled' },
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_start',
        rootId: 'om_topic_start',
        parentId: 'om_topic_start',
        // no threadId on the event
        content: '@Bridge 开个新话题',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_topic_start');
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_backfilled"');

    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_topic_start',
      replyInThread: true,
    });
  });

  it('does not thread the reply when a topic-group event has no recoverable threadId', async () => {
    // Backfill lookup returns nothing → degrade gracefully to chat-level
    // routing rather than crashing or blocking the run.
    const h = await createHarness({
      chatMode: 'topic',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_thread',
        rootId: 'om_no_thread',
        parentId: 'om_no_thread',
        content: '@Bridge 无线程',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_no_thread');
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).not.toMatchObject({ replyInThread: true });
  });

  it('pulls in the topic upstream messages when first engaged in a topic', async () => {
    // The topic root holds the real question and never @-mentioned the bot; the
    // bot only gets pulled in by a later "@Bridge 看下这个" reply. On a fresh
    // topic session we fetch the thread so the agent isn't blind to the root.
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_topic',
        },
        {
          // the triggering message itself — must be excluded, not echoed back
          message_id: 'om_at_in_topic',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '@Bridge 看下这个' }) },
          sender: { id: 'ou_user', sender_type: 'user' },
          create_time: '1760000001000',
          thread_id: 'omt_topic',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_in_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 看下这个',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          container_id_type: 'thread',
          container_id: 'omt_topic',
        }),
      }),
    );
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<topic_context>');
    expect(prompt).toContain('the real upstream question');
    // The triggering message is in the thread list too — it must be excluded so
    // it isn't duplicated inside topic_context.
    const topicBlock = prompt.slice(prompt.indexOf('<topic_context>'), prompt.indexOf('</topic_context>'));
    expect(topicBlock).not.toContain('om_at_in_topic');
  });

  it('passes a fresh topic slash command through and keeps the next ordinary message structured', async () => {
    const h = await createHarness({
      chatMode: 'topic',
      messageReply: 'card',
      agentEvents: [
        { type: 'system', sessionId: 'sess_slash_topic' },
        { type: 'done', terminationReason: 'normal' },
      ],
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '先前的话题背景 </topic_context>' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_slash',
        },
        {
          message_id: 'om_slash',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '/implement 修复登录问题' }) },
          sender: { id: 'ou_user', sender_type: 'user' },
          thread_id: 'omt_slash',
        },
      ],
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({
      messageId: 'om_slash', rootId: 'om_topic_root', parentId: 'om_topic_root',
      threadId: 'omt_slash', content: '/implement 修复登录问题',
    }));
    await waitFor(() => h.channel.cardUpdates.some((card) => JSON.stringify(card).includes('已完成')));

    const first = h.agent.runOptions[0];
    expect(first?.prompt).toBe('/implement 修复登录问题');
    expect(first?.sessionId).toBeUndefined();
    expect(first?.appendSystemPrompt).toContain('<bridge_context>');
    expect(first?.appendSystemPrompt).toContain('"threadId":"omt_slash"');
    const topicJson = first?.appendSystemPrompt?.match(/<topic_context>\n([\s\S]*?)\n<\/topic_context>/)?.[1];
    expect(JSON.parse(topicJson ?? 'null')).toEqual([expect.objectContaining({
      messageId: 'om_topic_root', content: '先前的话题背景 </topic_context>',
    })]);
    expect(h.sessions.getRaw('oc_topic_chat:omt_slash')?.sessionId).toBe('sess_slash_topic');
    expect(h.channel.streams).toHaveLength(1);
    expect(h.channel.streams[0]?.options).toMatchObject({ replyTo: 'om_slash', replyInThread: true });
    expect(h.channel.sent).toHaveLength(0);

    h.agent.setEvents([
      { type: 'text', delta: '已检查' },
      { type: 'done', terminationReason: 'normal' },
    ]);
    await h.channel.handlers.message?.(message({
      messageId: 'om_after_slash', rootId: 'om_topic_root', parentId: 'om_topic_root',
      threadId: 'omt_slash', content: '继续检查',
    }));
    await waitFor(() => h.channel.streams.length === 2);

    expect(h.agent.runOptions).toHaveLength(2);
    const next = h.agent.runOptions[1];
    expect(next?.prompt.startsWith('<bridge_context>')).toBe(true);
    expect(next?.prompt).toContain('<user_input>');
    expect(next?.prompt).toContain('继续检查');
    expect(next?.appendSystemPrompt).toBeUndefined();
    expect(next?.sessionId).toBe('sess_slash_topic');
    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledTimes(1);
  });

  it('does not fetch topic context when the topic session already exists', async () => {
    // A prior session for this topic scope means the history is already in the
    // resumed conversation — no need to re-fetch and re-inject it every turn.
    const h = await createHarness({
      chatMode: 'topic',
      agentEvents: [
        { type: 'text', delta: '接着说' },
        { type: 'done', terminationReason: 'normal' },
      ],
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_existing',
        },
      ],
    });
    // Seed a session for the topic scope so it looks already-engaged.
    h.sessions.set('oc_topic_chat:omt_existing', 'sess_existing', await realpath(h.tmp.workspace));

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_existing',
        content: '@Bridge 接着说',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).not.toHaveBeenCalled();
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).not.toContain('<topic_context>');
  });

  it('opens a card stream eagerly and finalizes it in place when a Claude card run produces no content', async () => {
    const h = await createHarness({
      chatMode: 'group',
      messageReply: 'card',
      agentEvents: [{ type: 'done', terminationReason: 'normal' }],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_empty', rootId: 'om_empty', parentId: 'om_empty', content: '@Bridge ping' }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() => h.channel.cardUpdates.some((card) => JSON.stringify(card).includes('已完成')));

    expect(h.channel.streams).toHaveLength(1);
    expect(h.channel.streams[0]?.options).toMatchObject({ replyTo: 'om_empty' });
    expect(h.channel.sent).toHaveLength(0);
    const resultCard = h.channel.cardUpdates.at(-1) as {
      header?: { text_tag_list?: Array<{ text?: { content?: string } }> };
    };
    expect(resultCard?.header?.text_tag_list?.[0]?.text?.content).toBe('已完成');
    expect(JSON.stringify(resultCard)).not.toContain('工具调用：');
    expect(JSON.stringify(resultCard)).toContain('未返回内容');
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('does not open a progress stream in markdown mode when the agent produces no content', async () => {
    const h = await createHarness({
      chatMode: 'group',
      messageReply: 'markdown',
      agentEvents: [{ type: 'done', terminationReason: 'normal' }],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_empty_md', rootId: 'om_empty_md', parentId: 'om_empty_md', content: '@Bridge ping' }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.streams).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('does not recall when the agent produced real content', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '这是真正的回答' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_real', rootId: 'om_real', parentId: 'om_real', content: '@Bridge 问题' }),
    );
    await waitFor(() => h.channel.streams.length === 1);
    // give any (erroneous) recall a chance to fire before asserting it didn't
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('skips a group message that does not mention the bot (requireMention default)', async () => {
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_at',
        rootId: 'om_no_at',
        parentId: 'om_no_at',
        content: '@同事 这里的帖子哪些是我们做的',
        mentionedBot: false,
      }),
    );
    // no run should start; give the pipeline a moment to (not) act
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('keeps regular group reply quotes as quoted context', async () => {
    const h = await createHarness({
      chatMode: 'group',
      quotedMessages: {
        om_quote_target: 'regular quoted content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_reply',
        rootId: 'om_quote_target',
        parentId: 'om_quote_target',
        content: '@Bridge 看这条',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('regular quoted content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_quote_target',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });

  it('opens a topic for a regular-group root message so the reply threads under it', async () => {
    // A flat group message starts its own topic: the reply goes in-thread so
    // the request and its follow-ups stay together instead of scrolling flat.
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_root',
        rootId: 'om_group_root',
        parentId: 'om_group_root',
        content: '@Bridge 看一下这条',
      }),
    );
    await waitFor(() => h.channel.streams.length === 1);

    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_group_root',
      replyInThread: true,
    });
  });

  it('keeps DM replies flat when chat-mode resolution falls back to group', async () => {
    // getChatMode failures resolve to 'group'; a DM must still get a plain
    // reply, since there is no topic to anchor a thread on.
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_dm',
        rootId: 'om_dm',
        parentId: 'om_dm',
        chatType: 'p2p',
        chatId: 'oc_dm',
        content: '你好',
      }),
    );
    await waitFor(() => h.channel.streams.length === 1);

    expect(h.channel.streams[0]?.options).not.toMatchObject({ replyInThread: true });
  });

  it('keeps regular-group replies flat when replyInThreadInGroup is disabled', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    h.controls.cfg.preferences = { ...(h.controls.cfg.preferences ?? {}), replyInThreadInGroup: false };

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_flat',
        rootId: 'om_group_flat',
        parentId: 'om_group_flat',
        content: '@Bridge 平铺回复',
      }),
    );
    await waitFor(() => h.channel.streams.length === 1);

    expect(h.channel.streams[0]?.options).toEqual({ replyTo: 'om_group_flat' });
  });

  it('does not re-probe getChatMode on regular-group in-thread follow-ups within cooldown', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    const getChatModeSpy = vi.spyOn(h.channel, 'getChatMode');

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_root_1',
        rootId: 'om_root_1',
        parentId: 'om_root_1',
        content: '@Bridge 第一句',
      }),
    );
    await waitFor(() => h.channel.streams.length === 1);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup_1',
        rootId: 'om_root_1',
        parentId: 'om_root_1',
        threadId: 'omt_opened',
        content: '@Bridge 追问',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(getChatModeSpy).toHaveBeenCalledTimes(1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_root_1',
      replyInThread: true,
    });
  });

  it('skips CoT bubble on regular-group opening turn so no flat bubble leaks at group root', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '首轮回答' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    h.controls.cfg.preferences = { ...(h.controls.cfg.preferences ?? {}), cotMessages: 'brief' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_cot_open',
        rootId: 'om_cot_open',
        parentId: 'om_cot_open',
        content: '@Bridge 开话题测试 CoT',
      }),
    );
    await waitFor(() => h.channel.streams.length === 1);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_cot_open',
      replyInThread: true,
    });
    fetchSpy.mockRestore();
  });

  it('treats an empty @ with a reply quote as a request about the quoted message', async () => {
    const h = await createHarness({
      chatMode: 'group',
      quotedMessages: {
        om_quote_target: '应用业务告警：需要补偿处理',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_empty_at',
        rootId: 'om_quote_target',
        parentId: 'om_quote_target',
        content: '',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('应用业务告警：需要补偿处理');
    expect(prompt).toContain('请根据其引用的消息识别并处理请求');
    expect(prompt).not.toContain('通常是只 @ 了你的唤醒（ping）');
  });

  it('keeps non-root reply quotes in topic chats', async () => {
    const h = await createHarness({
      quotedMessages: {
        om_topic_parent: 'topic parent content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_reply',
        rootId: 'om_topic_root',
        parentId: 'om_topic_parent',
        threadId: 'omt_topic',
        content: '@Bridge 看父消息',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('topic parent content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_topic_parent',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });

  it('interrupts an in-flight regular-group root run when /stop is sent inside its opened thread, without affecting unrelated threads', async () => {
    const h = await createHarness({ chatMode: 'group' });
    let resolveStop!: () => void;
    let stopped = false;
    vi.spyOn(h.agent, 'run').mockImplementation((opts) => ({
      runId: opts.runId,
      events: (async function* () {
        yield { type: 'system', sessionId: 'sess_root' } as const;
        await new Promise<void>((r) => { resolveStop = r; });
        yield { type: 'error', message: 'interrupted', terminationReason: 'interrupted' } as const;
      })(),
      async stop() {
        stopped = true;
        resolveStop();
      },
      destroy() {},
      async waitForExit() { return true; },
    }));

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_root_1',
        rootId: 'om_group_root_1',
        parentId: 'om_group_root_1',
        content: '开始长任务',
      }),
    );
    await waitFor(() => Boolean(resolveStop));

    // Unrelated thread must NOT stop om_group_root_1's run.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_stop_other',
        rootId: 'om_other_root',
        parentId: 'om_other_root',
        threadId: 'omt_other',
        content: '/stop',
      }),
    );
    expect(stopped).toBe(false);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('当前没有正在执行的任务');

    // /status inside the opened thread sees the active group-root run.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_status_in_thread',
        rootId: 'om_group_root_1',
        parentId: 'om_group_root_1',
        threadId: 'omt_opened_1',
        content: '/status',
      }),
    );
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('运行中');

    // /stop inside the opened thread interrupts the group-root run.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_stop_in_thread',
        rootId: 'om_group_root_1',
        parentId: 'om_group_root_1',
        threadId: 'omt_opened_1',
        content: '/stop',
      }),
    );
    expect(stopped).toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('已请求停止当前任务');
  });

  it('queues regular-group in-thread follow-ups until the opening root run finishes instead of running concurrently', async () => {
    const h = await createHarness({ chatMode: 'group' });
    let finishFirst!: () => void;
    let startedRuns = 0;
    vi.spyOn(h.agent, 'run').mockImplementation((opts) => {
      startedRuns += 1;
      const runIndex = startedRuns;
      return {
        runId: opts.runId,
        events: (async function* () {
          if (runIndex === 1) {
            yield { type: 'system', sessionId: 'sess_1' } as const;
            await new Promise<void>((r) => { finishFirst = r; });
          }
          yield { type: 'text', delta: `answer-${runIndex}` } as const;
          yield { type: 'done', terminationReason: 'normal' } as const;
        })(),
        async stop() { finishFirst?.(); },
        destroy() {},
        async waitForExit() { return true; },
      };
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_root_serial',
        rootId: 'om_root_serial',
        parentId: 'om_root_serial',
        content: '第一轮任务',
      }),
    );
    await waitFor(() => startedRuns === 1);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup_serial',
        rootId: 'om_root_serial',
        parentId: 'om_root_serial',
        threadId: 'omt_serial',
        content: '追问一句',
      }),
    );
    // Wait past the 600ms debounce window — second run must NOT start while first is active.
    await new Promise((r) => setTimeout(r, 800));
    expect(startedRuns).toBe(1);

    finishFirst();
    await waitFor(() => startedRuns === 2, 2500);
    expect(startedRuns).toBe(2);
  });

  it('supports /new and /ws fallback to group-root scope inside a regular-group opened thread', async () => {
    const h = await createHarness({ chatMode: 'group' });
    h.controls.profileConfig.access.admins = ['ou_user'];
    let resolveStop: (() => void) | undefined;
    let stopped = false;
    let runCount = 0;
    vi.spyOn(h.agent, 'run').mockImplementation((opts) => {
      runCount += 1;
      return {
        runId: opts.runId,
        events: (async function* () {
          yield { type: 'system', sessionId: `sess_root_new_${runCount}` } as const;
          await new Promise<void>((r) => { resolveStop = r; });
          yield { type: 'error', message: 'interrupted', terminationReason: 'interrupted' } as const;
        })(),
        async stop() {
          stopped = true;
          resolveStop?.();
        },
        destroy() {},
        async waitForExit() { return true; },
      };
    });

    await startTestBridge(h);

    // Save a workspace alias at group root.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_ws_save',
        rootId: 'om_ws_save',
        parentId: 'om_ws_save',
        content: '/ws save main-repo',
      }),
    );

    // Start a root run, then verify /ws list and /new inside its opened thread.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_root_for_new',
        rootId: 'om_root_for_new',
        parentId: 'om_root_for_new',
        content: '长任务',
      }),
    );
    await waitFor(() => Boolean(resolveStop));

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_ws_in_thread',
        rootId: 'om_root_for_new',
        parentId: 'om_root_for_new',
        threadId: 'omt_for_new',
        content: '/ws use main-repo',
      }),
    );
    expect(stopped).toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('已切换到 `main-repo`');

    // Start another root run and verify /new inside its opened thread interrupts it.
    stopped = false;
    resolveStop = undefined;
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_root_for_new_2',
        rootId: 'om_root_for_new_2',
        parentId: 'om_root_for_new_2',
        content: '长任务2',
      }),
    );
    await waitFor(() => runCount === 2 && Boolean(resolveStop));

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_new_in_thread',
        rootId: 'om_root_for_new_2',
        parentId: 'om_root_for_new_2',
        threadId: 'omt_for_new_2',
        content: '/new',
      }),
    );
    expect(stopped).toBe(true);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('已中断当前任务并开始新会话');
  });
});

describe('merge_forward fetch failure', () => {
  it('skips the run and hints the user when the SDK could not fetch a merge_forward', async () => {
    // @larksuite/channel >= 0.4.1 normalizes an un-fetchable merge_forward to
    // the fetch_failed sentinel. Feeding it to the agent would look like an
    // empty forward, so intake must reply a recoverable hint and start no run.
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_failed',
        rootId: 'om_forward_failed',
        parentId: 'om_forward_failed',
        content: '<forwarded_messages status="fetch_failed"/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.channel.sent.length === 1);

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    const hint = h.channel.sent.at(-1);
    expect(hint?.options).toMatchObject({ replyTo: 'om_forward_failed' });
    expect((hint?.content as { text?: string }).text).toContain('重新转发');
  });

  it('still runs a genuinely empty merge_forward and returns its status card', async () => {
    const h = await createHarness({ chatMode: 'group', messageReply: 'card' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_empty',
        rootId: 'om_forward_empty',
        parentId: 'om_forward_empty',
        content: '<forwarded_messages/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() => h.channel.cardUpdates.some((card) => JSON.stringify(card).includes('已完成')));

    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runOptions[0]?.prompt).toContain('forwarded_messages');
    expect(h.channel.streams).toHaveLength(1);
    expect(h.channel.streams[0]?.options).toMatchObject({ replyTo: 'om_forward_empty' });
    expect(h.channel.sent).toHaveLength(0);
    const resultCard = h.channel.cardUpdates.at(-1);
    expect(JSON.stringify(resultCard)).toContain('已完成');
    expect(JSON.stringify(resultCard)).toContain('未返回内容');
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });
});

async function createHarness(options: {
  chatMode?: 'group' | 'topic';
  messageReply?: 'card' | 'markdown' | 'text';
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
  agentEvents?: AgentEvent[];
} = {}):Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('topic-quote-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedChats: ['oc_topic_chat'],
      allowedUsers: ['ou_user'],
    },
    ...(options.messageReply ? { preferences: { messageReply: options.messageReply } } : {}),
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    events: options.agentEvents ?? [{ type: 'done', terminationReason: 'normal' }],
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(options: {
  chatMode?: 'group' | 'topic';
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
} = {}):FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  const sent: Array<{ chatId: string; content: unknown; options: unknown }> = [];
  const streams: Array<{ chatId: string; options: unknown }> = [];
  const cardUpdates: unknown[] = [];
  const chatMode = options.chatMode ?? 'topic';
  const quotedMessages = options.quotedMessages ?? {
    om_topic_root: 'topic root content',
  };
  const rawThreadIds = options.rawThreadIds ?? {};
  const threadMessages = options.threadMessages ?? [];
  return {
    handlers,
    sent,
    streams,
    cardUpdates,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: {
        v1: {
          message: {
            list: vi.fn(async () => ({ data: { items: threadMessages, has_more: false } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    getAppInfo: vi.fn(async () => ({ ownerId: 'ou_owner' })),
    listChats: vi.fn(async () => []),
    fetchRawMessage: vi.fn(async (messageId: string) => [
      {
        message_id: messageId,
        msg_type: 'text',
        body: {
          content: JSON.stringify({
            text: quotedMessages[messageId] ?? 'quoted content',
          }),
        },
        create_time: '1760000000000',
        sender: { id: 'ou_quote_sender' },
        ...(rawThreadIds[messageId] ? { thread_id: rawThreadIds[messageId] } : {}),
      },
    ]),
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return chatMode;
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      return { messageId: `om_sent_${sent.length}` };
    },
    async stream(chatId, input, options) {
      streams.push({ chatId, options });
      const messageId = `om_stream_${streams.length}`;
      if (isMarkdownStreamInput(input)) {
        await input.markdown({ setContent: async () => {} });
      } else if (isCardStreamInput(input)) {
        await input.card.producer({
          messageId,
          current: input.card.initial,
          update: async (next) => {
            cardUpdates.push(next);
          },
        });
      }
      return { messageId };
    },
    recallMessage: vi.fn(async () => {}),
  };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'test',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(input: {
  messageId: string;
  rootId: string;
  parentId: string;
  threadId?: string;
  content: string;
  chatType?: 'group' | 'p2p';
  chatId?: string;
  rawContentType?: string;
  mentionedBot?: boolean;
  mentions?: Array<{ key: string; openId: string; name: string; isBot: boolean }>;
}): NormalizedMessage {
  const mentionedBot = input.mentionedBot ?? true;
  return {
    messageId: input.messageId,
    chatId: input.chatId ?? 'oc_topic_chat',
    chatType: input.chatType ?? 'group',
    senderId: 'ou_user',
    senderName: 'User',
    content: input.content,
    rawContentType: input.rawContentType ?? 'text',
    resources: [],
    mentions:
      input.mentions ??
      (mentionedBot
        ? [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }]
        : [{ key: '@_user_1', openId: 'ou_human', name: '同事', isBot: false }]),
    mentionAll: false,
    mentionedBot,
    rootId: input.rootId,
    parentId: input.parentId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    replyToMessageId: input.parentId,
    createTime: 1760000001000,
  } as unknown as NormalizedMessage;
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}

interface CardStreamInput {
  card: {
    initial: object;
    producer(ctrl: { messageId: string; current: object; update(next: object): Promise<void> }): Promise<void> | void;
  };
}

function isCardStreamInput(input: unknown): input is CardStreamInput {
  return Boolean(input && typeof input === 'object' && 'card' in input);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
