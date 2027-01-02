import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBridgeSystemPrompt } from '../../src/agent/bridge-system-prompt.js';
import { CodexAdapter } from '../../src/agent/codex/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';
import { log } from '../../src/core/logger.js';

const BASE_SYSTEM_PROMPT_HASH = createHash('sha256')
  .update(buildBridgeSystemPrompt(undefined))
  .digest('hex');

interface FakeBinary {
  path: string;
  dir: string;
  recordPath: string;
}

interface FakeServerRequest {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface FakeServerRecord {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  requests: FakeServerRequest[];
  stdinEndedAt?: number;
  sigtermAt?: number;
}

interface FakeScenario {
  threadId?: string;
  turnId?: string;
  notifications?: Array<Record<string, unknown>>;
  resumeError?: { code: number; message: string };
  turnStartDelayMs?: number;
  turnStartDelayNotifications?: Array<Record<string, unknown>>;
  steerError?: { code: number; message: string };
  skipTurnComplete?: boolean;
  exitAfterTurnComplete?: boolean;
  waitForSteerBeforeFinal?: boolean;
  finalNotifications?: Array<Record<string, unknown>>;
  exitCode?: number;
  stderr?: string;
  stderrOnClose?: string;
  stderrDelayMs?: number;
  serverRequest?: { id: string | number; method: string; params?: Record<string, unknown> };
  ignoreInterrupt?: boolean;
  ignoreSigterm?: boolean;
  hangInitialize?: boolean;
  keepAlive?: boolean;
}

describe('CodexAdapter app-server process contract', () => {
  const cleanup: string[] = [];
  const oldCodexHome = process.env.CODEX_HOME;
  const oldAppSecret = process.env.APP_SECRET;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (oldCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = oldCodexHome;
    }
    if (oldAppSecret === undefined) {
      delete process.env.APP_SECRET;
    } else {
      process.env.APP_SECRET = oldAppSecret;
    }
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('runs initialize/thread/start/turn/start handshake with bridge prompt prefix and inherited CODEX_HOME', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    process.env.APP_SECRET = 'inherited-secret';
    const fake = await createFakeAppServer({
      threadId: 'thread-fresh',
      turnId: 'turn-1',
      notifications: [
        {
          method: 'item/completed',
          params: { item: { id: 'msg-1', type: 'agentMessage', text: 'hello user' } },
        },
        {
          method: 'turn/completed',
          params: { turn: { id: 'turn-1', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'read-only',
    }).run({
      runId: 'run-fresh',
      prompt: 'hello from lark',
      cwd,
    });

    expect(run.runId).toBe('run-fresh');
    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-fresh', systemPromptHash: BASE_SYSTEM_PROMPT_HASH },
      { type: 'final_text', content: 'hello user' },
      { type: 'done', threadId: 'thread-fresh', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(await realpath(record.cwd)).toBe(cwd);
    expect(record.argv).toEqual([
      'app-server',
      '-c',
      'shell_environment_policy.inherit="all"',
    ]);
    const init = record.requests.find((r) => r.method === 'initialize');
    expect(init?.params).toMatchObject({ capabilities: null });
    expect(record.requests.some((r) => r.method === 'initialized')).toBe(true);
    const threadStart = record.requests.find((r) => r.method === 'thread/start');
    expect(threadStart?.params).toEqual({
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    const turnStart = record.requests.find((r) => r.method === 'turn/start');
    const firstInput = (turnStart?.params?.input as Array<{ type: string; text?: string }>)?.[0];
    expect(firstInput?.type).toBe('text');
    expect(firstInput?.text).toContain('lark-channel-bridge 运行约定');
    expect(firstInput?.text).toContain('__bridge_cb');
    expect(firstInput?.text).toContain('hello from lark');
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      CODEX_HOME: '/outer/codex-home',
      APP_SECRET: 'inherited-secret',
    });
  });

  it('injects active bridge profile env including callbackToken and preserves CODEX_HOME overrides', async () => {
    process.env.CODEX_HOME = '/outer/codex-home';
    const fake = await createFakeAppServer({
      threadId: 'thread-env',
      notifications: [{ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }],
    });
    cleanup.push(fake.dir);
    const rootDir = join(fake.dir, 'channel-home');
    const configPath = join(rootDir, 'config.custom.json');
    const larkCliConfigDir = join(rootDir, 'profiles', 'codex-dev', 'lark-cli');
    const larkCliSourceConfigFile = join(rootDir, 'profiles', 'codex-dev', 'lark-cli-source', 'config.json');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      larkChannel: {
        profile: 'codex-dev',
        rootDir,
        configPath,
        larkCliConfigDir,
        larkCliSourceConfigFile,
      },
    }).run({
      runId: 'run-profile-env',
      prompt: 'profile',
      cwd: await realpath(fake.dir),
      callbackToken: 'opaque-run-grant',
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'codex-dev',
      LARK_CHANNEL_HOME: rootDir,
      LARK_CHANNEL_CONFIG: larkCliSourceConfigFile,
      LARKSUITE_CLI_CONFIG_DIR: larkCliConfigDir,
      LARK_CHANNEL_CALLBACK_TOKEN: 'opaque-run-grant',
      CODEX_HOME: '/outer/codex-home',
    });
  });

  it('supports default, custom, and isolated CODEX_HOME resolution', async () => {
    delete process.env.CODEX_HOME;
    const fakeDefault = await createFakeAppServer({
      notifications: [{ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }],
    });
    cleanup.push(fakeDefault.dir);
    await collect(
      new CodexAdapter({ binary: fakeDefault.path, profileStateDir: fakeDefault.dir }).run({
        runId: 'r-def',
        prompt: 'home',
        cwd: await realpath(fakeDefault.dir),
      }).events,
    );
    expect((await readRecord(fakeDefault.recordPath)).env.CODEX_HOME).toBeUndefined();

    const customHome = join(fakeDefault.dir, 'custom-codex-home');
    const fakeCustom = await createFakeAppServer({
      notifications: [{ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }],
    });
    cleanup.push(fakeCustom.dir);
    await collect(
      new CodexAdapter({ binary: fakeCustom.path, profileStateDir: fakeCustom.dir, codexHome: customHome }).run({
        runId: 'r-custom',
        prompt: 'home',
        cwd: await realpath(fakeCustom.dir),
      }).events,
    );
    expect((await readRecord(fakeCustom.recordPath)).env.CODEX_HOME).toBe(customHome);

    process.env.CODEX_HOME = '/outer/codex-home';
    const fakeIso = await createFakeAppServer({
      notifications: [{ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }],
    });
    cleanup.push(fakeIso.dir);
    await collect(
      new CodexAdapter({ binary: fakeIso.path, profileStateDir: fakeIso.dir, inheritCodexHome: false }).run({
        runId: 'r-iso',
        prompt: 'home',
        cwd: await realpath(fakeIso.dir),
      }).events,
    );
    expect((await readRecord(fakeIso.recordPath)).env.CODEX_HOME).toBe(join(fakeIso.dir, 'codex-home'));
  });

  it('sends thread/resume with excludeTurns, model, sandbox, localImage, and dual reasoningEffort', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-old',
      notifications: [{ method: 'turn/completed', params: { turn: { id: 'turn-r', status: 'completed' } } }],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);
    const image = join(fake.dir, 'image.png');

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'danger-full-access',
    }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd,
      sandbox: 'workspace-write',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      threadId: 'thread-old',
      images: [image],
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'thread-old', systemPromptHash: BASE_SYSTEM_PROMPT_HASH },
      { type: 'done', threadId: 'thread-old', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(record.argv).toEqual([
      'app-server',
      '-c',
      'shell_environment_policy.inherit="all"',
      '-c',
      'model_reasoning_effort="xhigh"',
    ]);
    const resume = record.requests.find((r) => r.method === 'thread/resume');
    expect(resume?.params).toEqual({
      cwd,
      model: 'gpt-6.3-astra',
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      threadId: 'thread-old',
      excludeTurns: true,
    });
    const turnStart = record.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params?.effort).toBe('xhigh');
    expect(turnStart?.params?.input).toEqual([
      expect.objectContaining({ type: 'text', text_elements: [] }),
      { type: 'localImage', path: image },
    ]);
  });

