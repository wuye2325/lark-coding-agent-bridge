import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntigravitySubagentTracker,
  IncrementalLineReader,
  extractSubagentDispatch,
} from '../../../src/agent/antigravity/subagent-tracker';
import type { AgentEvent } from '../../../src/agent/types';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-subagent-tracker-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extractSubagentDispatch', () => {
  it('parses agy invoke_subagent receipt with text prefix and file:// logAbsoluteUri', () => {
    const dir = makeDir();
    const logPath = join(dir, 'transcript.jsonl');
    const rawOutput = [
      '已派发子代理（以下为派发回执，子代理仍在运行）：',
      'Created the following subagent:',
      JSON.stringify({
        conversationId: 'sub-abc-123',
        logAbsoluteUri: pathToFileURL(logPath).href,
      }),
    ].join('\n');

    const dispatch = extractSubagentDispatch(
      { Role: '"Codebase Researcher"', TypeName: 'research' },
      rawOutput,
    );

    expect(dispatch).toEqual({
      conversationId: 'sub-abc-123',
      logPath,
      role: 'Codebase Researcher',
    });
  });

  it('derives transcript path from data dir when logAbsoluteUri is omitted', () => {
    const dir = makeDir();
    const dispatch = extractSubagentDispatch(
      { TypeName: 'research' },
      JSON.stringify({ conversationId: 'cid-42' }),
      { ANTIGRAVITY_APP_DATA_DIR: dir },
    );

    expect(dispatch).toEqual({
      conversationId: 'cid-42',
      logPath: join(dir, 'brain', 'cid-42', '.system_generated', 'logs', 'transcript.jsonl'),
      role: 'research',
    });
  });
});

describe('IncrementalLineReader (PM-463)', () => {
  it('reads only newly appended bytes and preserves partial trailing lines', async () => {
    const dir = makeDir();
    const file = join(dir, 'a.jsonl');
    const reader = new IncrementalLineReader({ maxEntries: 4 });

    writeFileSync(file, '{"n":1}\n{"n":2');
    expect(await reader.readNewLines(file)).toEqual(['{"n":1}']);

    appendFileSync(file, '}\n{"n":3}\n');
    expect(await reader.readNewLines(file)).toEqual(['{"n":2}', '{"n":3}']);

    expect(await reader.readNewLines(file)).toEqual([]);
  });

  it('resets offset on file truncation and removes only the deleted file entry', async () => {
    const dir = makeDir();
    const f1 = join(dir, 'f1.jsonl');
    const f2 = join(dir, 'f2.jsonl');
    const reader = new IncrementalLineReader({ maxEntries: 4 });

    writeFileSync(f1, '{"a":1}\n{"a":2}\n');
    writeFileSync(f2, '{"b":1}\n');
    expect(await reader.readNewLines(f1)).toHaveLength(2);
    expect(await reader.readNewLines(f2)).toHaveLength(1);

    // Truncate f1 to shorter content.
    writeFileSync(f1, '{"a":9}\n');
    expect(await reader.readNewLines(f1)).toEqual(['{"a":9}']);

    // Delete f1; f2 offset stays intact.
    unlinkSync(f1);
    expect(await reader.readNewLines(f1)).toEqual([]);
    expect(reader.size).toBe(1);
    expect(await reader.readNewLines(f2)).toEqual([]);
  });

  it('evicts only the least recently used entry instead of clearing all offsets', async () => {
    const dir = makeDir();
    const files = [0, 1, 2, 3].map((i) => {
      const p = join(dir, `log-${i}.jsonl`);
      writeFileSync(p, `{"i":${i}}\n`);
      return p;
    });
    const reader = new IncrementalLineReader({ maxEntries: 3 });

    expect(await reader.readNewLines(files[0]!)).toEqual(['{"i":0}']);
    expect(await reader.readNewLines(files[1]!)).toEqual(['{"i":1}']);
    expect(await reader.readNewLines(files[2]!)).toEqual(['{"i":2}']);

    // Touch files[0] so files[1] becomes the least recently used.
    expect(await reader.readNewLines(files[0]!)).toEqual([]);

    // Adding files[3] must evict only files[1], preserving offsets for 0 and 2.
    expect(await reader.readNewLines(files[3]!)).toEqual(['{"i":3}']);
    expect(reader.size).toBe(3);

    expect(await reader.readNewLines(files[0]!)).toEqual([]);
    expect(await reader.readNewLines(files[2]!)).toEqual([]);
    expect(await reader.readNewLines(files[3]!)).toEqual([]);
    // Evicted entry re-reads from start.
    expect(await reader.readNewLines(files[1]!)).toEqual(['{"i":1}']);
  });
});

