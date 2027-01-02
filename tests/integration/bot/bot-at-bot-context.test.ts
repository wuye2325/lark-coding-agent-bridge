import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types.js';
import type { CommandCatalogProvider } from '../../../src/agent/command-catalog.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter, type FakeAgentEvents } from '../../helpers/fake-agent.js';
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
  botIdentity: { openId: string; name: string };
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
  cardStreams: Array<{
    replyTo?: string;
    initial: unknown;
    updates: unknown[];
    settled: boolean;
  }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
          list: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  vi.unstubAllGlobals();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('bot identity injection into the agent adapter', () => {
  it('passes channel.botIdentity to the adapter after connect', async () => {
    const h = await createHarness();

    await startTestBridge(h);

    expect(h.agent.botIdentity).toEqual({ openId: 'ou_bot', name: 'Bridge' });
  });
});

describe('sender identity in bridge_context', () => {
  it('marks a bot sender via raw sender_type and injects botOpenId and mentions', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_from_bot',
        senderId: 'ou_hermes',
        senderName: 'HermesBot',
        content: '@Bridge 部署完成，请验证',
        rawSenderType: 'app',
        mentions: [
          { key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true },
          { key: '@_user_2', openId: 'ou_human', name: '张三', isBot: false },
        ],
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const context = readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_context') as {
      senderType?: string;
      botOpenId?: string;
      mentions?: Array<{ openId?: string; name?: string; isBot?: boolean }>;
    };
    expect(context.senderType).toBe('bot');
    expect(context.botOpenId).toBe('ou_bot');
    expect(context.mentions).toEqual([
      { openId: 'ou_bot', name: 'Bridge', isBot: true },
      { openId: 'ou_human', name: '张三', isBot: false },
    ]);
  });

  it('marks a human sender via raw sender_type', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_from_user',
        content: '@Bridge 帮我看个问题',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const context = readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_context') as {
      senderType?: string;
    };
    expect(context.senderType).toBe('user');
  });

  it('omits senderType when the raw event is unavailable', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_raw',
        content: '@Bridge 在吗',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const context = readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_context') as Record<
      string,
      unknown
    >;
    expect(context).not.toHaveProperty('senderType');
    expect(context.botOpenId).toBe('ou_bot');
  });

  it('turns a mention-only message into an explicit wake-up ping', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_empty_at',
        content: '',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const userInput = readSection(h.agent.runOptions[0]?.prompt ?? '', 'user_input') as {
      text: string;
    };
    expect(userInput.text).toContain('唤醒');
    expect(userInput.text).toContain('没有正文');
  });

  it('annotates each message with its sender when a batch merges multiple senders', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_batch_user',
        senderId: 'ou_human',
        senderName: '张三',
        content: '@Bridge 这个报错怎么回事',
        rawSenderType: 'user',
      }),
    );
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_batch_bot',
        senderId: 'ou_hermes',
        senderName: 'HermesBot',
        content: '我刚发布了 v1.2.3',
        rawSenderType: 'app',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const userInput = readSection(h.agent.runOptions[0]?.prompt ?? '', 'user_input') as {
      text: string;
    };
    expect(userInput.text).toContain('[张三 (user)]:');
    expect(userInput.text).toContain('[HermesBot (bot)]:');
    expect(userInput.text).toContain('这个报错怎么回事');
    expect(userInput.text).toContain('我刚发布了 v1.2.3');
  });

  it('keeps single-message batches free of sender annotations', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_single',
        content: '@Bridge 看下这个',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const userInput = readSection(h.agent.runOptions[0]?.prompt ?? '', 'user_input') as {
      text: string;
    };
    expect(userInput.text).not.toContain('[User (user)]:');
    expect(userInput.text).toContain('看下这个');
  });
});

