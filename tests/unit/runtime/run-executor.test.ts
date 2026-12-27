import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent, AgentRun } from '../../../src/agent/types';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { ProcessPool } from '../../../src/bot/process-pool';
import { log } from '../../../src/core/logger';
import type { RunPolicyAllow } from '../../../src/policy/run-policy';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { FakeAgentAdapter } from '../../helpers/fake-agent';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('RunExecutor policy runtime options', () => {
  it('passes policy sandbox and permission mode into each agent run', async () => {
    const agent = new FakeAgentAdapter({
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const executor = new RunExecutor({
      agent,
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-policy',
      now: () => 1000,
      postDoneExitGraceMs: 10,
    });

    const execution = await executor.submit({
      scopeId: 'scope-policy',
      policy: policy({
        sandbox: 'workspace-write',
        permissionMode: 'acceptEdits',
      }),
    });

    expect(agent.runOptions[0]).toMatchObject({
      runId: 'run-policy',
      sandbox: 'workspace-write',
      permissionMode: 'acceptEdits',
    });

    await collect(execution.subscribe());
  });
});

describe('RunExecutor post-done grace and forced-cleanup semantics', () => {
  it('waits 5000ms by default for post-done graceful exit without timeout or forced-cleanup warnings', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const waitTimeouts: number[] = [];
    const run = makeCustomRun({
      events: [{ type: 'done', terminationReason: 'normal' }],
      waitForExit: async (timeoutMs) => {
        waitTimeouts.push(timeoutMs);
        return true;
      },
    });
    const executor = new RunExecutor({
      agent: singleRunAgent(run),
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-grace-default',
      now: () => 1000,
    });

    const execution = await executor.submit({ scopeId: 'scope-grace', policy: policy() });
    await collect(execution.subscribe());

    expect(waitTimeouts).toEqual([5000]);
    expect(warnSpy).not.toHaveBeenCalledWith('run', 'post-done-exit-timeout', expect.any(Object));
    expect(warnSpy).not.toHaveBeenCalledWith('run', 'forced-cleanup', expect.any(Object));
  });

  it('does not call destroy or log forced-cleanup when stop exits cleanly', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const destroy = vi.fn();
    let exitCall = 0;
    const run = makeCustomRun({
      events: [{ type: 'done', terminationReason: 'normal' }],
      waitForExit: async () => ++exitCall > 1,
      destroy,
    });
    const executor = new RunExecutor({
      agent: singleRunAgent(run),
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-clean-stop',
      now: () => 1000,
      postDoneExitGraceMs: 5,
      stopReapGraceMs: 20,
    });

    const execution = await executor.submit({ scopeId: 'scope-clean-stop', policy: policy() });
    await collect(execution.subscribe());

    expect(destroy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('run', 'post-done-exit-timeout', expect.any(Object));
    expect(warnSpy).not.toHaveBeenCalledWith('run', 'forced-cleanup', expect.any(Object));
  });

  it('calls destroy and logs forced-cleanup when process stays alive after stop grace', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const destroy = vi.fn();
    const run = makeCustomRun({
      events: [{ type: 'done', terminationReason: 'normal' }],
      waitForExit: async () => false,
      destroy,
    });
    const executor = new RunExecutor({
      agent: singleRunAgent(run),
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-stuck-stop',
      now: () => 1000,
      postDoneExitGraceMs: 5,
      stopReapGraceMs: 20,
    });

    const execution = await executor.submit({ scopeId: 'scope-stuck-stop', policy: policy() });
    await collect(execution.subscribe());

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('run', 'forced-cleanup', expect.any(Object));
  });

  it('calls destroy and logs forced-cleanup when run.stop throws', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    vi.spyOn(log, 'fail').mockImplementation(() => {});
    const destroy = vi.fn();
    const run = makeCustomRun({
      events: [{ type: 'text', delta: 'working' }],
      stop: async () => {
        throw new Error('stop failed');
      },
      waitForExit: async () => true,
      destroy,
    });
    const executor = new RunExecutor({
      agent: singleRunAgent(run),
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-stop-throw',
      now: () => 1000,
      stopReapGraceMs: 20,
    });

    const execution = await executor.submit({ scopeId: 'scope-stop-throw', policy: policy() });
    await execution.stop();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('run', 'forced-cleanup', expect.any(Object));
  });

  it('calls destroy and logs forced-cleanup when run.stop hangs past reapTimer', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const destroy = vi.fn();
    const run = makeCustomRun({
      events: [{ type: 'text', delta: 'working' }],
      stop: () => new Promise<void>(() => {}),
      waitForExit: async () => false,
      destroy,
    });
    const executor = new RunExecutor({
      agent: singleRunAgent(run),
      pool: new ProcessPool(() => 1),
      activeRuns: new ActiveRuns(),
      createRunId: () => 'run-stop-hang',
      now: () => 1000,
      stopReapGraceMs: 20,
    });

    const execution = await executor.submit({
      scopeId: 'scope-stop-hang',
      policy: policy(),
      stopGraceMs: 10,
    });
    await execution.stop();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('run', 'forced-cleanup', expect.any(Object));
  });
});

function makeCustomRun(opts: {
  events: readonly AgentEvent[];
  stop?: () => Promise<void>;
  waitForExit: (timeoutMs: number) => Promise<boolean>;
  destroy?: () => void;
}): AgentRun {
  return {
    runId: 'custom-run',
    events: (async function* () {
      for (const e of opts.events) yield e;
    })(),
    stop: opts.stop ?? (async () => {}),
    waitForExit: opts.waitForExit,
    destroy: opts.destroy,
  };
}

function singleRunAgent(run: AgentRun): AgentAdapter {
  return {
    id: 'fake-agent',
    displayName: 'Fake Agent',
    isAvailable: async () => true,
    run: () => run,
  };
}

function policy(overrides: Partial<RunPolicyAllow> = {}): RunPolicyAllow {
  return {
    ok: true,
    prompt: 'hello',
    requestedCwd: '/tmp/repo',
    cwdRealpath: '/tmp/repo',
    accessMode: 'workspace',
    sandbox: 'workspace-write',
    permissionMode: 'acceptEdits',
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