describe('AntigravitySubagentTracker', () => {
  it('emits prefixed tool events, skips thinking, collects writtenFiles, and stops on completion', async () => {
    const dir = makeDir();
    const logPath = join(dir, 'transcript.jsonl');
    const events: AgentEvent[] = [];
    const tracker = new AntigravitySubagentTracker((e) => events.push(e));

    writeFileSync(
      logPath,
      [
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'boot' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          thinking: 'VERY LONG PRIVATE SUBAGENT THINKING',
          tool_calls: [
            { name: 'read_file', args: { Path: '"/repo/a.ts"' } },
            { name: 'write_file', args: { Path: '"/repo/out.ts"', Content: 'hi' } },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'file content' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Created file.' }),
      ].join('\n') + '\n',
    );

    const registered = tracker.registerDispatch(
      { Role: 'Spec Reviewer' },
      JSON.stringify({ conversationId: 'sub-1', logAbsoluteUri: pathToFileURL(logPath).href }),
    );
    expect(registered).toBe(true);
    expect(tracker.hasActive()).toBe(true);

    // Duplicate registration is idempotent.
    expect(
      tracker.registerDispatch(
        { Role: 'Spec Reviewer' },
        JSON.stringify({ conversationId: 'sub-1', logAbsoluteUri: pathToFileURL(logPath).href }),
      ),
    ).toBe(false);

    await tracker.poll();

    expect(events.some((e) => e.type === 'thinking')).toBe(false);
    expect(events).toEqual([
      {
        type: 'tool_use',
        id: 'subagent:sub-1:1:0',
        name: '[子代理·Spec Reviewer] read_file',
        input: { Path: '/repo/a.ts' },
      },
      {
        type: 'tool_use',
        id: 'subagent:sub-1:1:1',
        name: '[子代理·Spec Reviewer] write_file',
        input: { Path: '/repo/out.ts', Content: 'hi' },
      },
      {
        type: 'tool_result',
        id: 'subagent:sub-1:1:0',
        output: 'file content',
        isError: false,
      },
      {
        type: 'tool_result',
        id: 'subagent:sub-1:1:1',
        output: 'Created file.',
        isError: false,
        writtenFiles: ['/repo/out.ts'],
      },
    ]);

    // Append final planner response -> marks subagent done.
    appendFileSync(
      logPath,
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        content: '已完成审查并汇报。',
      }) + '\n',
    );

    await tracker.poll();
    expect(tracker.hasActive()).toBe(false);
  });

  it('stops tracking immediately once send_message succeeds with no pending tools', async () => {
    const dir = makeDir();
    const logPath = join(dir, 'send-msg.jsonl');
    const events: AgentEvent[] = [];
    const tracker = new AntigravitySubagentTracker((e) => events.push(e));

    writeFileSync(
      logPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'send_message', args: { Recipient: '"parent"', Message: '"done"' } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Message sent.' }),
      ].join('\n') + '\n',
    );

    tracker.registerDispatch(
      { Role: 'Reporter' },
      JSON.stringify({ conversationId: 'sub-msg', logAbsoluteUri: pathToFileURL(logPath).href }),
    );
    await tracker.poll();
    expect(tracker.hasActive()).toBe(false);
  });

  it('discovers subagent from parent transcript when ACP rawOutput is empty and skips history', async () => {
    const dataDir = makeDir();
    const parentId = 'parent-1';
    const oldSubId = 'old-sub-1';
    const newSubId = 'new-sub-2';
    const parentLog = join(dataDir, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl');
    const oldSubLog = join(dataDir, 'brain', oldSubId, '.system_generated', 'logs', 'transcript.jsonl');
    const newSubLog = join(dataDir, 'brain', newSubId, '.system_generated', 'logs', 'transcript.jsonl');

    const { mkdirSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    for (const p of [parentLog, oldSubLog, newSubLog]) {
      mkdirSync(dirname(p), { recursive: true });
    }

    // Prior turn already recorded an old subagent that must NOT be replayed.
    writeFileSync(
      parentLog,
      JSON.stringify({
        step_index: 10,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: oldSubId,
          logAbsoluteUri: pathToFileURL(oldSubLog).href,
        })}`,
      }) + '\n',
    );
    writeFileSync(
      oldSubLog,
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'write_file', args: { Path: '"/tmp/old-should-skip.txt"' } }],
      }) + '\n',
    );

    const events: AgentEvent[] = [];
    const tracker = new AntigravitySubagentTracker((e) => events.push(e), {
      env: { ANTIGRAVITY_APP_DATA_DIR: dataDir },
    });

    await tracker.attachParentSession(parentId);
    // Real agy 1.6.4 sends empty rawOutput on ACP tool_call_update.
    expect(tracker.registerDispatch({ Role: 'Smoke Test Writer' }, '')).toBe(true);
    expect(tracker.hasActive()).toBe(true);

    // Parent transcript receives the new subagent receipt; child writes a file.
    appendFileSync(
      parentLog,
      JSON.stringify({
        step_index: 67,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n${JSON.stringify({
          conversationId: newSubId,
          logAbsoluteUri: pathToFileURL(newSubLog).href,
        })}`,
      }) + '\n',
    );
    writeFileSync(
      newSubLog,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'write_file', args: { Path: '"/tmp/agy-subagent-smoke.txt"', Content: '"subagent ok\\n"' } }],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created file.' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'done' }),
      ].join('\n') + '\n',
    );

    await tracker.poll();

    expect(events).toEqual([
      {
        type: 'tool_use',
        id: `subagent:${newSubId}:1:0`,
        name: '[子代理·Smoke Test Writer] write_file',
        input: { Path: '/tmp/agy-subagent-smoke.txt', Content: 'subagent ok' },
      },
      {
        type: 'tool_result',
        id: `subagent:${newSubId}:1:0`,
        output: 'Created file.',
        isError: false,
        writtenFiles: ['/tmp/agy-subagent-smoke.txt'],
      },
    ]);
    expect(tracker.hasActive()).toBe(false);
  });
});