describe('Codex slash command feedback', () => {
  it('blocks an unknown slash command batch in flush without orphaning queued text', async () => {
    const h = await createHarness();
    h.profileConfig.agentKind = 'codex';
    const commandCatalog: CommandCatalogProvider = {
      async listCommands() {
        return { ok: true, commands: [] };
      },
      async resolveCommand() {
        return { status: 'unknown' };
      },
    };
    await startTestBridge(h, { commandCatalog });

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_queued_text',
        content: '请继续处理前一条消息',
        rawSenderType: 'user',
      }),
    );
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_unknown_slash',
        content: '/retro',
        rawSenderType: 'user',
      }),
    );

    await waitFor(() =>
      h.channel.sent.some((sent) => JSON.stringify(sent.content).includes('未找到命令或技能')),
    );

    expect(h.agent.runOptions).toHaveLength(0);
    expect(
      h.channel.sent.some((sent) => JSON.stringify(sent.content).includes('/retro')),
    ).toBe(true);
  });

  it('injects UserInput::Skill and rewrites leading token to $retro when catalog resolves an enabled skill', async () => {
    const h = await createHarness();
    h.profileConfig.agentKind = 'codex';
    const commandCatalog: CommandCatalogProvider = {
      async listCommands() {
        return {
          ok: true,
          commands: [{
            name: 'retro',
            description: 'Weekly retro',
            source: 'repo',
            path: '/repo/.agents/skills/retro/SKILL.md',
            enabled: true,
          }],
        };
      },
      async resolveCommand() {
        return {
          status: 'found',
          canonicalName: 'retro',
          entry: {
            name: 'retro',
            description: 'Weekly retro',
            source: 'repo',
            path: '/repo/.agents/skills/retro/SKILL.md',
            enabled: true,
          },
        };
      },
    };
    await startTestBridge(h, { commandCatalog });

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_known_slash',
        content: '/retro',
        rawSenderType: 'user',
      }),
    );

    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]?.skills).toEqual([
      { name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' },
    ]);
    expect(h.agent.runOptions[0]?.prompt).toContain('$retro');
  });
});

describe('Codex COT progress guidance', () => {
  it('adds user-visible progress guidance when COT is enabled', async () => {
    const h = await createHarness();
    h.profileConfig.agentKind = 'codex';
    h.controls.cfg.preferences.cotMessages = 'detailed';
    h.controls.cfg.preferences.replyInThreadInGroup = false;
    stubCotApi();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_cot_enabled',
        content: '我下午去机场几点出门？',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    const instructions = readSection(prompt, 'bridge_instructions') as string[];
    const bridgeInstructions = instructions.join('\n');
    expect(bridgeInstructions).toContain('本轮启用了 COT');
    expect(bridgeInstructions).toContain('不要输出内部推理');
    expect(bridgeInstructions).toContain('不得调用 lark-cli、HTTP 或消息工具发送过程说明');
  });

  it('does not add progress guidance when COT is disabled', async () => {
    const h = await createHarness();
    h.profileConfig.agentKind = 'codex';
    h.controls.cfg.preferences.cotMessages = 'off';
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_cot_disabled',
        content: '我下午去机场几点出门？',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.prompt).not.toContain('本轮启用了 COT');
    expect(h.agent.runOptions[0]?.prompt).toContain('不得调用 lark-cli、HTTP 或消息工具发送过程说明');
  });

  it('keeps detailed progress and tool output in CoT when result-card tools are hidden', async () => {
    const progress = '正在核对相关材料';
    const h = await createHarness({
      agentEvents: [
        { type: 'text', delta: progress },
        { type: 'tool_use', id: 'tool-1', name: 'command_execution', input: { command: 'check' } },
        { type: 'tool_result', id: 'tool-1', output: 'TOOL_RESULT_ONLY_IN_COT', isError: false },
        { type: 'final_text', content: 'FINAL_REPLY' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    h.profileConfig.agentKind = 'codex';
    h.profileConfig.preferences.cotMessages = 'detailed';
    h.profileConfig.preferences.replyInThreadInGroup = false;
    h.profileConfig.preferences.showToolCalls = false;
    h.profileConfig.preferences.messageReply = 'card';
    const cotEvents = stubCotApi();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_cot_detail',
        content: '请核对一下',
        rawSenderType: 'user',
      }),
    );
    await waitFor(() => h.channel.sent.some((sent) => JSON.stringify(sent.content).includes('FINAL_REPLY')));

    const cotPayloads = cotEvents.map((event) => ({
      type: event.event_type,
      content: JSON.parse(event.content) as Record<string, unknown>,
    }));
    expect(cotPayloads.some((event) => event.type === 'TOOL_CALL_ARGS' && String(event.content.delta).includes('command'))).toBe(true);
    expect(
      cotPayloads.some(
        (event) =>
          event.type === 'TOOL_CALL_RESULT' &&
          typeof event.content.content === 'object' &&
          event.content.content !== null &&
          (event.content.content as { type?: unknown }).type === 'code' &&
          String((event.content.content as { code?: unknown }).code).includes('TOOL_RESULT_ONLY_IN_COT'),
      ),
    ).toBe(true);
    expect(cotPayloads.some((event) => event.type === 'TEXT_MESSAGE_CONTENT' && event.content.delta === progress)).toBe(true);

    const regularReply = JSON.stringify(h.channel.sent) + JSON.stringify(h.channel.cardStreams);
    expect(regularReply).toContain('FINAL_REPLY');
    expect(regularReply).not.toContain(progress);
    expect(regularReply).not.toContain('TOOL_RESULT_ONLY_IN_COT');
  });
});

