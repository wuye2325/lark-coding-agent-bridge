import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return {
    ...actual,
    spawnProcess: spawnMock.spawnProcess,
    spawnProcessTree: spawnMock.spawnProcess,
  };
});

import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { CodexAdapter } from '../../../src/agent/codex/adapter';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    // The prompt goes via stdin, never argv (cmd.exe would mangle it on Windows).
    expect(await readFirstUserMessageText(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await readFirstUserMessageText(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(buildBridgeSystemPrompt(undefined));
  });

  function systemPromptFileContent(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return readFileSync(args[flagIndex + 1] as string, 'utf8');
  }
});

describe('CodexAdapter system prompt wiring', () => {
  function codexAdapter(): CodexAdapter {
    return new CodexAdapter({
      binary: '/usr/local/bin/codex',
      profileStateDir: '/tmp/codex-profile',
    });
  }

  function wireHandshake(child: FakeChild): Promise<string> {
    return new Promise<string>((resolve) => {
      let buf = '';
      child.stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as {
              id?: number;
              method?: string;
              params?: { input?: Array<{ type?: string; text?: string }> };
            };
            if (msg.method === 'initialize') {
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: { thread: { id: 't1' } } })}\n`);
            } else if (msg.method === 'turn/start') {
              resolve(msg.params?.input?.[0]?.text ?? '');
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: { turn: { id: 'turn1' } } })}\n`);
              child.stdout.write(`${JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn1', status: 'completed' } } })}\n`);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
  }

  it('prefixes turn/start text with the identity-aware bridge system prompt after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const firstTurnText = wireHandshake(child);
    const adapter = codexAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await firstTurnText).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const firstTurnText = wireHandshake(child);
    const adapter = codexAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await firstTurnText).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });

  it('skips bridge system prompt prefix on thread/resume when systemPromptHash matches, and re-sends on mismatch or missing hash', async () => {
    const identity = { openId: 'ou_bot_self', name: 'Bridge' };
    const hash = createHash('sha256').update(buildBridgeSystemPrompt(identity)).digest('hex');

    const childMatch = fakeChild();
    spawnMock.spawnProcess.mockReturnValueOnce(childMatch);
    const matchText = wireHandshake(childMatch);
    const adapter = codexAdapter();
    adapter.setBotIdentity(identity);
    const matchRun = adapter.run({
      runId: 'r-match',
      prompt: 'follow up',
      cwd: '/tmp',
      threadId: 't1',
      lastSystemPromptHash: hash,
    });
    expect(await matchText).toBe('follow up');
    let matchSystemHash: string | undefined;
    for await (const ev of matchRun.events) {
      if (ev.type === 'system') matchSystemHash = ev.systemPromptHash;
    }
    expect(matchSystemHash).toBe(hash);

    const childMismatch = fakeChild();
    spawnMock.spawnProcess.mockReturnValueOnce(childMismatch);
    const mismatchText = wireHandshake(childMismatch);
    adapter.run({
      runId: 'r-mismatch',
      prompt: 'follow up',
      cwd: '/tmp',
      threadId: 't1',
      lastSystemPromptHash: 'outdated-hash',
    });
    expect(await mismatchText).toBe(prefixBridgeSystemPrompt('follow up', identity));

    const childMissing = fakeChild();
    spawnMock.spawnProcess.mockReturnValueOnce(childMissing);
    const missingText = wireHandshake(childMissing);
    adapter.run({
      runId: 'r-missing',
      prompt: 'follow up',
      cwd: '/tmp',
      threadId: 't1',
    });
    expect(await missingText).toBe(prefixBridgeSystemPrompt('follow up', identity));
  });
});

async function readFirstUserMessageText(stream: PassThrough): Promise<string> {
  const firstLine = await new Promise<string>((resolve) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        stream.off('data', onData);
        resolve(buf.slice(0, nl));
      }
    };
    stream.on('data', onData);
  });
  const parsed = JSON.parse(firstLine) as {
    type?: string;
    message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
  };
  expect(parsed.type).toBe('user');
  expect(parsed.message?.role).toBe('user');
  return parsed.message?.content?.[0]?.text ?? '';
}
