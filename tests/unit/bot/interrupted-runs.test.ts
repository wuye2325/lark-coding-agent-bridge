import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECOVERY_NOTICE_WINDOW_MS,
  InterruptedRunStore,
  recoverInterruptedRuns,
  RESTART_INTERRUPTED_NOTICE,
  type ActiveRunArtifact,
} from '../../../src/bot/interrupted-runs.js';
import { renderCard } from '../../../src/card/run-renderer.js';
import { log } from '../../../src/core/logger.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function makeTempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'interrupted-runs-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'active-runs.json');
}

function makeArtifact(overrides: Partial<ActiveRunArtifact> = {}): ActiveRunArtifact {
  return {
    runId: 'run-1',
    bootId: 'boot-a',
    chatId: 'oc_chat_1',
    originMessageId: 'om_origin_1',
    startedAt: 1_000,
    updatedAt: 1_000,
    status: 'running',
    ...overrides,
  };
}

describe('InterruptedRunStore', () => {
  it('正常生命周期完成后重启加载为空', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file, { now: () => 2_000 });
    await store.load();
    store.beginRun(makeArtifact());
    store.updateRun('run-1', {
      cot: { cotId: 'cot-1', messageId: 'om_cot_1' },
      cardMessageId: 'om_card_1',
      typingReactionId: 'rx_1',
    });
    await store.clearRun('run-1');

    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-b')).toEqual([]);
  });

  it('PM-466：markBootInterrupted 后 clearRun 不会误删已标记记录并刷新 updatedAt', async () => {
    const file = await makeTempFile();
    let clock = 1_000;
    const store = new InterruptedRunStore(file, { now: () => clock });
    await store.load();
    store.beginRun(makeArtifact({ startedAt: 1_000, updatedAt: 1_000 }));
    clock = 9_999;

    const marked = await store.markBootInterrupted('boot-a');
    expect(marked).toBe(1);

    // 模拟停机窗口内子进程退出回调尝试清理
    await store.clearRun('run-1');

    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-b')).toEqual([
      expect.objectContaining({
        runId: 'run-1',
        bootId: 'boot-a',
        status: 'interrupted-by-restart',
        updatedAt: 9_999,
      }),
    ]);
  });

  it('崩溃兜底：磁盘上遗留 running 且旧 bootId 的记录可被新 boot 扫描', async () => {
    const file = await makeTempFile();
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        runs: [makeArtifact({ runId: 'crash-1', bootId: 'boot-old', status: 'running' })],
      }),
      'utf8',
    );
    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-old')).toEqual([]);
    expect(reloaded.pendingForRecovery('boot-new')).toHaveLength(1);
    expect(reloaded.pendingForRecovery('boot-new')[0]!.runId).toBe('crash-1');
  });

  it('JSON 损坏时不抛错并视为空存储', async () => {
    const file = await makeTempFile();
    await writeFile(file, '{not valid json', 'utf8');
    const store = new InterruptedRunStore(file);
    await expect(store.load()).resolves.toBeUndefined();
    expect(store.pendingForRecovery('boot-new')).toEqual([]);
  });
});

