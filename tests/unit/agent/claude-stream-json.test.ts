import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter.js';
import { createClaudeStreamState, translateEvent } from '../../../src/agent/claude/stream-json.js';
import type { AgentEvent } from '../../../src/agent/types.js';

describe('Claude stream-json translator', () => {
  it('translates system init metadata', () => {
    expect([
      ...translateEvent({
        type: 'system',
        subtype: 'init',
        session_id: 'sess-1',
        cwd: '/repo',
        model: 'sonnet',
      }),
    ]).toEqual([
      { type: 'system', sessionId: 'sess-1', cwd: '/repo', model: 'sonnet' },
    ]);
    expect([...translateEvent({ type: 'system', subtype: 'init', session_id: 'sess-1' })][0]).not.toHaveProperty('threadId');
  });

  it('translates assistant text, thinking, and tool_use blocks in order', () => {
    expect([
      ...translateEvent({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'hello' },
            { type: 'thinking', thinking: 'checking' },
            { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } },
          ],
        },
      }),
    ]).toEqual([
      { type: 'text', delta: 'hello' },
      { type: 'thinking', delta: 'checking' },
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } },
    ]);
  });

  it('translates user tool_result blocks including structured output and errors', () => {
    expect([
      ...translateEvent({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
            {
              type: 'tool_result',
              tool_use_id: 'tool-2',
              content: [{ type: 'text', text: 'bad' }],
              is_error: true,
            },
          ],
        },
      }),
    ]).toEqual([
      { type: 'tool_result', id: 'tool-1', output: 'ok', isError: false },
      {
        type: 'tool_result',
        id: 'tool-2',
        output: JSON.stringify([{ type: 'text', text: 'bad' }]),
        isError: true,
      },
    ]);
  });

  it('translates result usage before done', () => {
    expect([
      ...translateEvent({
        type: 'result',
        session_id: 'sess-2',
        usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5 },
        total_cost_usd: 0.1234,
      }),
    ]).toEqual([
      { type: 'usage', inputTokens: 12, outputTokens: 34, cachedInputTokens: 5, costUsd: 0.1234 },
      { type: 'done', sessionId: 'sess-2', terminationReason: 'normal' },
    ]);
    expect([...translateEvent({ type: 'result', session_id: 'sess-2' })][0]).not.toHaveProperty('threadId');
  });

  it('maps a successful result to final_text before usage and done', () => {
    expect([
      ...translateEvent({
        type: 'result',
        subtype: 'success',
        result: '第一段原文\n\n第二段原文',
        session_id: 'sess-final',
        usage: { input_tokens: 1, output_tokens: 2 },
      }),
    ]).toEqual([
      { type: 'final_text', content: '第一段原文\n\n第二段原文' },
      { type: 'usage', inputTokens: 1, outputTokens: 2 },
      { type: 'done', sessionId: 'sess-final', terminationReason: 'normal' },
    ]);
  });

  it('does not map blank, missing, or errored result text', () => {
    const resultEvents = [
      { type: 'result', subtype: 'success', result: '   \n\t' },
      { type: 'result', subtype: 'success', is_error: true, result: 'should not send' },
      { type: 'result', subtype: 'error', result: 'should not send' },
      { type: 'result', subtype: 'success' },
    ];

    for (const raw of resultEvents) {
      expect([...translateEvent(raw)].filter((event) => event.type === 'final_text')).toEqual([]);
    }
  });

  it('ignores unknown, empty, and incomplete raw events', () => {
    expect([...translateEvent(null)]).toEqual([]);
    expect([...translateEvent({ type: 'assistant', message: { content: [{ type: 'text', text: '' }] } })]).toEqual([]);
    expect([...translateEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' }] } })]).toEqual([]);
    expect([...translateEvent({ type: 'system', subtype: 'other' })]).toEqual([]);
  });
});