describe('stop 后立即发送新请求', () => {
  it('新请求仍会执行并在结果卡片中返回正文', async () => {
    const h = await createHarness();
    h.controls.cfg.preferences.messageReply = 'card';
    const runOptions: AgentRunOptions[] = [];
    const runs: ControlledRun[] = [];
    vi.spyOn(h.agent, 'run').mockImplementation((opts) => {
      runOptions.push(opts);
      const run = createControlledRun(opts, runs.length === 0 ? 'stopped' : 'answer');
      runs.push(run);
      return run;
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'm-running', content: '开始长任务', threadId: 'thread-1' }),
    );
    await waitFor(() => runs.length === 1);
    await waitFor(() => Boolean(h.sessions.getRaw('oc_chat:thread-1')));
    await h.channel.handlers.message?.(
      message({ messageId: 'm-stop', content: '/stop', threadId: 'thread-1' }),
    );
    expect(runs[0]?.stopped).toBe(true);

    await h.channel.handlers.message?.(
      message({ messageId: 'm-next', content: '紧接着的新请求', threadId: 'thread-1' }),
    );
    await waitFor(() => runs.length === 2);
    await waitFor(() =>
      h.channel.cardStreams.some((stream) => stream.replyTo === 'm-next' && stream.settled) ||
      h.channel.sent.some((sent) =>
        (sent.options as { replyTo?: string } | undefined)?.replyTo === 'm-next',
      ),
    );

    expect(runOptions[1]?.prompt).toContain('紧接着的新请求');
    expect(runOptions[1]?.sessionId).toBe('session-before-stop');
    const stream = h.channel.cardStreams.find((item) => item.replyTo === 'm-next');
    const sent = h.channel.sent.find(
      (item) => (item.options as { replyTo?: string } | undefined)?.replyTo === 'm-next',
    );
    const resultCard = JSON.stringify(stream?.updates.at(-1) ?? sent?.content ?? stream?.initial);
    expect(resultCard).toContain('后一轮正常输出');
    expect(resultCard).not.toContain('未返回内容');
  });

  it('恢复旧 session 后若 Claude 只返回正常终态，首个请求不应变成空卡片', async () => {
    const h = await createHarness();
    h.controls.cfg.preferences.messageReply = 'markdown';
    h.controls.cfg.preferences.cotMessages = 'brief';
    let cotSequence = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({
          code: 0,
          tenant_access_token: 'test-token',
          expire: 7200,
        }), { status: 200 });
      }
      if (url.includes('/open-apis/im/v1/message_cot?receive_id_type=chat_id')) {
        cotSequence++;
        return new Response(JSON.stringify({
          code: 0,
          data: { cot_id: `cot-${cotSequence}`, message_id: `cot-message-${cotSequence}` },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }));
    const runOptions: AgentRunOptions[] = [];
    const runs: ControlledRun[] = [];
    vi.spyOn(h.agent, 'run').mockImplementation((opts) => {
      runOptions.push(opts);
      const outcome = (['stopped', 'empty', 'answer'] as const)[runs.length] ?? 'answer';
      const run = createControlledRun(opts, outcome);
      runs.push(run);
      return run;
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'm-running', content: '开始长任务', threadId: 'thread-1' }),
    );
    await waitFor(() => runs.length === 1);
    await waitFor(() => Boolean(h.sessions.getRaw('oc_chat:thread-1')));
    await h.channel.handlers.message?.(
      message({ messageId: 'm-stop', content: '/stop', threadId: 'thread-1' }),
    );
    await h.channel.handlers.message?.(
      message({ messageId: 'm-next', content: '紧接着的新请求', threadId: 'thread-1' }),
    );
    await waitFor(() => runs.length === 3);
    await waitFor(() => h.channel.sent.some(
      (sent) => (sent.options as { replyTo?: string } | undefined)?.replyTo === 'm-next',
    ));

    const nextCards = h.channel.sent.filter(
      (sent) => (sent.options as { replyTo?: string } | undefined)?.replyTo === 'm-next',
    );
    expect(runOptions[1]?.sessionId).toBe('session-before-stop');
    expect(runOptions[2]?.sessionId).toBe('session-after-stop');
    expect(runOptions[2]?.prompt).toContain('紧接着的新请求');
    expect(nextCards).toHaveLength(1);
    const nextCard = JSON.stringify(nextCards[0]?.content);
    expect(nextCard).toContain('后一轮正常输出');
    expect(nextCard).not.toContain('未返回内容');
  });
});