  it('steers active turns with text and localImage, waits for turn/start ack, and returns false on rejection or after completion', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-steer',
      turnId: 'turn-steer-1',
      turnStartDelayMs: 60,
      skipTurnComplete: true,
      keepAlive: true,
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);
    const steerImg = join(fake.dir, 'steer.png');

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir, stopGraceMs: 50 }).run({
      runId: 'run-steer',
      prompt: 'start',
      cwd,
    });
    const iter = run.events[Symbol.asyncIterator]();
    expect(await iter.next()).toEqual({ done: false, value: { type: 'system', threadId: 'thread-steer', systemPromptHash: BASE_SYSTEM_PROMPT_HASH } });

    const accepted = await run.steer!('steer message', { images: [steerImg] });
    expect(accepted).toBe(true);

    await run.stop();
    expect(await iter.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: 'thread-steer', terminationReason: 'interrupted' },
    });
    expect(await run.steer!('after stop')).toBe(false);
    await iter.return?.();

    const record = await readRecord(fake.recordPath);
    const steerReq = record.requests.find((r) => r.method === 'turn/steer');
    expect(steerReq?.params).toEqual({
      threadId: 'thread-steer',
      expectedTurnId: 'turn-steer-1',
      input: [
        { type: 'text', text: 'steer message', text_elements: [] },
        { type: 'localImage', path: steerImg },
      ],
    });

    const fakeReject = await createFakeAppServer({
      threadId: 'thread-steer-rej',
      turnId: 'turn-rej',
      steerError: { code: -32000, message: 'no active turn' },
      skipTurnComplete: true,
      keepAlive: true,
    });
    cleanup.push(fakeReject.dir);
    const runReject = new CodexAdapter({
      binary: fakeReject.path,
      profileStateDir: fakeReject.dir,
      stopGraceMs: 50,
    }).run({ runId: 'run-steer-rej', prompt: 'start', cwd: await realpath(fakeReject.dir) });
    const iterReject = runReject.events[Symbol.asyncIterator]();
    await iterReject.next();
    expect(await runReject.steer!('late')).toBe(false);
    await runReject.stop();
    await iterReject.return?.();
  });

  it('translates fileChange (string & tagged kind, move_path, excludes delete/failed, synthesizes missing start, strips diff)', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-files',
      notifications: [
        {
          method: 'item/started',
          params: {
            item: {
              id: 'fc-1',
              type: 'fileChange',
              changes: [
                { path: 'src/a.ts', kind: 'add', diff: 'HUGE_DIFF_SHOULD_BE_STRIPPED' },
                { path: 'src/old.ts', kind: { type: 'update', move_path: 'src/moved.ts' }, diff: 'MORE_DIFF' },
                { path: 'src/del.ts', kind: 'delete', diff: '-gone' },
              ],
            },
          },
        },
        {
          method: 'item/completed',
          params: {
            item: {
              id: 'fc-1',
              type: 'fileChange',
              status: 'completed',
              changes: [
                { path: 'src/a.ts', kind: 'add', diff: 'HUGE_DIFF_SHOULD_BE_STRIPPED' },
                { path: 'src/old.ts', kind: { type: 'update', move_path: 'src/moved.ts' } },
                { path: 'src/del.ts', kind: 'delete' },
              ],
            },
          },
        },
        {
          method: 'item/completed',
          params: {
            item: {
              id: 'fc-synth',
              type: 'fileChange',
              status: 'completed',
              changes: [{ path: 'src/synth.ts', kind: 'update' }],
            },
          },
        },
        {
          method: 'item/completed',
          params: {
            item: {
              id: 'fc-fail',
              type: 'fileChange',
              status: 'declined',
              changes: [{ path: 'src/nope.ts', kind: 'update' }],
            },
          },
        },
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } },
      ],
    });
    cleanup.push(fake.dir);

    const events = await collect(
      new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
        runId: 'run-files',
        prompt: 'edit',
        cwd: await realpath(fake.dir),
      }).events,
    );

    const fc1Use = events.find((e) => e.type === 'tool_use' && e.id === 'fc-1') as Extract<AgentEvent, { type: 'tool_use' }>;
    expect(fc1Use.name).toBe('file_change');
    expect(JSON.stringify(fc1Use.input)).not.toContain('HUGE_DIFF_SHOULD_BE_STRIPPED');
    expect(JSON.stringify(fc1Use.input)).not.toContain('MORE_DIFF');

    const fc1Res = events.find((e) => e.type === 'tool_result' && e.id === 'fc-1') as Extract<AgentEvent, { type: 'tool_result' }>;
    expect(fc1Res.isError).toBe(false);
    expect(fc1Res.writtenFiles).toEqual(['src/a.ts', 'src/moved.ts']);

    const fcSynthIdx = events.findIndex((e) => e.type === 'tool_use' && e.id === 'fc-synth');
    const fcSynthResIdx = events.findIndex((e) => e.type === 'tool_result' && e.id === 'fc-synth');
    expect(fcSynthIdx).toBeGreaterThan(-1);
    expect(fcSynthResIdx).toBe(fcSynthIdx + 1);
    expect((events[fcSynthResIdx] as Extract<AgentEvent, { type: 'tool_result' }>).writtenFiles).toEqual(['src/synth.ts']);

    const fcFailRes = events.find((e) => e.type === 'tool_result' && e.id === 'fc-fail') as Extract<AgentEvent, { type: 'tool_result' }>;
    expect(fcFailRes.isError).toBe(true);
    expect(fcFailRes.writtenFiles).toBeUndefined();
  });

  it('streams reasoning summary deltas with part separators without duplicating item/completed, and falls back when deltas absent', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-reason',
      notifications: [
        { method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r-1', delta: 'First part' } },
        { method: 'item/reasoning/summaryPartAdded', params: { itemId: 'r-1', summaryIndex: 1 } },
        { method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r-1', delta: 'Second part' } },
        {
          method: 'item/completed',
          params: { item: { id: 'r-1', type: 'reasoning', summary: ['First part', 'Second part'], content: ['raw-encrypted'] } },
        },
        {
          method: 'item/completed',
          params: { item: { id: 'r-2', type: 'reasoning', summary: ['Fallback summary'], content: ['raw-encrypted'] } },
        },
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } },
      ],
    });
    cleanup.push(fake.dir);

    const events = await collect(
      new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
        runId: 'run-reason',
        prompt: 'think',
        cwd: await realpath(fake.dir),
      }).events,
    );

    const thinking = events
      .filter((e): e is Extract<AgentEvent, { type: 'thinking' }> => e.type === 'thinking')
      .map((e) => e.delta);
    expect(thinking).toEqual(['First part', '\n\nSecond part', 'Fallback summary']);
    expect(JSON.stringify(events)).not.toContain('raw-encrypted');
  });

  it('routes intermediate agentMessage to text, final to final_text, dedupes repeats, and maps usage events', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-msg',
      notifications: [
        { method: 'item/completed', params: { item: { id: 'm-1', type: 'agentMessage', text: 'Working...' } } },
        { method: 'item/completed', params: { item: { id: 'm-1-dup', type: 'agentMessage', text: 'Working...' } } },
        { method: 'item/started', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'echo ok' } } },
        {
          method: 'item/completed',
          params: { item: { id: 'cmd-1', type: 'commandExecution', exitCode: 0, aggregatedOutput: 'ok' } },
        },
        { method: 'item/completed', params: { item: { id: 'm-2', type: 'agentMessage', text: 'All done.' } } },
        {
          method: 'thread/tokenUsage/updated',
          params: { tokenUsage: { total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 50, reasoningOutputTokens: 10 } } },
        },
        {
          method: 'thread/tokenUsage/updated',
          params: {
            usage: {
              last: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 60, reasoning_output_tokens: 15, cost_usd: 0.12 },
              modelContextWindow: 258_000,
            },
          },
        },
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } },
      ],
    });
    cleanup.push(fake.dir);

    const events = await collect(
      new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
        runId: 'run-msg',
        prompt: 'go',
        cwd: await realpath(fake.dir),
      }).events,
    );

    expect(events).toEqual([
      { type: 'system', threadId: 'thread-msg', systemPromptHash: BASE_SYSTEM_PROMPT_HASH },
      { type: 'text', delta: 'Working...' },
      { type: 'tool_use', id: 'cmd-1', name: 'command_execution', input: { command: 'echo ok' } },
      { type: 'tool_result', id: 'cmd-1', output: 'ok', isError: false },
      { type: 'usage', inputTokens: 100, outputTokens: 20, cachedInputTokens: 50, reasoningOutputTokens: 10 },
      {
        type: 'usage',
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 60,
        reasoningOutputTokens: 15,
        lastRequestContextTokens: 120,
        contextWindowTokens: 258_000,
        costUsd: 0.12,
      },
      { type: 'final_text', content: 'All done.' },
      { type: 'done', threadId: 'thread-msg', terminationReason: 'normal' },
    ]);
  });

  it('sets missingSessionId on missing-rollout thread/resume error, but not on transport or 401 errors', async () => {
    const missing = await createFakeAppServer({
      resumeError: { code: -32600, message: 'no rollout found for thread id thread-old' },
    });
    cleanup.push(missing.dir);
    const missingEvents = await collect(
      new CodexAdapter({ binary: missing.path, profileStateDir: missing.dir }).run({
        runId: 'r-miss',
        prompt: 'hi',
        cwd: await realpath(missing.dir),
        threadId: 'thread-old',
      }).events,
    );
    expect(missingEvents).toEqual([
      {
        type: 'error',
        message: 'no rollout found for thread id thread-old',
        terminationReason: 'failed',
        missingSessionId: 'thread-old',
      },
    ]);

    const transport = await createFakeAppServer({
      resumeError: { code: -32000, message: 'Connection failed: error sending request' },
    });
    cleanup.push(transport.dir);
    const transportEvents = await collect(
      new CodexAdapter({ binary: transport.path, profileStateDir: transport.dir }).run({
        runId: 'r-net',
        prompt: 'hi',
        cwd: await realpath(transport.dir),
        threadId: 'thread-old',
      }).events,
    );
    const tErr = transportEvents[0] as Extract<AgentEvent, { type: 'error' }>;
    expect(tErr.missingSessionId).toBeUndefined();
    expect(tErr.retryable).toBe(true);

    const auth = await createFakeAppServer({
      resumeError: { code: -32000, message: '401 Unauthorized' },
    });
    cleanup.push(auth.dir);
    const authEvents = await collect(
      new CodexAdapter({ binary: auth.path, profileStateDir: auth.dir }).run({
        runId: 'r-auth',
        prompt: 'hi',
        cwd: await realpath(auth.dir),
        threadId: 'thread-old',
      }).events,
    );
    const aErr = authEvents[0] as Extract<AgentEvent, { type: 'error' }>;
    expect(aErr.missingSessionId).toBeUndefined();
    expect(aErr.retryable).toBeFalsy();
  });

  it('enriches workspace routing discovery failures with immediate or delayed stderr and keeps non-retryable errors intact', async () => {
    const delayed = await createFakeAppServer({
      threadId: 'thread-delayed',
      notifications: [
        { method: 'error', params: { error: { message: 'Reconnecting... 2/5 (workspace routing discovery failed)' } } },
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { message: 'workspace routing discovery failed' } } } },
      ],
      stderrOnClose:
        '2026-12-23T03:06:12.123456Z ERROR codex_models_manager::manager: failed to refresh available models: Connection failed: error sending request\n',
      stderrDelayMs: 30,
      exitCode: 1,
    });
    cleanup.push(delayed.dir);
    const delayedEvents = await collect(
      new CodexAdapter({ binary: delayed.path, profileStateDir: delayed.dir }).run({
        runId: 'run-delayed',
        prompt: 'hello',
        cwd: await realpath(delayed.dir),
      }).events,
    );
    const dErr = delayedEvents.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error')!;
    expect(dErr.message).toContain('模型服务网络连接失败');
    expect(dErr.message).toContain('处理建议');
    expect(dErr.rawError).toContain('workspace routing discovery failed');
    expect(dErr.rawError).toContain('Connection failed: error sending request');
    expect(dErr.retryable).toBe(true);

    const auth = await createFakeAppServer({
      notifications: [
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { message: 'workspace routing discovery failed' } } } },
      ],
      stderr: '2026-12-23T03:06:12.123456Z ERROR codex_api::client: 401 Unauthorized\n',
      exitCode: 1,
    });
    cleanup.push(auth.dir);
    const authEvents = await collect(
      new CodexAdapter({ binary: auth.path, profileStateDir: auth.dir }).run({
        runId: 'run-auth-fail',
        prompt: 'hello',
        cwd: await realpath(auth.dir),
      }).events,
    );
    const aErr = authEvents.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error')!;
    expect(aErr.message).toContain('鉴权失败');
    expect(aErr.rawError).toContain('401 Unauthorized');
    expect(aErr.retryable).toBeFalsy();

    const denied = await createFakeAppServer({
      notifications: [
        { method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { message: 'command denied' } } } },
      ],
      exitCode: 1,
    });
    cleanup.push(denied.dir);
    const deniedEvents = await collect(
      new CodexAdapter({ binary: denied.path, profileStateDir: denied.dir }).run({
        runId: 'run-denied',
        prompt: 'hello',
        cwd: await realpath(denied.dir),
      }).events,
    );
    expect(deniedEvents.at(-1)).toEqual({
      type: 'error',
      message: 'command denied',
      terminationReason: 'failed',
    });
  });

  it('replies -32601 to unexpected server-initiated requests instead of hanging', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-srv-req',
      serverRequest: { id: 'srv-1', method: 'item/commandExecution/requestApproval', params: {} },
      notifications: [{ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }],
    });
    cleanup.push(fake.dir);

    const run = new CodexAdapter({ binary: fake.path, profileStateDir: fake.dir }).run({
      runId: 'run-srv-req',
      prompt: 'approve',
      cwd: await realpath(fake.dir),
    });
    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({ type: 'done', threadId: 'thread-srv-req', terminationReason: 'normal' });
    await run.waitForExit(1_000);
    const record = await readRecord(fake.recordPath);
    expect(record.requests).toContainEqual(
      expect.objectContaining({
        id: 'srv-1',
        error: expect.objectContaining({ code: -32601 }),
      }),
    );
  });

  it('sends turn/interrupt on stop(), falls back to SIGTERM/SIGKILL, and cleans up on destroy()', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-stop',
      turnId: 'turn-stop-1',
      skipTurnComplete: true,
      ignoreInterrupt: true,
      keepAlive: true,
    });
    cleanup.push(fake.dir);
    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 25,
    }).run({
      runId: 'run-stop',
      prompt: 'stop',
      cwd: await realpath(fake.dir),
    });
    const iter = run.events[Symbol.asyncIterator]();
    expect(await iter.next()).toEqual({ done: false, value: { type: 'system', threadId: 'thread-stop', systemPromptHash: BASE_SYSTEM_PROMPT_HASH } });
    expect(await run.waitForExit(10)).toBe(false);
    await run.stop();
    expect(await iter.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: 'thread-stop', terminationReason: 'interrupted' },
    });
    await iter.return?.();
    const record = await readRecord(fake.recordPath);
    expect(record.requests.find((r) => r.method === 'turn/interrupt')?.params).toEqual({
      threadId: 'thread-stop',
      turnId: 'turn-stop-1',
    });

    const fakeDestroy = await createFakeAppServer({
      threadId: 'thread-destroy',
      skipTurnComplete: true,
      keepAlive: true,
    });
    cleanup.push(fakeDestroy.dir);
    const runDestroy = new CodexAdapter({
      binary: fakeDestroy.path,
      profileStateDir: fakeDestroy.dir,
    }).run({
      runId: 'run-destroy',
      prompt: 'destroy',
      cwd: await realpath(fakeDestroy.dir),
    });
    const dIter = runDestroy.events[Symbol.asyncIterator]();
    await dIter.next();
    runDestroy.destroy!();
    expect(await dIter.next()).toEqual({ done: true, value: undefined });
    expect(await runDestroy.waitForExit(1000)).toBe(true);
  });

  it('logs warnings for legacy ignoreUserConfig/ignoreRules without blocking spawn', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const fake = await createFakeAppServer({
      notifications: [{ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }],
    });
    cleanup.push(fake.dir);
    const adapter = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      ignoreUserConfig: true,
      ignoreRules: true,
    });
    expect(warnSpy).toHaveBeenCalledWith('agent', 'codex-ignore-user-config-unsupported', expect.any(Object));
    expect(warnSpy).toHaveBeenCalledWith('agent', 'codex-ignore-rules-unsupported', expect.any(Object));
    const warnRun = adapter.run({ runId: 'r-warn', prompt: 'hi', cwd: await realpath(fake.dir) });
    const events = await collect(warnRun.events);
    await warnRun.waitForExit(1_000);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  });

  it('ends stdin and exits promptly when stop() arrives before thread/start completes', async () => {
    const fake = await createFakeAppServer({
      hangInitialize: true,
    });
    cleanup.push(fake.dir);
    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 2_000,
    }).run({
      runId: 'run-stop-startup',
      prompt: 'early stop',
      cwd: await realpath(fake.dir),
    });
    const iter = run.events[Symbol.asyncIterator]();
    await vi.waitFor(async () => {
      const rec = await readRecord(fake.recordPath).catch(() => undefined);
      expect(rec?.requests.some((r) => r.method === 'initialize')).toBe(true);
    });

    const start = Date.now();
    await run.stop();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(1_000);
    expect(await iter.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: undefined, terminationReason: 'interrupted' },
    });
    await iter.return?.();
    const record = await readRecord(fake.recordPath);
    expect(record.stdinEndedAt).toBeTypeOf('number');
    expect(record.requests.some((r) => r.method === 'turn/interrupt')).toBe(false);
  });

  it('keeps stop() within a single stopGraceMs budget without truncating SIGTERM grace to 1s', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-stop-budget',
      turnId: 'turn-stop-budget-1',
      skipTurnComplete: true,
      ignoreInterrupt: true,
      ignoreSigterm: true,
      keepAlive: true,
    });
    cleanup.push(fake.dir);
    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 2_200,
    }).run({
      runId: 'run-stop-budget',
      prompt: 'stop budget',
      cwd: await realpath(fake.dir),
    });
    const iter = run.events[Symbol.asyncIterator]();
    expect(await iter.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'thread-stop-budget', systemPromptHash: BASE_SYSTEM_PROMPT_HASH },
    });

    const stopStart = Date.now();
    await run.stop();
    const totalElapsed = Date.now() - stopStart;

    expect(await iter.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: 'thread-stop-budget', terminationReason: 'interrupted' },
    });
    await iter.return?.();
    expect(await run.waitForExit(1_000)).toBe(true);

    const record = await readRecord(fake.recordPath);
    expect(record.sigtermAt).toBeTypeOf('number');
    const sigtermWaitMs = Date.now() - record.sigtermAt!;
    // Total budget stays within stopGraceMs (far below RunExecutor's stopGraceMs + 2s reapTimer).
    expect(totalElapsed).toBeGreaterThanOrEqual(2_000);
    expect(totalElapsed).toBeLessThan(3_200);
    // SIGTERM gets the remaining ~1.3s instead of being truncated at 1s.
    expect(sigtermWaitMs).toBeGreaterThanOrEqual(1_100);
  }, 10_000);

  it('skips turn/interrupt and eofWait when stop() is called after terminal done', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-post-done-stop',
      turnId: 'turn-post-done-1',
      keepAlive: true,
      notifications: [
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread-post-done-stop',
            turn: { id: 'turn-post-done-1', status: 'completed' },
          },
        },
      ],
    });
    cleanup.push(fake.dir);
    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      stopGraceMs: 2_000,
    }).run({
      runId: 'run-post-done-stop',
      prompt: 'hello',
      cwd: await realpath(fake.dir),
    });

    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({
      type: 'done',
      threadId: 'thread-post-done-stop',
      terminationReason: 'normal',
    });

    const stopStart = Date.now();
    await run.stop();
    expect(Date.now() - stopStart).toBeLessThan(700);
    expect(await run.waitForExit(1_000)).toBe(true);

    const record = await readRecord(fake.recordPath);
    expect(record.requests.some((r) => r.method === 'turn/interrupt')).toBe(false);
  });

  it('ignores foreign threadId notifications from subagents and keeps steer bound to the main turn', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-main',
      turnId: 'turn-main',
      keepAlive: true,
      waitForSteerBeforeFinal: true,
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread-sub-1', turn: { id: 'turn-sub-1' } },
        },
        {
          method: 'item/started',
          params: {
            threadId: 'thread-sub-1',
            turnId: 'turn-sub-1',
            item: { id: 'sub-cmd-1', type: 'commandExecution', command: 'echo sub' },
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread-sub-1',
            turnId: 'turn-sub-1',
            item: { id: 'sub-msg-1', type: 'agentMessage', text: 'subagent internal report' },
          },
        },
        {
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thread-sub-1',
            turnId: 'turn-sub-1',
            tokenUsage: { last: { totalTokens: 33000 }, total: { inputTokens: 33000, outputTokens: 100 } },
          },
        },
        {
          method: 'turn/completed',
          params: { threadId: 'thread-sub-1', turn: { id: 'turn-sub-1', status: 'completed' } },
        },
      ],
      finalNotifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread-main',
            turnId: 'turn-main',
            item: { id: 'main-msg-1', type: 'agentMessage', text: 'main final' },
          },
        },
        {
          method: 'turn/completed',
          params: { threadId: 'thread-main', turn: { id: 'turn-main', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);
    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
    }).run({
      runId: 'run-subagent-isolation',
      prompt: 'draft legal docs',
      cwd: await realpath(fake.dir),
    });

    const eventsPromise = collect(run.events);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await run.steer!('keep going')).toBe(true);
    const events = await eventsPromise;

    expect(events).toEqual([
      { type: 'system', threadId: 'thread-main', systemPromptHash: BASE_SYSTEM_PROMPT_HASH },
      { type: 'final_text', content: 'main final' },
      { type: 'done', threadId: 'thread-main', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);
    const steerReq = record.requests.find((r) => r.method === 'turn/steer');
    expect(steerReq?.params).toEqual({
      threadId: 'thread-main',
      expectedTurnId: 'turn-main',
      input: [{ type: 'text', text: 'keep going', text_elements: [] }],
    });
  });

  it('passes configured configOverrides as -c flags in order', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-overrides',
      notifications: [
        {
          method: 'turn/completed',
          params: { threadId: 'thread-overrides', turn: { id: 'turn-1', status: 'completed' } },
        },
      ],
    });
    cleanup.push(fake.dir);
    await collect(
      new CodexAdapter({
        binary: fake.path,
        profileStateDir: fake.dir,
        configOverrides: [
          'model_instructions_file="/tmp/empty.md"',
          'plugins."gpt-with-taste@gpt-with-taste-local".enabled=false',
        ],
      }).run({
        runId: 'run-overrides',
        prompt: 'hello',
        cwd: await realpath(fake.dir),
        reasoningEffort: 'high',
      }).events,
    );
    const record = await readRecord(fake.recordPath);
    expect(record.argv).toEqual([
      'app-server',
      '-c',
      'shell_environment_policy.inherit="all"',
      '-c',
      'model_instructions_file="/tmp/empty.md"',
      '-c',
      'plugins."gpt-with-taste@gpt-with-taste-local".enabled=false',
      '-c',
      'model_reasoning_effort="high"',
    ]);
  });

  it('surfaces spawn errors and requires cwd before spawning', async () => {
    expect(() =>
      new CodexAdapter({ binary: 'unused', profileStateDir: tmpdir() }).run({
        runId: 'run-no-cwd',
        prompt: 'hi',
      }),
    ).toThrow(/cwd is required/);

    const missing = join(tmpdir(), `missing-codex-${Date.now()}`);
    const events = await collect(
      new CodexAdapter({ binary: missing, profileStateDir: tmpdir() }).run({
        runId: 'run-missing',
        prompt: 'hi',
        cwd: tmpdir(),
      }).events,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /failed to spawn codex|spawn returned no pid|codex exited with code/,
    );
  });

  it('sends structured UserInput::Skill items alongside text and localImage in turn/start', async () => {
    const fake = await createFakeAppServer({
      threadId: 'thread-skill',
      turnId: 'turn-skill',
      notifications: [
        { method: 'turn/completed', params: { turn: { id: 'turn-skill', status: 'completed' } } },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);
    const imgPath = join(cwd, 'shot.png');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const run = new CodexAdapter({
      binary: fake.path,
      profileStateDir: fake.dir,
      sandbox: 'read-only',
    }).run({
      runId: 'run-skill',
      prompt: '$retro 检查截图',
      cwd,
      skills: [{ name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' }],
      images: [imgPath],
    });

    const events = await collect(run.events);
    expect(events.at(-1)).toMatchObject({ type: 'done', threadId: 'thread-skill', terminationReason: 'normal' });

    const record = await readRecord(fake.recordPath);
    const turnStart = record.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params?.input).toEqual([
      expect.objectContaining({ type: 'text', text_elements: [] }),
      { type: 'skill', name: 'retro', path: '/repo/.agents/skills/retro/SKILL.md' },
      { type: 'localImage', path: imgPath },
    ]);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function createFakeAppServer(scenario: FakeScenario): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-app-server-test-'));
  const path = join(dir, 'fake-codex.mjs');
  const recordPath = join(dir, 'record.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { renameSync, writeFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      `const scenario = ${JSON.stringify(scenario)};`,
      `const recordPath = ${JSON.stringify(recordPath)};`,
      'const requests = [];',
      'let stdinEndedAt;',
      'let sigtermAt;',
      'if (scenario.keepAlive) setInterval(() => {}, 10_000);',
      'const flush = () => {',
      '  const tmp = recordPath + ".tmp";',
      '  writeFileSync(tmp, JSON.stringify({',
      '    argv: process.argv.slice(2),',
      '    cwd: process.cwd(),',
      '    requests,',
      '    stdinEndedAt,',
      '    sigtermAt,',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      LARK_CHANNEL_CALLBACK_TOKEN: process.env.LARK_CHANNEL_CALLBACK_TOKEN,',
      '      LARK_CHANNEL_HOME: process.env.LARK_CHANNEL_HOME,',
      '      LARK_CHANNEL_CONFIG: process.env.LARK_CHANNEL_CONFIG,',
      '      LARKSUITE_CLI_CONFIG_DIR: process.env.LARKSUITE_CLI_CONFIG_DIR,',
      '      CODEX_HOME: process.env.CODEX_HOME,',
      '      APP_SECRET: process.env.APP_SECRET,',
      '    },',
      '  }));',
      '  renameSync(tmp, recordPath);',
      '};',
      'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
      'const threadId = scenario.threadId ?? "thread-default";',
      'const turnId = scenario.turnId ?? "turn-1";',
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  requests.push(msg);',
      '  flush();',
      '  if (msg.method === "initialize") {',
      '    if (!scenario.hangInitialize) {',
      '      send({ id: msg.id, result: { serverInfo: { name: "fake-codex" } } });',
      '    }',
      '  } else if (msg.method === "thread/start") {',
      '    send({ id: msg.id, result: { thread: { id: threadId } } });',
      '  } else if (msg.method === "thread/resume") {',
      '    if (scenario.resumeError) {',
      '      send({ id: msg.id, error: scenario.resumeError });',
      '    } else {',
      '      send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });',
      '    }',
      '  } else if (msg.method === "turn/start") {',
      '    const runTurn = () => {',
      '      send({ id: msg.id, result: { turn: { id: turnId } } });',
      '      if (scenario.stderr) process.stderr.write(scenario.stderr);',
      '      if (scenario.serverRequest) send(scenario.serverRequest);',
      '      for (const n of scenario.notifications ?? []) send(n);',
      '    };',
      '    if (scenario.turnStartDelayMs) setTimeout(runTurn, scenario.turnStartDelayMs);',
      '    else runTurn();',
      '  } else if (msg.method === "turn/steer") {',
      '    if (scenario.steerError) send({ id: msg.id, error: scenario.steerError });',
      '    else {',
      '      send({ id: msg.id, result: { ok: true } });',
      '      if (scenario.waitForSteerBeforeFinal) {',
      '        for (const n of scenario.finalNotifications ?? []) send(n);',
      '      }',
      '    }',
      '  } else if (msg.method === "turn/interrupt") {',
      '    send({ id: msg.id, result: {} });',
      '    if (!scenario.ignoreInterrupt) {',
      '      send({ method: "turn/completed", params: { turn: { id: turnId, status: "interrupted" } } });',
      '    }',
      '  }',
      '});',
      'if (scenario.ignoreSigterm) {',
      '  process.on("SIGTERM", () => {',
      '    sigtermAt = Date.now();',
      '    flush();',
      '  });',
      '}',
      'process.stdin.on("end", () => {',
      '  stdinEndedAt = Date.now();',
      '  flush();',
      '  if (scenario.stderrOnClose) {',
      '    setTimeout(() => { process.stderr.write(scenario.stderrOnClose); process.exit(scenario.exitCode ?? 0); }, scenario.stderrDelayMs ?? 0);',
      '    return;',
      '  }',
      '  if (!scenario.keepAlive) process.exit(scenario.exitCode ?? 0);',
      '});',
      'flush();',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}

async function readRecord(path: string): Promise<FakeServerRecord> {
  return JSON.parse(await readFile(path, 'utf8')) as FakeServerRecord;
}