describe('Claude stream-json reader behavior', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it('skips non-JSON stdout lines and reports non-zero stderr detail without redacting visible paths', async () => {
    const stderr = 'fatal stderr at /Users/example/work/repo/file.ts';
    const binary = await createFakeBinary([
      'not json',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'kept' }] } }),
    ], 7, stderr);
    cleanup = binary.cleanup;

    const run = new ClaudeAdapter({ binary: binary.path }).run({
      runId: 'run-reader',
      prompt: 'hi',
      cwd: tmpdir(),
    });
    const events = await collect(run.events);

    expect(events).toEqual([
      { type: 'text', delta: 'kept' },
      {
        type: 'error',
        message: `claude exited with code 7: ${stderr}`,
        terminationReason: 'failed',
      },
    ]);
  });

  it('delivers the raw successful result through the real adapter', async () => {
    const binary = await createFakeBinary([
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'assistant process' }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        result: '第一段答案\n第二段答案',
        session_id: 'sess-real-adapter',
        usage: { input_tokens: 7, output_tokens: 8 },
      }),
    ], 0, '');
    cleanup = binary.cleanup;

    const run = new ClaudeAdapter({ binary: binary.path }).run({
      runId: 'run-real-adapter',
      prompt: 'hi',
      cwd: tmpdir(),
    });
    const events = await collect(run.events);

    expect(events).toEqual([
      { type: 'text', delta: 'assistant process' },
      { type: 'final_text', content: '第一段答案\n第二段答案' },
      { type: 'usage', inputTokens: 7, outputTokens: 8 },
      { type: 'done', sessionId: 'sess-real-adapter', terminationReason: 'normal' },
    ]);
  });

  it('tracks last assistant context tokens instead of cumulative result usage across tool calls', () => {
    const state = createClaudeStreamState();
    // 模拟 3 次工具调用：每次上下文约 28K -> 30K -> 32K，而 result.usage 累计 94K
    const messages = [
      {
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }],
          usage: { input_tokens: 1_000, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 25_000, output_tokens: 50 },
        },
      },
      {
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }],
          usage: { input_tokens: 1_200, cache_creation_input_tokens: 1_800, cache_read_input_tokens: 27_000, output_tokens: 80 },
        },
      },
      {
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-20250514',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 1_500, cache_creation_input_tokens: 500, cache_read_input_tokens: 30_000, output_tokens: 120 },
        },
      },
    ];
    for (const msg of messages) {
      [...translateEvent(msg, state)];
    }
    const resultEvents = [
      ...translateEvent(
        {
          type: 'result',
          session_id: 'sess-multi',
          usage: { input_tokens: 3_700, cache_creation_input_tokens: 4_300, cache_read_input_tokens: 86_000, output_tokens: 250 },
          modelUsage: {
            'claude-sonnet-4-20250514': { contextWindow: 200_000 },
          },
          total_cost_usd: 0.42,
        },
        state,
      ),
    ];
    expect(resultEvents[0]).toEqual({
      type: 'usage',
      inputTokens: 3_700,
      cacheCreationInputTokens: 4_300,
      cachedInputTokens: 86_000,
      outputTokens: 250,
      lastRequestContextTokens: 32_000,
      contextWindowTokens: 200_000,
      costUsd: 0.42,
    });
  });

  it('keeps lastRequestContextTokens without contextWindowTokens when modelUsage is absent', () => {
    const state = createClaudeStreamState();
    [...translateEvent({
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 20_000, cache_read_input_tokens: 12_000, output_tokens: 10 },
      },
    }, state)];
    const resultEvents = [
      ...translateEvent({
        type: 'result',
        session_id: 'sess-proxy',
        usage: { input_tokens: 20_000, cache_read_input_tokens: 12_000, output_tokens: 10 },
      }, state),
    ];
    expect(resultEvents[0]).toEqual({
      type: 'usage',
      inputTokens: 20_000,
      cachedInputTokens: 12_000,
      outputTokens: 10,
      lastRequestContextTokens: 32_000,
    });
    expect(resultEvents[0]).not.toHaveProperty('contextWindowTokens');
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function createFakeBinary(lines: string[], exitCode: number, stderr: string): Promise<{
  path: string;
  cleanup(): Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-stream-json-test-'));
  const path = join(dir, 'fake-claude.mjs');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      `const lines = ${JSON.stringify(lines)};`,
      'for (const line of lines) console.log(line);',
      `process.stderr.write(${JSON.stringify(stderr)});`,
      `process.exit(${exitCode});`,
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return {
    path,
    cleanup: async () => {
      const { rm } = await import('node:fs/promises');
      await rm(dir, { recursive: true, force: true });
    },
  };
}
