import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../src/agent/claude/adapter.js';
import { buildSlashCommandPrompt } from '../../src/agent/prompt.js';
import type { AgentEvent } from '../../src/agent/types.js';

interface FakeBinary {
  path: string;
  dir: string;
  recordPath: string;
}

describe('ClaudeAdapter process contract', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('spawns a fresh run with stream-json, verbose, permission mode, and bridge prompt args', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-fresh' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-fresh',
      prompt: 'hello',
      cwd: fake.dir,
      permissionMode: 'acceptEdits',
    });

    expect(run.runId).toBe('run-fresh');
    expect(await collect(run.events)).toEqual([
      { type: 'done', sessionId: 'sess-fresh', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);

    expect(await realpath(record.cwd)).toBe(await realpath(fake.dir));
    expect(record.env.LARK_CHANNEL).toBe('1');
    // The prompt goes via stdin as stream-json, and the bridge system prompt via a temp file,
    // so neither ever touches argv (which cmd.exe would mangle on Windows).
    expect(parseStreamJsonUserText(record.stdin)).toBe('hello');
    expect(record.argv.slice(0, 9)).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--append-system-prompt-file',
    ]);
    expect(record.argv).not.toContain('hello');
    expect(record.systemPrompt).toContain('lark-channel-bridge 运行约定');
    expect(record.systemPrompt).toContain('__bridge_cb');
    expect(record.systemPrompt).toContain('LARK_CHANNEL_PROFILE');
    expect(record.systemPrompt).toContain('LARKSUITE_CLI_CONFIG_DIR');
    expect(record.systemPrompt).not.toContain('lark-cli config bind --source lark-channel');
    expect(record.systemPrompt).not.toContain('__claude_cb');
    expect(record.argv).not.toContain('--resume');
    expect(record.argv).not.toContain('--model');
  });

  it('appends run-specific system prompt after the bridge prompt', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-slash' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-slash',
      prompt: '/implement 修复登录问题',
      cwd: fake.dir,
      permissionMode: 'acceptEdits',
      appendSystemPrompt: '## 飞书会话上下文\n\n<bridge_context>\n{"chatId":"oc_slash"}\n</bridge_context>',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'done', sessionId: 'sess-slash', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);

    expect(parseStreamJsonUserText(record.stdin)).toBe('/implement 修复登录问题');
    expect(record.systemPrompt).toContain('lark-channel-bridge 运行约定');
    expect(record.systemPrompt).toContain('## 飞书会话上下文');
    expect(record.systemPrompt).toContain('oc_slash');
  });

  it('delivers all 40 topic messages via the system prompt file while keeping command stdin verbatim', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-topic' }] });
    cleanup.push(fake.dir);
    const topicContext = Array.from({ length: 40 }, (_, i) => ({
      messageId: `om_history_${i}`,
      senderId: 'ou_history',
      rawContentType: 'text',
      content: `历史消息 ${i}：${'这是历史背景不是本轮指令。'.repeat(300)}`,
    }));
    const bundle = buildSlashCommandPrompt({
      command: '/implement 修复登录问题',
      context: { chatId: 'oc_topic', chatType: 'group', threadId: 'omt_topic', senderId: 'ou_user', source: 'im' },
      topicContext,
    });
    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-topic',
      ...bundle,
      cwd: fake.dir,
    });
    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    const systemPrompt = record.systemPrompt ?? '';
    const topicJson = systemPrompt.match(/<topic_context>\n([\s\S]*?)\n<\/topic_context>/)?.[1];

    expect(parseStreamJsonUserText(record.stdin)).toBe('/implement 修复登录问题');
    expect(systemPrompt.endsWith(bundle.appendSystemPrompt ?? '')).toBe(true);
    expect(JSON.parse(topicJson ?? 'null')).toEqual(topicContext);
    expect(record.argv).not.toContain(bundle.appendSystemPrompt);
  });

  it.each([
    { lines: [], exitCode: 1 },
    { lines: [{ type: 'result', subtype: 'error_during_execution' }], exitCode: 0 },
  ])('reports a missing resume target before a terminal result (exit $exitCode)', async (outcome) => {
    const fake = await createFakeClaude({
      ...outcome,
      stderr: 'No conversation found with session ID: sess-old',
    });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-missing-session',
      prompt: 'continue',
      cwd: fake.dir,
      sessionId: 'sess-old',
    });

    expect(await collect(run.events)).toEqual([
      expect.objectContaining({
        type: 'error',
        missingSessionId: 'sess-old',
        terminationReason: 'failed',
      }),
    ]);
  });

  it.each([
    { lines: [], id: 'sess-old-other' },
    { lines: [{ type: 'system', subtype: 'init', session_id: 'sess-old' }], id: 'sess-old' },
  ])('keeps a session on unrelated or post-init stderr ($id)', async ({ lines, id }) => {
    const fake = await createFakeClaude({
      lines,
      stderr: `No conversation found with session ID: ${id}\n`,
      exitCode: 1,
    });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-other-error',
      prompt: 'continue',
      cwd: fake.dir,
      sessionId: 'sess-old',
    });
    const error = (await collect(run.events)).at(-1);
    expect(error?.type).toBe('error');
    expect(error).not.toHaveProperty('missingSessionId');
  });

  it('passes --effort on resumed Claude runs when reasoningEffort is set', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-effort' }] });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-effort',
      prompt: 'continue',
      cwd: fake.dir,
      sessionId: 'sess-existing',
      model: 'group/smart-split:max[1m]',
      reasoningEffort: 'max',
    });
    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.argv.slice(-6)).toEqual([
      '--resume',
      'sess-existing',
      '--model',
      'group/smart-split:max[1m]',
      '--effort',
      'max',
    ]);
    expect(parseStreamJsonUserText(record.stdin)).toBe('continue');
  });

  it('injects the active bridge profile env into spawned runs', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-profile' }],
    });
    cleanup.push(fake.dir);
    const rootDir = join(fake.dir, 'channel-home');
    const configPath = join(rootDir, 'config.custom.json');
    const larkCliConfigDir = join(rootDir, 'profiles', 'codex-dev', 'lark-cli');
    const larkCliSourceConfigFile = join(rootDir, 'profiles', 'codex-dev', 'lark-cli-source', 'config.json');

    const run = new ClaudeAdapter({
      binary: fake.path,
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
      cwd: fake.dir,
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
    });
  });

  it('passes resume and model after the base CLI contract', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-resumed' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd: fake.dir,
      sessionId: 'sess-old',
      model: 'sonnet',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'done', sessionId: 'sess-resumed', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);

    expect(record.argv.slice(-4)).toEqual(['--resume', 'sess-old', '--model', 'sonnet']);
    expect(record.argv[7]).toBe('bypassPermissions');
  });

  it('includes stderr when the process exits non-zero', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'before failure' }] } }],
      stderr: 'boom\n',
      exitCode: 42,
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: fake.dir,
    });

    expect(await collect(run.events)).toEqual([
      { type: 'text', delta: 'before failure' },
      {
        type: 'error',
        message: 'claude exited with code 42: boom',
        terminationReason: 'failed',
      },
    ]);
  });

  it('surfaces spawn errors as stream error events', async () => {
    let run: ReturnType<ClaudeAdapter['run']>;
    if (process.platform === 'win32') {
      const fake = await createFakeClaude({
        lines: [],
        stderr: 'missing command\n',
        exitCode: 1,
      });
      cleanup.push(fake.dir);
      run = new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-missing',
        prompt: 'hi',
        cwd: fake.dir,
      });
    } else {
      const missing = join(tmpdir(), `missing-claude-${Date.now()}`);
      run = new ClaudeAdapter({ binary: missing }).run({
        runId: 'run-missing',
        prompt: 'hi',
        cwd: tmpdir(),
      });
    }

    const events = await collect(run.events);

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /failed to spawn claude|spawn returned no pid|claude exited with code/,
    );
  });

  it('waits for post-done process exit before stop fallback is needed', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-tail' }],
      exitDelayMs: 150,
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-tail',
      prompt: 'tail',
      cwd: fake.dir,
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'done', sessionId: 'sess-tail', terminationReason: 'normal' },
    });
    expect(await run.waitForExit(10)).toBe(false);
    expect(await run.waitForExit(1_000)).toBe(true);
    await iterator.return?.();
  });

  it('快速失败发生在消费前，仍返回失败而非挂住', async () => {
    const fake = await createFakeClaude({ lines: [], exitCode: 1, stderr: 'No conversation found with session ID: expired' });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'early-exit', prompt: 'hi', cwd: fake.dir });
    expect(await run.waitForExit(2000)).toBe(true);
    const events = await collect(run.events);
    expect(events).toEqual([expect.objectContaining({ type: 'error', message: expect.stringContaining('No conversation found') })]);
  });

  it('迟来的消费者仍能读到成功输出', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'late' }] });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'late', prompt: 'hi', cwd: fake.dir });
    expect(await run.waitForExit(2000)).toBe(true);
    expect(await collect(run.events)).toEqual([{ type: 'done', sessionId: 'late', terminationReason: 'normal' }]);
  });

  it('后代进程占住 stdout 也不能阻止失败收尾', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }], exitCode: 1, descendant: true });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'pipe', prompt: 'hi', cwd: fake.dir });
    expect(await run.waitForExit(2000)).toBe(true);
    const events = await collect(run.events);
    expect(events.map((e) => e.type)).toEqual(['text', 'error']);
  }, 2500);

  it('正常退出但没有 result 时明确失败', async () => {
    const fake = await createFakeClaude({ lines: [] });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'empty', prompt: 'hi', cwd: fake.dir });
    expect(await collect(run.events)).toEqual([expect.objectContaining({ type: 'error', message: expect.stringContaining('without a result') })]);
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new ClaudeAdapter({ binary: 'unused' }).run({ runId: 'run-no-cwd', prompt: 'hi' }),
    ).toThrow(/cwd is required/);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function createFakeClaude(options: {
  lines: unknown[];
  stderr?: string;
  exitCode?: number;
  exitDelayMs?: number;
  descendant?: boolean;
}): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-adapter-test-'));
  const path = join(dir, 'fake-claude.mjs');
  const recordPath = join(dir, 'argv.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { spawn } from "node:child_process";',
      'import { writeFileSync, readFileSync } from "node:fs";',
      'const argv = process.argv.slice(2);',
      'const spIdx = argv.indexOf("--append-system-prompt-file");',
      'const systemPrompt = spIdx !== -1 ? readFileSync(argv[spIdx + 1], "utf8") : null;',
      'let stdin = "";',
      'let handled = false;',
      'const finish = () => {',
      '  if (handled) return;',
      '  handled = true;',
      `  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
      '    argv,',
      '    stdin,',
      '    systemPrompt,',
      '    cwd: process.cwd(),',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      LARK_CHANNEL_CALLBACK_TOKEN: process.env.LARK_CHANNEL_CALLBACK_TOKEN,',
      '      LARK_CHANNEL_HOME: process.env.LARK_CHANNEL_HOME,',
      '      LARK_CHANNEL_CONFIG: process.env.LARK_CHANNEL_CONFIG,',
      '      LARKSUITE_CLI_CONFIG_DIR: process.env.LARKSUITE_CLI_CONFIG_DIR,',
      '    },',
      '  }));',
      `  const lines = ${JSON.stringify(options.lines)};`,
      '  for (const line of lines) console.log(JSON.stringify(line));',
      options.descendant ? `  const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: ['ignore', 1, 2] }); descendant.unref();` : '',
      options.stderr ? `  process.stderr.write(${JSON.stringify(options.stderr)});` : '',
      `  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.exitDelayMs ?? 0});`,
      '};',
      'process.stdin.on("data", (c) => {',
      '  stdin += c;',
      '  if (stdin.includes("\\n")) finish();',
      '});',
      'process.stdin.on("end", finish);',
    ].filter(Boolean).join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}

async function readRecord(path: string): Promise<{
  argv: string[];
  stdin: string;
  systemPrompt: string | null;
  cwd: string;
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    LARK_CHANNEL_HOME?: string;
    LARK_CHANNEL_CONFIG?: string;
    LARKSUITE_CLI_CONFIG_DIR?: string;
  };
}> {
  return JSON.parse(await readFile(path, 'utf8')) as {
    argv: string[];
    stdin: string;
    systemPrompt: string | null;
    cwd: string;
    env: {
      LARK_CHANNEL?: string;
      LARK_CHANNEL_PROFILE?: string;
      LARK_CHANNEL_HOME?: string;
      LARK_CHANNEL_CONFIG?: string;
      LARKSUITE_CLI_CONFIG_DIR?: string;
    };
  };
}

function parseStreamJsonUserText(rawStdin: string): string {
  const firstLine = rawStdin.trim().split('\n')[0] ?? '';
  const parsed = JSON.parse(firstLine) as {
    type?: string;
    message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
  };
  expect(parsed.type).toBe('user');
  expect(parsed.message?.role).toBe('user');
  return parsed.message?.content?.[0]?.text ?? '';
}