describe('recoverInterruptedRuns', () => {
  it('CoT 残留（2h 内）：停掉 CoT 动效、补发中断结果卡并保留话题选项，然后删账', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(
      makeArtifact({
        runId: 'cot-run',
        replyInThread: true,
        cot: { cotId: 'cot-1', messageId: 'om_cot_1' },
        runTopic: '修 bug',
        workspaceName: 'repo',
        agentName: 'Claude Code',
        updatedAt: 10_000,
      }),
    );
    await store.flush();

    const channel = {
      send: vi.fn(async (_chatId: string, _payload: unknown, _opts?: unknown) => ({ messageId: 'om_notice_1' })),
      updateCard: vi.fn(async (_messageId: string, _card: unknown) => {}),
      removeReaction: vi.fn(async (_messageId: string, _reactionId: string) => {}),
    };
    const cotClient = { complete: vi.fn(async () => {}) };

    const count = await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      cotClient,
      now: () => 10_000 + 60_000,
    });

    expect(count).toBe(1);
    expect(cotClient.complete).toHaveBeenCalledWith({ cotId: 'cot-1', messageId: 'om_cot_1' }, 'error');
    expect(channel.updateCard).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledTimes(1);
    const [chatId, payload, sendOpts] = channel.send.mock.calls[0]!;
    expect(chatId).toBe('oc_chat_1');
    expect(sendOpts).toEqual({ replyTo: 'om_origin_1', replyInThread: true });
    expect(JSON.stringify(payload)).toContain('运行因服务重启已中断');
    expect(JSON.stringify(payload)).toContain('继续');

    // 幂等性与磁盘清空
    expect(
      await recoverInterruptedRuns({
        store,
        currentBootId: 'boot-b',
        channel,
        cotClient,
      }),
    ).toBe(0);
    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-c')).toEqual([]);
  });

  it('CoT 残留（超 2h）：停掉 CoT 与 Typing，不补发新消息', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(
      makeArtifact({
        runId: 'stale-cot',
        cot: { cotId: 'cot-stale', messageId: 'om_cot_stale' },
        typingReactionId: 'rx_stale',
        updatedAt: 1_000,
      }),
    );
    await store.flush();

    const channel = {
      send: vi.fn(async (_chatId: string, _payload: unknown, _opts?: unknown) => ({ messageId: 'om_never' })),
      updateCard: vi.fn(async (_messageId: string, _card: unknown) => {}),
      removeReaction: vi.fn(async (_messageId: string, _reactionId: string) => {}),
    };
    const cotClient = { complete: vi.fn(async () => {}) };

    await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      cotClient,
      now: () => 1_000 + DEFAULT_RECOVERY_NOTICE_WINDOW_MS + 1,
    });

    expect(cotClient.complete).toHaveBeenCalledWith(
      { cotId: 'cot-stale', messageId: 'om_cot_stale' },
      'error',
    );
    expect(channel.removeReaction).toHaveBeenCalledWith('om_origin_1', 'rx_stale');
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('流式卡残留：原地更新卡片，不重复补发新消息', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(
      makeArtifact({
        runId: 'card-run',
        cardMessageId: 'om_stream_card_1',
        updatedAt: 5_000,
      }),
    );
    await store.flush();

    const channel = {
      send: vi.fn(async (_chatId: string, _payload: unknown, _opts?: unknown) => ({ messageId: 'om_never' })),
      updateCard: vi.fn(async (_messageId: string, _card: unknown) => {}),
      removeReaction: vi.fn(async (_messageId: string, _reactionId: string) => {}),
    };

    await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      now: () => 10_000,
    });

    expect(channel.updateCard).toHaveBeenCalledTimes(1);
    const [messageId, card] = channel.updateCard.mock.calls[0]!;
    expect(messageId).toBe('om_stream_card_1');
    expect(JSON.stringify(card)).toContain(RESTART_INTERRUPTED_NOTICE);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('纯 Typing 残留：2h 内清表情并补发中断卡，超 2h 仅清表情', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(
      makeArtifact({ runId: 'fresh-typing', typingReactionId: 'rx_fresh', updatedAt: 100_000 }),
    );
    store.beginRun(
      makeArtifact({ runId: 'old-typing', typingReactionId: 'rx_old', updatedAt: 0 }),
    );
    await store.flush();

    const channel = {
      send: vi.fn(async () => ({ messageId: 'om_notice_fresh' })),
      updateCard: vi.fn(async () => {}),
      removeReaction: vi.fn(async () => {}),
    };

    await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      now: () => DEFAULT_RECOVERY_NOTICE_WINDOW_MS + 10_000,
    });

    expect(channel.removeReaction).toHaveBeenCalledWith('om_origin_1', 'rx_fresh');
    expect(channel.removeReaction).toHaveBeenCalledWith('om_origin_1', 'rx_old');
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  it('容错隔离：第一条清理抛错不影响第二条，两条均从磁盘移除', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(
      makeArtifact({
        runId: 'fail-first',
        cot: { cotId: 'cot-fail', messageId: 'om_cot_fail' },
        cardMessageId: 'om_card_fail',
        updatedAt: 5_000,
      }),
    );
    store.beginRun(
      makeArtifact({
        runId: 'ok-second',
        cardMessageId: 'om_card_ok',
        updatedAt: 5_000,
      }),
    );
    await store.flush();

    const channel = {
      send: vi.fn(async () => ({ messageId: 'om_fallback_first' })),
      updateCard: vi.fn(async (id: string) => {
        if (id === 'om_card_fail') throw new Error('card gone');
      }),
      removeReaction: vi.fn(async () => {}),
    };
    const cotClient = {
      complete: vi.fn(async () => {
        throw new Error('cot timeout');
      }),
    };

    const count = await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      cotClient,
      now: () => 6_000,
    });

    expect(count).toBe(2);
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.updateCard).toHaveBeenCalledWith('om_card_ok', expect.any(Object));
    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-c')).toEqual([]);
  });

  it('renderCard 默认中断文案保持不变，传入 interruptedNotice 时覆盖', () => {
    const baseState = {
      blocks: [],
      reasoning: { content: '', active: false },
      footer: null,
      terminal: 'interrupted' as const,
    };
    expect(JSON.stringify(renderCard(baseState))).toContain('**运行已被中断**');
    expect(
      JSON.stringify(renderCard(baseState, { interruptedNotice: RESTART_INTERRUPTED_NOTICE })),
    ).toContain(RESTART_INTERRUPTED_NOTICE);
  });

  it('将 14 天过期卡片（230031）分类记录为 card-expired 且不阻断其余条目恢复', async () => {
    const file = await makeTempFile();
    const store = new InterruptedRunStore(file);
    await store.load();
    store.beginRun(makeArtifact({ runId: 'expired-run', cardMessageId: 'om_card_expired', updatedAt: 5_000 }));
    store.beginRun(makeArtifact({ runId: 'healthy-run', cardMessageId: 'om_card_healthy', updatedAt: 5_000 }));
    await store.flush();

    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const channel = {
      send: vi.fn(async () => ({ messageId: 'om_fallback' })),
      updateCard: vi.fn(async (id: string) => {
        if (id === 'om_card_expired') {
          throw Object.assign(new Error('Message can only be updated within fourteen days'), { code: 230031 });
        }
      }),
      removeReaction: vi.fn(async () => {}),
    };

    const count = await recoverInterruptedRuns({
      store,
      currentBootId: 'boot-b',
      channel,
      now: () => 6_000,
    });

    expect(count).toBe(2);
    expect(channel.updateCard).toHaveBeenCalledWith('om_card_healthy', expect.any(Object));
    expect(infoSpy).toHaveBeenCalledWith(
      'interrupted-runs',
      'card-expired',
      expect.objectContaining({ runId: 'expired-run', cardMessageId: 'om_card_expired' }),
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      'interrupted-runs',
      'card-update-failed',
      expect.objectContaining({ runId: 'expired-run' }),
    );
    const reloaded = new InterruptedRunStore(file);
    await reloaded.load();
    expect(reloaded.pendingForRecovery('boot-c')).toEqual([]);
  });
});