async function createHarness(options: { agentEvents?: FakeAgentEvents } = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('bot-at-bot-');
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
      allowedChats: ['oc_chat'],
      allowedUsers: ['ou_user'],
    },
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
  const channel = createFakeLarkChannel();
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

async function startTestBridge(
  h: {
    profileConfig: ReturnType<typeof createDefaultProfileConfig>;
    agent: FakeAgentAdapter;
    sessions: SessionStore;
    workspaces: WorkspaceStore;
    controls: ReturnType<typeof createControls>;
  },
  opts: { commandCatalog?: CommandCatalogProvider } = {},
): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    ...(opts.commandCatalog ? { commandCatalog: opts.commandCatalog } : {}),
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(): FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const cardStreams: FakeLarkChannel['cardStreams'] = [];
  return {
    handlers,
    sent,
    cardStreams,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({
              data: { app: { owner: { owner_id: 'ou_owner' } } },
            })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
            list: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      return { messageId: `om_fake_${sent.length}` };
    },
    async stream(chatId, input, options) {
      if (isCardStreamInput(input)) {
        const record: FakeLarkChannel['cardStreams'][number] = {
          replyTo: (options as { replyTo?: string } | undefined)?.replyTo,
          initial: input.card.initial,
          updates: [],
          settled: false,
        };
        cardStreams.push(record);
        await input.card.producer({
          update: async (card) => {
            record.updates.push(card);
          },
        });
        record.settled = true;
        return;
      }
      if (isMarkdownStreamInput(input)) {
        await input.markdown({ setContent: async () => {} });
      }
    },
  };
}

