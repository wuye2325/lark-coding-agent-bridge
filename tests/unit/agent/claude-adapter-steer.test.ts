import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter.js';
import type { AgentEvent } from '../../../src/agent/types.js';

describe('ClaudeAdapter native steer', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })),
    );
  });

  it('injects steer user messages over open stream-json stdin and latches finished on terminal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-steer-'));
    cleanup.push(dir);
    const receivedPath = join(dir, 'received.json');
    const binary = join(dir, 'fake-claude-steer.mjs');

    await writeFile(
      binary,
      [
        '#!/usr/bin/env node',
        'import { writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        'const messages = [];',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const parsed = JSON.parse(line);',
        '  messages.push(parsed.message?.content?.[0]?.text ?? "");',
        '  if (messages.length === 1) {',
        '    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-steer" }));',
        '  } else if (messages.length === 2) {',
        `    writeFileSync(${JSON.stringify(receivedPath)}, JSON.stringify(messages));`,
        '    console.log(JSON.stringify({ type: "result", subtype: "success", result: "steered-ok", session_id: "sess-steer" }));',
        '  }',
        '});',
        'rl.on("close", () => process.exit(0));',
      ].join('\n'),
      'utf8',
    );
    await chmod(binary, 0o755);

    const run = new ClaudeAdapter({ binary }).run({
      runId: 'run-steer',
      prompt: 'first turn prompt',
      cwd: dir,
    });

    const collected: AgentEvent[] = [];
    for await (const evt of run.events) {
      collected.push(evt);
      if (evt.type === 'system') {
        expect(run.steer?.('mid-turn steer instruction')).toBe(true);
      }
    }

    // After terminal event, stdin is ended and finished latch rejects further steers.
    expect(run.steer?.('too late')).toBe(false);
    expect(await run.waitForExit(2000)).toBe(true);
    expect(collected.map((e) => e.type)).toEqual(['system', 'final_text', 'done']);
    expect(JSON.parse(await readFile(receivedPath, 'utf8'))).toEqual([
      'first turn prompt',
      'mid-turn steer instruction',
    ]);
  });

  it('rejects steer immediately after stop() is called', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-steer-stop-'));
    cleanup.push(dir);
    const binary = join(dir, 'fake-claude-hang.mjs');
    await writeFile(
      binary,
      [
        '#!/usr/bin/env node',
        'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-hang" }));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    await chmod(binary, 0o755);

    const run = new ClaudeAdapter({ binary }).run({
      runId: 'run-stop',
      prompt: 'start',
      cwd: dir,
      stopGraceMs: 200,
    });

    await run.stop();
    expect(run.steer?.('after stop')).toBe(false);
  });

  it('rejects steer as soon as result line arrives on stdout, before events are consumed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-steer-race-'));
    cleanup.push(dir);
    const binary = join(dir, 'fake-claude-result.mjs');
    await writeFile(
      binary,
      [
        '#!/usr/bin/env node',
        'import { createInterface } from "node:readline";',
        'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.once("line", () => {',
        '  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-race" }));',
        '  console.log(JSON.stringify({ type: "result", subtype: "success", result: "fast-done", session_id: "sess-race" }));',
        '});',
        'rl.on("close", () => process.exit(0));',
      ].join('\n'),
      'utf8',
    );
    await chmod(binary, 0o755);

    const run = new ClaudeAdapter({ binary }).run({
      runId: 'run-race',
      prompt: 'first prompt',
      cwd: dir,
    });

    // Do NOT iterate run.events yet — wait for fake claude to emit result and exit
    // (stdin is ended eagerly when the result line lands on stdout).
    expect(await run.waitForExit(2000)).toBe(true);
    expect(run.steer?.('late steer before consumer iterates')).toBe(false);

    const collected: AgentEvent[] = [];
    for await (const evt of run.events) {
      collected.push(evt);
    }
    expect(collected.map((e) => e.type)).toEqual(['system', 'final_text', 'done']);
  });
});
