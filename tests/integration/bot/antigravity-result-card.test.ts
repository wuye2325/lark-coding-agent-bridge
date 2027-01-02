import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { BotCleanupFn, BotFakeChannel } from '../../helpers/bot-channel-harness.js';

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
  waitFor,
} from '../../helpers/bot-channel-harness.js';

const cleanups: BotCleanupFn[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await runCleanups(cleanups);
});

describe('结果卡片底部 agent 名称展示', () => {
  it.each([
    { agentKind: 'claude' as const, expectedLabel: 'Claude Code', forbiddenLabels: ['Codex', 'Antigravity'] },
    { agentKind: 'codex' as const, expectedLabel: 'Codex', forbiddenLabels: ['Claude Code', 'Antigravity'] },
    { agentKind: 'antigravity' as const, expectedLabel: 'Antigravity', forbiddenLabels: ['Codex', 'Claude Code'] },
  ])('$agentKind 运行结果卡片底部显示 $expectedLabel', async ({ agentKind, expectedLabel, forbiddenLabels }) => {
    const h = await startBotBridgeHarness({
      tmpPrefix: 'result-card-agent-name-',
      agentKind,
      processId: 'proc_result_card_name',
      debounceMs: 20,
      streamMode: 'noop',
      cleanups,
      attachChannel: (channel) => {
        sdkMock.channel = channel;
      },
      runEvents: async function* (): AsyncIterable<AgentEvent> {
        yield { type: 'system', sessionId: 'sess-1' };
        yield { type: 'final_text', content: '当前在 workspace' };
        yield { type: 'done', terminationReason: 'normal' };
      },
    });

    await h.channel.handlers.message?.(
      buildBotMessage({
        messageId: 'om_user_1',
        content: '你现在在哪个 workspace?',
        createTime: 1760000001000,
      }),
    );

    await waitFor(() => h.channel.sent.length >= 1);
    const cardJson = JSON.stringify(h.channel.sent[0]!.content);

    expect(cardJson).toContain(`${expectedLabel} · ${h.workspaceName} · 处理时长`);
    for (const forbidden of forbiddenLabels) {
      expect(cardJson).not.toContain(`${forbidden} · ${h.workspaceName} · 处理时长`);
    }
  });
});