function stubCotApi(): Array<{ event_type: string; content: string }> {
  let cotSequence = 0;
  const events: Array<{ event_type: string; content: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({
        code: 0,
        tenant_access_token: 'test-token',
        expire: 7200,
      }), { status: 200 });
    }
    if (url.includes('/open-apis/im/v1/message_cot?receive_id_type=chat_id')) {
      cotSequence++;
      return new Response(JSON.stringify({
        code: 0,
        data: { cot_id: `cot-${cotSequence}`, message_id: `cot-message-${cotSequence}` },
      }), { status: 200 });
    }
    if (url.endsWith('/open-apis/im/v1/message_cot')) {
      if (init?.method === 'PUT' && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as { events?: Array<{ event_type: string; content: string }> };
        events.push(...(body.events ?? []));
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  }));
  return events;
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
  content: string;
  threadId?: string;
  senderId?: string;
  senderName?: string;
  rawSenderType?: string;
  mentions?: Array<{ key: string; openId?: string; name?: string; isBot?: boolean }>;
}): NormalizedMessage {
  return {
    messageId: input.messageId,
    chatId: 'oc_chat',
    ...(input.threadId ? { threadId: input.threadId } : {}),
    chatType: 'group',
    senderId: input.senderId ?? 'ou_user',
    senderName: input.senderName ?? 'User',
    content: input.content,
    rawContentType: 'text',
    resources: [],
    mentions: input.mentions ?? [
      { key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true },
    ],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1760000001000,
    ...(input.rawSenderType
      ? {
          raw: {
            sender: {
              sender_id: { open_id: input.senderId ?? 'ou_user' },
              sender_type: input.rawSenderType,
            },
            message: { message_id: input.messageId },
          },
        }
      : {}),
  } as unknown as NormalizedMessage;
}

function readSection(prompt: string, tag: string): unknown {
  const match = prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`));
  if (!match) throw new Error(`missing section ${tag}`);
  return JSON.parse(match[1] ?? 'null') as unknown;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

interface CardStreamInput {
  card: {
    initial: unknown;
    producer(ctrl: { update(card: unknown): Promise<void> }): Promise<void> | void;
  };
}

interface ControlledRun extends AgentRun {
  readonly stopped: boolean;
}

function createControlledRun(
  opts: AgentRunOptions,
  outcome: 'stopped' | 'empty' | 'answer',
): ControlledRun {
  let stopRequested = false;
  let resolveStopped!: () => void;
  const stopSignal = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  const events: AsyncIterable<AgentEvent> = outcome === 'stopped'
    ? (async function* () {
        yield { type: 'system', sessionId: 'session-before-stop' };
        yield { type: 'tool_use', id: 'tool-before-stop', name: 'Bash', input: {} };
        await stopSignal;
      })()
    : outcome === 'empty'
      ? (async function* () {
        yield { type: 'system', sessionId: 'session-after-stop' };
        yield {
          type: 'tool_result',
          id: 'tool-before-stop',
          output: 'finished after interruption',
          isError: false,
        };
        yield { type: 'usage', inputTokens: 1, outputTokens: 0 };
        yield { type: 'done', terminationReason: 'normal' };
      })()
      : (async function* () {
        const response = '后一轮正常输出';
        yield { type: 'text', delta: response };
        yield { type: 'final_text', content: response };
        yield { type: 'done', terminationReason: 'normal' };
      })();
  return {
    runId: opts.runId,
    events,
    get stopped() {
      return stopRequested;
    },
    async stop() {
      stopRequested = true;
      await new Promise((resolve) => setTimeout(resolve, 50));
      resolveStopped();
    },
    async waitForExit() {
      return true;
    },
  };
}

function isCardStreamInput(input: unknown): input is CardStreamInput {
  return Boolean(
    input && typeof input === 'object' && 'card' in input &&
    input.card && typeof input.card === 'object' && 'producer' in input.card &&
    typeof input.card.producer === 'function',
  );
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}
