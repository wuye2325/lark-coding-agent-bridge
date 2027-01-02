import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { CallbackRegistryStore } from '../../../src/card/callback-registry.js';
import type { AgentRunOptions, BotCleanupFn, BotFakeChannel } from '../../helpers/bot-channel-harness.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as BotFakeChannel | undefined,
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

import {
  buildBotMessage,
  runCleanups,
  startBotBridgeHarness,
  terminalActionButtonValues,
  waitFor,
} from '../../helpers/bot-channel-harness.js';

const cleanups: BotCleanupFn[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await runCleanups(cleanups);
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
    opts: AgentRunOptions,
    runIdx: number,
    registry: CallbackRegistryStore,
  ) => Promise<AgentEvent[]>,
) {
  return startBotBridgeHarness({
    tmpPrefix: 'p2p-thread-card-callback-',
    agentKind,
    processId: 'proc_p2p_cb',
    debounceMs: 20,
    streamMode: 'noop',
    cleanups,
    attachChannel: (channel) => {
      sdkMock.channel = channel;
    },
    runEvents: async function* (opts, runIdx, registry) {
      for (const event of await onRun(opts, runIdx, registry)) {
        yield event;
      }
    },
  });
}

function p2pRootMessage(messageId: string, content: string): NormalizedMessage {
  return buildBotMessage({ messageId, content, createTime: 1760000001000 });
}

function p2pThreadMessage(messageId: string, content: string, threadId: string): NormalizedMessage {
  return buildBotMessage({ messageId, content, threadId, createTime: 1760000001000 });
}
