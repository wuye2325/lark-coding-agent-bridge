import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { initialState, reduce } from '../../../src/card/run-state';
import { CallbackRegistryStore } from '../../../src/card/callback-registry';
import { renderText } from '../../../src/card/text-renderer';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { RunRejected, SpawnFailed } from '../../../src/runtime/errors';
import type { RunPolicyAllow } from '../../../src/policy/run-policy';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile';
import {
  FakeAgentAdapter,
  type FakeAgentEvents,
  type FakeAgentRun,
} from '../../helpers/fake-agent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('RunExecutor', () => {
  it('generates one runId and wires it through adapter, record, and active runs', async () => {
    const h = await createHarness({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });

    const execution = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
      stopGraceMs: 123,
    });

    expect(execution.runId).toBe('run-1');
    expect(execution.run.runId).toBe('run-1');
    expect(h.agent.runOptions[0]).toMatchObject({
      runId: 'run-1',
      prompt: 'hello',
      cwd: h.tmp.workspace,
      stopGraceMs: 123,
    });
    expect(h.activeRuns.get('scope-1')?.run.runId).toBe('run-1');

    await collect(execution.subscribe());
    expect(h.activeRuns.get('scope-1')).toBeUndefined();
  });

  it('fans out one agent event stream to multiple consumers without spawning twice', async () => {
    const events = [
      { type: 'system' as const, sessionId: 'sess-1', cwd: '/repo' },
      { type: 'text' as const, delta: 'hello' },
      { type: 'done' as const, sessionId: 'sess-1', terminationReason: 'normal' as const },
    ];
    const h = await createHarness({ events });
    const execution = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    const [rendererEvents, sessionEvents] = await Promise.all([
      collect(execution.subscribe()),
      collect(execution.subscribe()),
    ]);

    expect(h.agent.runs).toHaveLength(1);
    expect(rendererEvents).toEqual(events);
    expect(sessionEvents).toEqual(events);
  });

  it('done 事件先固化动作声明，run 清理后仍可渲染且 registry 已清理', async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), 'run-executor-actions-'));
    const registryPath = join(registryDirectory, 'callback-registry.json');
    cleanups.push(async () => { await rm(registryDirectory, { recursive: true, force: true }); });
    const callbackRegistry = new CallbackRegistryStore(registryPath);
    const h = await createHarness({
      events: [{ type: 'done', terminationReason: 'normal' }],
      callbackRegistry,
    });
    const execution = await h.executor.submit({
      scopeId: 'scope-action',
      policy: policy(h.tmp.workspace),
      callbackContext: { chatId: 'oc_chat', operatorOpenId: 'ou_user', agentId: 'claude' },
    });
    const token = h.agent.runOptions[0]?.callbackToken;
    expect(token).toBeTruthy();
    await callbackRegistry.addTerminalAction(token!, {
      label: '导出 Word', prompt: '导出 /matter/client@example.com/报告.docx 并发到当前会话',
    });

    await collect(execution.subscribe());

    expect(await execution.getTerminalActions()).toEqual({
      actions: [{ label: '导出 Word', prompt: '导出 /matter/client@example.com/报告.docx 并发到当前会话' }],
    });
    const state = JSON.parse(await readFile(registryPath, 'utf8')) as {
      terminalActions: Record<string, unknown>;
    };
    expect(state.terminalActions).toEqual({});
    await callbackRegistry.close();
  });

  it.each([
    ['failed', [{ type: 'error', message: 'agent failed', terminationReason: 'failed' }], false],
    ['interrupted', [], true],
  ] as const)('%s 结束路径都会清理本轮动作声明', async (_name, events, stop) => {
    const registryDirectory = await mkdtemp(join(tmpdir(), 'run-executor-action-cleanup-'));
    const registryPath = join(registryDirectory, 'callback-registry.json');
    cleanups.push(async () => { await rm(registryDirectory, { recursive: true, force: true }); });
    const callbackRegistry = new CallbackRegistryStore(registryPath);
    const h = await createHarness({ events, callbackRegistry });
    const execution = await h.executor.submit({
      scopeId: 'scope-action-cleanup',
      policy: policy(h.tmp.workspace),
      callbackContext: { chatId: 'oc_chat', operatorOpenId: 'ou_user', agentId: 'claude' },
    });
    const token = h.agent.runOptions[0]?.callbackToken;
    expect(token).toBeTruthy();
    await callbackRegistry.addTerminalAction(token!, { label: '下一步', prompt: '继续处理当前文件' });

    if (stop) await execution.stop();
    else await collect(execution.subscribe());

    expect(await execution.getTerminalActions()).toBeUndefined();
    const state = JSON.parse(await readFile(registryPath, 'utf8')) as {
      terminalActions: Record<string, unknown>;
    };
    expect(state.terminalActions).toEqual({});
    await callbackRegistry.close();
  });

  it.each([
    ['成功', [{ type: 'done', terminationReason: 'normal' }]],
    ['失败', [{ type: 'error', message: 'agent failed', terminationReason: 'failed' }]],
  ] as const)('%s终态在 registry 清理后仍保留任务主题快照', async (_name, events) => {
    const registryDirectory = await mkdtemp(join(tmpdir(), 'run-executor-topic-'));
    const registryPath = join(registryDirectory, 'callback-registry.json');
    cleanups.push(async () => { await rm(registryDirectory, { recursive: true, force: true }); });
    const callbackRegistry = new CallbackRegistryStore(registryPath);
    const h = await createHarness({ events, callbackRegistry });
    const callbackContext = { chatId: 'oc_chat', operatorOpenId: 'ou_user', agentId: 'claude' as const };
    const execution = await h.executor.submit({
      scopeId: 'scope-topic-terminal',
      policy: policy(h.tmp.workspace),
      callbackContext,
    });
    const token = h.agent.runOptions[0]?.callbackToken;
    expect(token).toBeTruthy();
    await callbackRegistry.setRunTopic(token!, '终态任务主题');

    await collect(execution.subscribe());

    expect(await execution.getRunTopic()).toBe('终态任务主题');
    expect(JSON.parse(await readFile(registryPath, 'utf8')).runTopics).toEqual({});
    const nextToken = await callbackRegistry.beginRun({
      runId: execution.runId,
      scope: 'oc_chat',
      ...callbackContext,
      policyFingerprint: 'fp',
    });
    expect(await callbackRegistry.getRunTopic(nextToken)).toBeUndefined();
    await callbackRegistry.endRun(nextToken);
    await callbackRegistry.close();
  });

  it('停止 forceFinish 暴露终态前先快照任务主题', async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), 'run-executor-topic-stop-'));
    const registryPath = join(registryDirectory, 'callback-registry.json');
    cleanups.push(async () => { await rm(registryDirectory, { recursive: true, force: true }); });
    const callbackRegistry = new CallbackRegistryStore(registryPath);
    const h = await createHarness({ events: [], callbackRegistry });
    const execution = await h.executor.submit({
      scopeId: 'scope-topic-stop',
      policy: policy(h.tmp.workspace),
      callbackContext: { chatId: 'oc_chat', operatorOpenId: 'ou_user', agentId: 'claude' },
    });
    const token = h.agent.runOptions[0]?.callbackToken;
    await callbackRegistry.setRunTopic(token!, '停止前的主题');

    await execution.stop();
    await collect(execution.subscribe());

    expect(await execution.getRunTopic()).toBe('停止前的主题');
    expect(JSON.parse(await readFile(registryPath, 'utf8')).runTopics).toEqual({});
    await callbackRegistry.close();
  });

  it('无进展超时 forceFinish 暴露终态前先快照任务主题', async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), 'run-executor-topic-timeout-'));
    const registryPath = join(registryDirectory, 'callback-registry.json');
    cleanups.push(async () => { await rm(registryDirectory, { recursive: true, force: true }); });
    const callbackRegistry = new CallbackRegistryStore(registryPath);
    const h = await createHarness({ events: [], callbackRegistry });
    const execution = await h.executor.submit({
      scopeId: 'scope-topic-timeout',
      policy: policy(h.tmp.workspace),
      noProgressTimeoutMs: 100,
      callbackContext: { chatId: 'oc_chat', operatorOpenId: 'ou_user', agentId: 'claude' },
    });
    const token = h.agent.runOptions[0]?.callbackToken;
    await callbackRegistry.setRunTopic(token!, '超时前的主题');
    await new Promise((resolve) => setTimeout(resolve, 150));

    const events = await collect(execution.subscribe());

    expect(events).toContainEqual(expect.objectContaining({ type: 'error', terminationReason: 'timeout' }));
    expect(await execution.getRunTopic()).toBe('超时前的主题');
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(registryPath, 'utf8')).runTopics).toEqual({});
    }, { timeout: 3000 });
    await callbackRegistry.close();
  });

  it('fast-fails nowait when the pool is full and queues normal submissions FIFO', async () => {
    const h = await createHarness({
      events: [
        [{ type: 'done', terminationReason: 'normal' }],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      poolCap: 1,
    });
    const first = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    await expect(
      h.executor.submit({
        scopeId: 'scope-nowait',
        policy: policy(h.tmp.workspace),
        nowait: true,
      }),
    ).rejects.toMatchObject({ code: 'pool-full' });

    const secondPromise = h.executor.submit({
      scopeId: 'scope-2',
      policy: policy(h.tmp.workspace),
    });
    expect(h.pool.snapshot()).toMatchObject({ active: 1, waiting: 1 });

    await collect(first.subscribe());
    const second = await secondPromise;
    expect(second.runId).toBe('run-2');
    await collect(second.subscribe());
  });

  it('rejects expired policy before spawning the adapter', async () => {
    const h = await createHarness({ events: [] });

    await expect(
      h.executor.submit({
        scopeId: 'scope-1',
        policy: policy(h.tmp.workspace, { expiresAt: 999 }),
      }),
    ).rejects.toBeInstanceOf(RunRejected);
    expect(h.agent.runs).toHaveLength(0);
  });

  it('rejects new submissions while reconnect is draining active runs', async () => {
    const h = await createHarness({ events: [] });
    const resume = h.activeRuns.pauseNewRuns('reconnect');
    try {
      await expect(
        h.executor.submit({
          scopeId: 'scope-1',
          policy: policy(h.tmp.workspace),
        }),
      ).rejects.toMatchObject({ code: 'reconnect-in-progress' });
      expect(h.agent.runs).toHaveLength(0);
      expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
    } finally {
      resume();
    }
  });

  it('rejects duplicate submissions for a scope that already has a run', async () => {
    const h = await createHarness({ events: [{ type: 'done', terminationReason: 'normal' }] });

    const first = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    await expect(
      h.executor.submit({
        scopeId: 'scope-1',
        policy: policy(h.tmp.workspace),
      }),
    ).rejects.toMatchObject({ code: 'run-already-active' });
    expect(h.agent.runs).toHaveLength(1);

    await collect(first.subscribe());
  });

  it('accepts new submissions after reconnect drain is released', async () => {
    const h = await createHarness({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const resume = h.activeRuns.pauseNewRuns('reconnect');
    resume();

    const execution = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    expect(execution.runId).toBe('run-1');
    await collect(execution.subscribe());
  });

  it('rejects submissions that were queued before reconnect drain started', async () => {
    const h = await createHarness({
      events: [
        [{ type: 'done', terminationReason: 'normal' }],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      poolCap: 1,
    });
    const first = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    const second = h.executor.submit({
      scopeId: 'scope-2',
      policy: policy(h.tmp.workspace),
    });
    expect(h.pool.snapshot()).toMatchObject({ active: 1, waiting: 1 });

    const resume = h.activeRuns.pauseNewRuns('reconnect');
    try {
      await collect(first.subscribe());
      await expect(second).rejects.toMatchObject({ code: 'reconnect-in-progress' });
      expect(h.agent.runs).toHaveLength(1);
      expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
    } finally {
      resume();
    }
  });

  it('rejects submissions paused while prepareRun is still pending', async () => {
    const agent = new DelayedPrepareAgent({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const h = await createHarness({ agent });

    const submit = h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });
    await agent.prepareStarted;

    const resume = h.activeRuns.pauseNewRuns('reconnect');
    try {
      agent.releasePrepare();
      await expect(submit).rejects.toMatchObject({ code: 'reconnect-in-progress' });
      expect(agent.runs).toHaveLength(0);
      expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
    } finally {
      resume();
    }
  });

  it('releases pool and active run state when adapter spawn fails', async () => {
    const h = await createHarness({ agent: new ThrowingAgent() });

    await expect(
      h.executor.submit({
        scopeId: 'scope-1',
        policy: policy(h.tmp.workspace),
      }),
    ).rejects.toBeInstanceOf(SpawnFailed);
    expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
    expect(h.activeRuns.get('scope-1')).toBeUndefined();
  });

  it('有实际进展可运行超过两小时，无进展满一小时准确显示超时并放行', async () => {
    const control = controlledAgent();
    const h = await createHarness({ agent: control.agent, poolCap: 1 });
    vi.useFakeTimers();
    const execution = await h.executor.submit({ scopeId: 'scope-1', policy: policy(h.tmp.workspace), noProgressTimeoutMs: 60 * 60_000 });
    const events = collect(execution.subscribe());
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      control.emit(i === 1
        ? { type: 'tool_result', id: '0', output: '完成', isError: false }
        : i === 2 ? { type: 'text', delta: '继续处理' }
        : { type: 'tool_use', id: String(i), name: 'Bash', input: {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(control.run.stop).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    control.emit({ type: 'usage', inputTokens: 100 });
    control.emit({ type: 'thinking', delta: '内部思考不延长计时' });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await events as AgentEvent[];
    expect(result).toContainEqual(expect.objectContaining({ type: 'error', terminationReason: 'timeout', timeoutMinutes: 60 }));
    const state = result.reduce(reduce, initialState);
    expect(renderText(state)).toContain('60 分钟无响应');
    expect(h.activeRuns.get('scope-1')).toBeUndefined();
    expect(h.pool.snapshot().active).toBe(0);
    const next = await h.executor.submit({ scopeId: 'scope-1', policy: policy(h.tmp.workspace), nowait: true });
    await next.stop();
  });

  it('响应沉默期与工具执行期分段计时，tool_result 返回后切回响应沉默期', async () => {
    const control = controlledAgent();
    const h = await createHarness({ agent: control.agent, poolCap: 1 });
    vi.useFakeTimers();
    const execution = await h.executor.submit({
      scopeId: 'scope-tiered',
      policy: policy(h.tmp.workspace),
      responseSilenceTimeoutMs: 15 * 60_000,
      noProgressTimeoutMs: 60 * 60_000,
    });
    const events = collect(execution.subscribe());
    await vi.advanceTimersByTimeAsync(0);

    // 进入工具执行期后，超过 15 分钟沉默阈值不误杀
    control.emit({ type: 'tool_use', id: 'tool-slow', name: 'Bash', input: {} });
    await vi.advanceTimersByTimeAsync(45 * 60_000);
    expect(control.run.stop).not.toHaveBeenCalled();

    // 工具返回后切回 15 分钟响应沉默期
    control.emit({ type: 'tool_result', id: 'tool-slow', output: 'done', isError: false });
    await vi.advanceTimersByTimeAsync(15 * 60_000);

    const result = await events as AgentEvent[];
    expect(result).toContainEqual(
      expect.objectContaining({
        type: 'error',
        terminationReason: 'timeout',
        timeoutStage: 'response',
        timeoutMinutes: 15,
      }),
    );
    const state = result.reduce(reduce, initialState);
    expect(renderText(state)).toContain('模型 15 分钟无响应');
  });

  it('工具执行期满阈值报 timeoutStage=tool，且 Codex 默认同样启用无进展兜底', async () => {
    const control = controlledAgent();
    const codexAgent = { ...control.agent, id: 'codex' };
    const h = await createHarness({ agent: codexAgent, poolCap: 1 });
    vi.useFakeTimers();
    const execution = await h.executor.submit({
      scopeId: 'scope-codex-tool',
      policy: policy(h.tmp.workspace),
    });
    const events = collect(execution.subscribe());
    await vi.advanceTimersByTimeAsync(0);
    control.emit({ type: 'tool_use', id: 'cmd-hang', name: 'Bash', input: {} });
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    const result = await events as AgentEvent[];
    expect(result).toContainEqual(
      expect.objectContaining({
        type: 'error',
        terminationReason: 'timeout',
        timeoutStage: 'tool',
        timeoutMinutes: 60,
      }),
    );
    const state = result.reduce(reduce, initialState);
    expect(renderText(state)).toContain('工具执行 60 分钟无响应');
  });

  it('不响应停止的事件流也会被强制结束，重复停止不泄漏名额', async () => {
    const control = controlledAgent(true);
    const h = await createHarness({ agent: control.agent, poolCap: 1 });
    vi.useFakeTimers();
    const execution = await h.executor.submit({ scopeId: 'scope-1', policy: policy(h.tmp.workspace), stopGraceMs: 1 });
    const events = collect(execution.subscribe());
    await vi.advanceTimersByTimeAsync(0);
    expect(h.activeRuns.interrupt('scope-1')).toBe(true);
    const stopped = execution.stop();
    await vi.advanceTimersByTimeAsync(3000);
    await stopped;
    expect(await events).toContainEqual(expect.objectContaining({ terminationReason: 'interrupted' }));
    expect(control.run.destroy).toHaveBeenCalledTimes(1);
    expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
  });

  it('仅明确的启动阶段会话失效可重试一次，保留 init 的及时通知', async () => {
    const agent = new FakeAgentAdapter({ id: 'claude', events: [
      [{ type: 'system', sessionId: 'expired' }, { type: 'error', message: 'No conversation found with session ID: expired', terminationReason: 'failed' }],
      [{ type: 'system', sessionId: 'fresh' }, { type: 'done', terminationReason: 'normal' }],
    ] });
    const h = await createHarness({ agent });
    const reset = vi.fn(async () => {});
    const execution = await h.executor.submit({ scopeId: 'scope-1', policy: policy(h.tmp.workspace), sessionId: 'expired', onSessionInvalid: reset });
    expect(await collect(execution.subscribe())).toEqual([{ type: 'system', sessionId: 'expired' }, { type: 'system', sessionId: 'fresh' }, { type: 'done', terminationReason: 'normal' }]);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(agent.runOptions.map((o) => o.sessionId)).toEqual(['expired', undefined]);
  });

  it.each(['tool', 'text', 'network', 'twice'])('重试边界：%s 失败不得重复执行', async (kind) => {
    const failure: AgentEvent = { type: 'error', message: kind === 'network' ? 'network unavailable' : 'No conversation found with session ID: expired', terminationReason: 'failed' };
    const first: AgentEvent[] = kind === 'tool' ? [{ type: 'tool_use', id: '1', name: 'Bash', input: {} }, failure]
      : kind === 'text' ? [{ type: 'text', delta: '已经开始' }, failure] : [failure];
    const agent = new FakeAgentAdapter({ id: 'claude', events: [first, [failure]] });
    const h = await createHarness({ agent });
    const reset = vi.fn(async () => {});
    const execution = await h.executor.submit({ scopeId: 'scope-1', policy: policy(h.tmp.workspace), sessionId: 'expired', onSessionInvalid: reset });
    expect(await collect(execution.subscribe())).toContainEqual(failure);
    expect(agent.runOptions).toHaveLength(kind === 'twice' ? 2 : 1);
    expect(reset).toHaveBeenCalledTimes(kind === 'twice' ? 1 : 0);
  });

  it('retries retryable transport failure once before progress while preserving threadId', async () => {
    const transient: AgentEvent = {
      type: 'error',
      message: '模型服务网络连接失败',
      rawError: 'workspace routing discovery failed\nstderr: Connection failed: error sending request',
      terminationReason: 'failed',
      retryable: true,
    };
    const agent = new FakeAgentAdapter({
      id: 'codex',
      events: [
        [{ type: 'system', threadId: 'thread-orig' }, transient],
        [
          { type: 'system', threadId: 'thread-orig' },
          { type: 'final_text', content: 'recovered' },
          { type: 'done', threadId: 'thread-orig', terminationReason: 'normal' },
        ],
      ],
    });
    const h = await createHarness({ agent, maxTransportRetries: 1, transportRetryDelayMs: 0 });
    const execution = await h.executor.submit({
      scopeId: 'scope-transport-ok',
      policy: policy(h.tmp.workspace),
      threadId: 'thread-orig',
    });

    const events = await collect(execution.subscribe()) as AgentEvent[];
    expect(agent.runOptions.map((o) => o.threadId)).toEqual(['thread-orig', 'thread-orig']);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events).toContainEqual({ type: 'final_text', content: 'recovered' });
    expect(events).toContainEqual({ type: 'done', threadId: 'thread-orig', terminationReason: 'normal' });
  });

  it('attaches retryAttempts when retryable transport failure exhausts retries', async () => {
    const transient: AgentEvent = {
      type: 'error',
      message: '模型服务网络连接失败',
      rawError: 'workspace routing discovery failed',
      terminationReason: 'failed',
      retryable: true,
    };
    const agent = new FakeAgentAdapter({
      id: 'codex',
      events: [[transient], [transient]],
    });
    const h = await createHarness({ agent, maxTransportRetries: 1, transportRetryDelayMs: 0 });
    const execution = await h.executor.submit({
      scopeId: 'scope-transport-fail',
      policy: policy(h.tmp.workspace),
      threadId: 'thread-orig',
    });

    const events = await collect(execution.subscribe()) as AgentEvent[];
    expect(agent.runOptions).toHaveLength(2);
    expect(events).toEqual([{ ...transient, retryAttempts: 1 }]);
  });

  it.each(['tool_use', 'text', 'thinking'] as const)('does not retry retryable transport failure after %s progress', async (kind) => {
    const progress: AgentEvent = kind === 'tool_use'
      ? { type: 'tool_use', id: 't1', name: 'Bash', input: {} }
      : kind === 'text'
        ? { type: 'text', delta: 'partial' }
        : { type: 'thinking', delta: 'reasoning' };
    const transient: AgentEvent = {
      type: 'error',
      message: '模型服务网络连接失败',
      terminationReason: 'failed',
      retryable: true,
    };
    const agent = new FakeAgentAdapter({
      id: 'codex',
      events: [[progress, transient], [{ type: 'done', terminationReason: 'normal' }]],
    });
    const h = await createHarness({ agent, maxTransportRetries: 1, transportRetryDelayMs: 0 });
    const execution = await h.executor.submit({
      scopeId: `scope-no-retry-${kind}`,
      policy: policy(h.tmp.workspace),
    });

    const events = await collect(execution.subscribe()) as AgentEvent[];
    expect(agent.runOptions).toHaveLength(1);
    const err = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    expect(err?.retryAttempts).toBeUndefined();
  });

  it('cancels transport retry backoff immediately when stopped', async () => {
    const transient: AgentEvent = {
      type: 'error',
      message: '模型服务网络连接失败',
      terminationReason: 'failed',
      retryable: true,
    };
    const agent = new FakeAgentAdapter({
      id: 'codex',
      events: [[transient], [{ type: 'done', terminationReason: 'normal' }]],
    });
    const h = await createHarness({ agent, maxTransportRetries: 1, transportRetryDelayMs: 60_000 });
    vi.useFakeTimers();
    const execution = await h.executor.submit({
      scopeId: 'scope-transport-stop',
      policy: policy(h.tmp.workspace),
    });
    const eventsPromise = collect(execution.subscribe()) as Promise<AgentEvent[]>;
    await vi.advanceTimersByTimeAsync(10);
    await execution.stop();
    const events = await eventsPromise;

    expect(agent.runOptions).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ terminationReason: 'interrupted' }));
    expect(h.activeRuns.get('scope-transport-stop')).toBeUndefined();
    expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
  });

  it('stops and waits for the underlying run when execution is interrupted', async () => {
    const h = await createHarness({
      events: [{ type: 'text', delta: 'running' }],
      waitForExit: true,
    });
    const execution = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    await execution.stop();

    const run = execution.run as FakeAgentRun;
    expect(run.stopped).toBe(true);
    expect(run.waitForExitCalls).toBe(1);
  });

  it('stops the underlying process when it does not exit after a terminal event', async () => {
    const h = await createHarness({
      events: [{ type: 'done', terminationReason: 'normal' }],
      waitForExit: false,
    });
    const execution = await h.executor.submit({
      scopeId: 'scope-1',
      policy: policy(h.tmp.workspace),
    });

    await collect(execution.subscribe());

    const run = execution.run as FakeAgentRun;
    expect(run.waitForExitCalls).toBe(2);
    expect(run.stopped).toBe(true);
    expect(h.activeRuns.get('scope-1')).toBeUndefined();
    expect(h.pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
  });

  it('triggers onSessionInvalid on Codex missingSessionId and clears threadId for subsequent transport retries', async () => {
    const onSessionInvalid = vi.fn(async () => {});
    const agent = new FakeAgentAdapter({
      id: 'codex',
      events: [
        [{
          type: 'error',
          message: 'no rollout found for thread id thread-stale',
          terminationReason: 'failed',
          missingSessionId: 'thread-stale',
        }],
        [{
          type: 'error',
          message: '模型服务网络连接失败',
          terminationReason: 'failed',
          retryable: true,
        }],
        [{ type: 'done', threadId: 'thread-fresh', terminationReason: 'normal' }],
      ],
    });
    const h = await createHarness({ agent, maxTransportRetries: 1, transportRetryDelayMs: 0 });
    const execution = await h.executor.submit({
      scopeId: 'scope-codex-missing',
      policy: policy(h.tmp.workspace),
      threadId: 'thread-stale',
      onSessionInvalid,
    });

    const events = await collect(execution.subscribe()) as AgentEvent[];
    expect(onSessionInvalid).toHaveBeenCalledTimes(1);
    expect(agent.runOptions).toHaveLength(3);
    expect(agent.runOptions[0]?.threadId).toBe('thread-stale');
    expect(agent.runOptions[1]?.threadId).toBeUndefined();
    expect(agent.runOptions[2]?.threadId).toBeUndefined();
    expect(events).toEqual([{ type: 'done', threadId: 'thread-fresh', terminationReason: 'normal' }]);
  });
});

async function createHarness(options: {
  events?: FakeAgentEvents;
  waitForExit?: boolean | readonly boolean[];
  poolCap?: number;
  agent?: AgentAdapter;
  callbackRegistry?: CallbackRegistryStore;
  maxTransportRetries?: number;
  transportRetryDelayMs?: number;
}): Promise<{
  tmp: TmpProfile;
  agent: FakeAgentAdapter;
  pool: ProcessPool;
  activeRuns: ActiveRuns;
  executor: RunExecutor;
}> {
  const tmp = await createTmpProfile('bridge-executor-');
  cleanups.push(tmp.cleanup);
  let nextRun = 1;
  const agent =
    options.agent ??
    new FakeAgentAdapter({
      events: options.events ?? [],
      waitForExit: options.waitForExit,
    });
  const pool = new ProcessPool(() => options.poolCap ?? 2);
  const activeRuns = new ActiveRuns();
  return {
    tmp,
    agent: agent as FakeAgentAdapter,
    pool,
    activeRuns,
    executor: new RunExecutor({
      agent,
      pool,
      activeRuns,
      callbackRegistry: options.callbackRegistry,
      createRunId: () => `run-${nextRun++}`,
      now: () => 1000,
      postDoneExitGraceMs: 10,
      ...(options.maxTransportRetries !== undefined ? { maxTransportRetries: options.maxTransportRetries } : {}),
      ...(options.transportRetryDelayMs !== undefined ? { transportRetryDelayMs: options.transportRetryDelayMs } : {}),
    }),
  };
}

function policy(cwd: string, overrides: Partial<RunPolicyAllow> = {}): RunPolicyAllow {
  return {
    ok: true,
    prompt: 'hello',
    requestedCwd: cwd,
    cwdRealpath: cwd,
    accessMode: 'read-only',
    sandbox: 'read-only',
    permissionMode: 'plan',
    access: { ok: true, reason: 'allowed-user' },
    attachments: [],
    policyFingerprint: 'fp',
    expiresAt: 2000,
    ...overrides,
  };
}

async function collect(events: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of events) out.push(event);
  return out;
}

class ThrowingAgent implements AgentAdapter {
  readonly id = 'throwing';
  readonly displayName = 'Throwing';

  async isAvailable(): Promise<boolean> {
    return true;
  }

  run(_opts: AgentRunOptions): AgentRun {
    throw new Error('spawn failed');
  }
}

class DelayedPrepareAgent extends FakeAgentAdapter {
  readonly prepareStarted: Promise<void>;
  private resolvePrepareStarted!: () => void;
  private resolvePrepare!: () => void;

  constructor(options: ConstructorParameters<typeof FakeAgentAdapter>[0]) {
    super(options);
    this.prepareStarted = new Promise((resolve) => {
      this.resolvePrepareStarted = resolve;
    });
  }

  async prepareRun(): Promise<void> {
    this.resolvePrepareStarted();
    await new Promise<void>((resolve) => {
      this.resolvePrepare = resolve;
    });
  }

  releasePrepare(): void {
    this.resolvePrepare();
  }
}

function controlledAgent(ignoreStop = false) {
  const queue: AgentEvent[] = [];
  let done = false;
  let wake: (() => void) | undefined;
  const end = () => { done = true; wake?.(); };
  const run: AgentRun = {
    runId: 'controlled',
    events: { async *[Symbol.asyncIterator]() {
      while (!done || queue.length) {
        const event = queue.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
    } },
    stop: vi.fn(() => ignoreStop ? new Promise<void>(() => {}) : Promise.resolve(end())),
    waitForExit: vi.fn(async () => true),
    destroy: vi.fn(end),
  };
  return {
    run,
    emit: (event: AgentEvent) => { queue.push(event); wake?.(); },
    agent: { id: 'claude', displayName: 'Claude', isAvailable: async () => true, run: () => run } satisfies AgentAdapter,
  };
}
