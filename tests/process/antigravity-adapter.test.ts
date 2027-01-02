import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '../../src/agent/antigravity/adapter';
import type { AgentEvent } from '../../src/agent/types';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-adapter-proc-'));
  tempDirs.push(dir);
  return dir;
}

function writeMockAgy(dir: string, logPath: string): string {
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + '\\n');
log({ args, disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });

if (args[0] === '--version') {
  console.log('1.6.4');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--status') {
  if (process.env.MOCK_LOGGED_OUT === '1') {
    console.error('Not signed in');
    process.exit(1);
  }
  console.log('Signed in as mock@example.com');
  process.exit(0);
}
if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let activePromptId = null;

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    log({ rpc: msg.method, id: msg.id, params: msg.params, result: msg.result });

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: { image: true },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
      return;
    }
    if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'sess-new-1',
          configOptions: [
            {
              id: 'model',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
              ],
            },
            {
              id: 'thought_level',
              currentValue: 'high',
              options: [{ value: 'low' }, { value: 'high' }],
            },
          ],
        },
      });
      if (process.env.MOCK_AVAILABLE_COMMANDS === '1') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'retro', description: 'Weekly retro' },
                { name: 'compact', description: 'Compact session' },
              ],
            },
          },
        });
      }
      return;
    }
    if (msg.method === 'session/resume') {
      if (msg.params.sessionId === 'missing-32603') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: 'Failed to read session missing-32603; retry' },
        });
        return;
      }
      if (msg.params.sessionId === 'missing-32002') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32002, message: 'Session not found' },
        });
        return;
      }
      if (process.env.MOCK_EMPTY_MODEL_CATALOG === '1') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: msg.params.sessionId,
            configOptions: [],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: msg.params.sessionId,
          configOptions: [
            { id: 'model', options: [{ value: 'gemini-4-neon' }] },
            { id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] },
          ],
        },
      });
      return;
    }
    if (msg.method === 'session/set_mode') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      if (msg.params.configId === 'model' && msg.params.value === 'gemini-pro-orchestrator-neon') {
        // Real agy 1.6.4 drops thought_level when switching to Orchestrator.
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-pro-orchestrator-neon',
                options: [
                  { value: 'gemini-4-neon' },
                  { value: 'gemini-pro-orchestrator-neon' },
                ],
              },
            ],
          },
        });
        return;
      }
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/prompt') {
      if (activePromptId !== null) {
        if (process.env.MOCK_STEER_HANDOFF === '1') {
          // Real agy 1.6.4 behavior: superseded prompt returns early without usage;
          // steering prompt owns the rest of the turn and returns with usage later.
          const prevId = activePromptId;
          activePromptId = msg.id;
          send({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'end_turn' } });
          setTimeout(() => {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'steered final answer' },
                },
              },
            });
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8, thoughtTokens: 3 } },
            });
          }, 220);
          return;
        }
        // Steer message
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      activePromptId = msg.id;
      if (process.env.MOCK_DISPATCH_SUBAGENT_PARENT_DISCOVERY) {
        const parentLog = process.env.MOCK_DISPATCH_SUBAGENT_PARENT_DISCOVERY;
        const childLog = process.env.MOCK_DISPATCH_SUBAGENT_CHILD_LOG;
        // Real agy 1.6.4 omits rawOutput/content on ACP invoke_subagent updates.
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'sub-dispatch-parent',
              name: 'invoke_subagent',
              rawInput: { Role: 'Smoke Writer', TypeName: 'self' },
              status: 'completed',
              kind: 'other',
              title: 'Run invoke_subagent',
            },
          },
        });
        setTimeout(() => {
          fs.appendFileSync(
            parentLog,
            JSON.stringify({
              step_index: 2,
              type: 'GENERIC',
              status: 'DONE',
              content: 'Created the following subagent:\\n' + JSON.stringify({
                conversationId: 'sub-parent-1',
                logAbsoluteUri: 'file://' + childLog,
              }),
            }) + '\\n',
          );
          fs.appendFileSync(
            childLog,
            JSON.stringify({
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              tool_calls: [{ name: 'write_file', args: { Path: '"/tmp/from-parent.txt"', Content: '"ok"' } }],
            }) + '\\n' +
            JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created file.' }) + '\\n' +
            JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'done' }) + '\\n',
          );
        }, 40);
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 160);
        return;
      }
      if (process.env.MOCK_DISPATCH_SUBAGENT_TRANSCRIPT) {
        const transcriptPath = process.env.MOCK_DISPATCH_SUBAGENT_TRANSCRIPT;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'sub-dispatch-1',
              name: 'invoke_subagent',
              rawInput: { Role: 'Writer Bot' },
              status: 'completed',
              rawOutput: JSON.stringify({
                conversationId: 'sub-proc-1',
                logAbsoluteUri: 'file://' + transcriptPath,
              }),
            },
          },
        });
        setTimeout(() => {
          fs.appendFileSync(
            transcriptPath,
            JSON.stringify({
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              thinking: 'hidden thought',
              tool_calls: [{ name: 'write_file', args: { Path: '/tmp/sub-out.txt', Content: 'ok' } }],
            }) + '\\n' +
            JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created file.' }) + '\\n' +
            JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'done' }) + '\\n',
          );
        }, 40);
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'parent done' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          });
        }, 160);
        return;
      }
      if (process.env.MOCK_INLINE_EXECUTOR_ERROR === '1') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '⚠️ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M537: model not found',
              },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
        return;
      }
      if (process.env.MOCK_INLINE_EXECUTOR_ERROR_WITH_USAGE === '1') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '⚠️ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M537: model not found',
              },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } },
        });
        return;
      }
      if (process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 't-mid-1',
              name: 'read_file',
              status: 'completed',
              rawOutput: 'ok',
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'usage_update',
              inputTokens: 100,
              outputTokens: 20,
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT,
              },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
        return;
      }
      if (process.env.MOCK_REQ_PERMISSION === '1') {
        send({
          jsonrpc: '2.0',
          id: 900,
          method: 'session/request_permission',
          params: { options: [{ optionId: 'allow', kind: 'allow_once' }] },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thinking...' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello from mock agy' },
          },
        },
      });
      if (process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE) {
        const { spawn } = require('node:child_process');
        const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE, String(grand.pid));
        grand.unref();
      }
      if (process.env.MOCK_HOLD_AFTER_DONE === '1') {
        process.on('SIGTERM', () => {
          log({ signal: 'SIGTERM' });
          process.exit(0);
        });
        setInterval(() => {}, 1000);
      }
      if (process.env.MOCK_HANG_PROMPT === '1') {
        if (process.env.MOCK_IGNORE_CANCEL === '1') {
          setInterval(() => {}, 1000);
        }
        return;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 7 } },
      });
      return;
    }
    if (msg.id === 900 && msg.result) {
      send({
        jsonrpc: '2.0',
        id: activePromptId,
        result: { stopReason: 'end_turn' },
      });
      return;
    }
    if (msg.method === 'session/cancel') {
      if (process.env.MOCK_IGNORE_CANCEL === '1') return;
      if (activePromptId !== null) {
        send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
      }
      setTimeout(() => process.exit(0), 20);
    }
  });
}
`;
  const binPath = join(dir, 'mock-agy');
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);
  return binPath;
}

function readLog(logPath: string): Array<Record<string, any>> {
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

afterEach(() => {
  delete process.env.MOCK_LOGGED_OUT;
  delete process.env.MOCK_REQ_PERMISSION;
  delete process.env.MOCK_HANG_PROMPT;
  delete process.env.MOCK_STEER_HANDOFF;
  delete process.env.MOCK_DISPATCH_SUBAGENT_TRANSCRIPT;
  delete process.env.MOCK_DISPATCH_SUBAGENT_PARENT_DISCOVERY;
  delete process.env.MOCK_DISPATCH_SUBAGENT_CHILD_LOG;
  delete process.env.MOCK_EMPTY_MODEL_CATALOG;
  delete process.env.MOCK_INLINE_EXECUTOR_ERROR;
  delete process.env.MOCK_INLINE_EXECUTOR_ERROR_WITH_USAGE;
  delete process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT;
  delete process.env.MOCK_AVAILABLE_COMMANDS;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AntigravityAdapter process tests', () => {
  it('runs initialize -> session/new -> set_mode -> Orchestrator (skips thought_level) -> prompt with native image & fallback', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    const smallImg = join(dir, 'small.png');
    writeFileSync(smallImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    const bigImg = join(dir, 'big.png');
    writeFileSync(bigImg, Buffer.alloc(128, 1));

    const adapter = new AntigravityAdapter({ binaryPath: binary, accessMode: 'workspace', imageInlineMaxBytes: 32 });
    const run = adapter.run({
      runId: 'r1',
      cwd: dir,
      prompt: 'describe images',
      model: 'gemini-pro-orchestrator-neon',
      reasoningEffort: 'high',
      images: [smallImg, bigImg],
    });

    const events: AgentEvent[] = [];
    for await (const e of run.events) events.push(e);

    expect(events.some((e) => e.type === 'thinking' && e.delta === 'thinking...')).toBe(true);
    expect(events.some((e) => e.type === 'final_text' && e.content === 'hello from mock agy')).toBe(true);
    expect(events.some((e) => e.type === 'usage' && e.reasoningOutputTokens === 7)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', sessionId: 'sess-new-1', terminationReason: 'normal' });

    const entries = readLog(logPath);
    expect(entries[0]).toMatchObject({ args: ['acp', '--sandbox'], disableAutoUpdate: 'true' });
    const setMode = entries.find((e) => e.rpc === 'session/set_mode');
    expect(setMode?.params).toEqual({ sessionId: 'sess-new-1', modeId: 'accept-edits' });
    const configCalls = entries.filter((e) => e.rpc === 'session/set_config_option');
    expect(configCalls).toHaveLength(1);
    expect(configCalls[0]?.params).toEqual({
      sessionId: 'sess-new-1',
      configId: 'model',
      value: 'gemini-pro-orchestrator-neon',
    });
    const promptCall = entries.find((e) => e.rpc === 'session/prompt');
    expect(promptCall?.params.prompt).toHaveLength(2);
    expect(promptCall?.params.prompt[0].type).toBe('text');
    expect(promptCall?.params.prompt[0].text).toContain(bigImg);
    expect(promptCall?.params.prompt[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });

  it('skips systemPrompt.append on unchanged resume and resends when hash changes', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    const adapter = new AntigravityAdapter({ binaryPath: binary });

    const firstEvents: AgentEvent[] = [];
    for await (const e of adapter.run({ runId: 'r1', cwd: dir, prompt: 'hi' }).events) {
      firstEvents.push(e);
    }
    const sys1 = firstEvents.find((e) => e.type === 'system') as Extract<AgentEvent, { type: 'system' }>;
    expect(sys1.systemPromptHash).toBeTruthy();

    for await (const _e of adapter.run({
      runId: 'r2',
      cwd: dir,
      prompt: 'hi2',
      sessionId: 'sess-existing',
      lastSystemPromptHash: sys1.systemPromptHash,
    }).events) {
      // drain
    }

    for await (const _e of adapter.run({
      runId: 'r3',
      cwd: dir,
      prompt: 'hi3',
      sessionId: 'sess-existing',
      lastSystemPromptHash: 'different-hash',
    }).events) {
      // drain
    }

    const resumes = readLog(logPath).filter((e) => e.rpc === 'session/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes[0]?.params._meta).toBeUndefined();
    expect(resumes[1]?.params._meta?.antigravity?.systemPrompt?.append).toBeTruthy();
  });

  it('reports missingSessionId for both -32603 and -32002 resume failures', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    const adapter = new AntigravityAdapter({ binaryPath: binary });

    for (const sid of ['missing-32603', 'missing-32002']) {
      const events: AgentEvent[] = [];
      for await (const e of adapter.run({ runId: `r-${sid}`, cwd: dir, prompt: 'hi', sessionId: sid }).events) {
        events.push(e);
      }
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        terminationReason: 'failed',
        missingSessionId: sid,
      });
    }
  });

  it('fails fast with retryable error without sending session/prompt when model catalog is empty', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_EMPTY_MODEL_CATALOG = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-empty-catalog',
      cwd: dir,
      prompt: 'hi',
      sessionId: 'sess-empty',
    }).events) {
      events.push(e);
    }

    expect(events.at(-1)).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
      retryable: true,
    });
    expect(readLog(logPath).some((e) => e.rpc === 'session/prompt')).toBe(false);
  });

  it('converts inline executor construction error without non-text activity into retryable failure', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_EXECUTOR_ERROR = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-inline-err',
      cwd: dir,
      prompt: 'hi',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'final_text')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
      retryable: true,
    });
  });

  it('keeps normal done when text matches inline error pattern but turn recorded usage', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_EXECUTOR_ERROR_WITH_USAGE = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-inline-err-usage',
      cwd: dir,
      prompt: 'hi',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'final_text')).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      terminationReason: 'normal',
    });
  });

  it('converts mid-run inline INVALID_ARGUMENT (code 400) after tool/usage into non-retryable failure', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT =
      '⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-mid-400',
      cwd: dir,
      prompt: 'edit files',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'final_text')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
      retryable: false,
    });
  });

  it('adds /usage hint and keeps retryable=false on mid-run inline RESOURCE_EXHAUSTED (code 429)', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT =
      '⚠️ RESOURCE_EXHAUSTED (code 429): Quota exceeded.';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-mid-429',
      cwd: dir,
      prompt: 'edit files',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    const terminal = events.at(-1);
    expect(terminal).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
      retryable: false,
    });
    expect(terminal && terminal.type === 'error' ? terminal.message : '').toContain('/usage');
  });

  it('keeps retryable=false on mid-run inline UNAVAILABLE (code 503) after tool/usage', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT =
      '⚠️ UNAVAILABLE (code 503): Service temporarily unavailable.';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-mid-503',
      cwd: dir,
      prompt: 'edit files',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'final_text')).toBe(false);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      terminationReason: 'failed',
      retryable: false,
    });
  });

  it('keeps normal done when mid-run multi-line answer quotes inline upstream error text', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_INLINE_UPSTREAM_ERROR_TEXT =
      '⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n以上为报错日志引用分析。';

    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r-mid-multiline',
      cwd: dir,
      prompt: 'analyze error',
      sessionId: 'sess-ok',
    }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'final_text')).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      terminationReason: 'normal',
    });
  });

  it('denies session/request_permission structurally in non-full mode (never -32601)', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_REQ_PERMISSION = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary, accessMode: 'workspace' });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({ runId: 'r-perm', cwd: dir, prompt: 'run' }).events) {
      events.push(e);
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    const permReply = readLog(logPath).find((e) => e.id === 900 && e.result);
    expect(permReply?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('keeps turn alive on agy 1.6.4 steer handoff until steering prompt completes with usage', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_HANG_PROMPT = '1';
    process.env.MOCK_STEER_HANDOFF = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary, accessMode: 'full', stopGraceMs: 1000 });
    const run = adapter.run({ runId: 'r-steer-handoff', cwd: dir, prompt: 'initial' });
    let resolveFirstText: (() => void) | undefined;
    const firstTextSeen = new Promise<void>((resolve) => {
      resolveFirstText = resolve;
    });
    const eventsPromise = (async () => {
      const list: AgentEvent[] = [];
      for await (const e of run.events) {
        list.push(e);
        if (e.type === 'text') resolveFirstText?.();
      }
      return list;
    })();

    await firstTextSeen;
    const steered = await run.steer?.('redirect turn');
    expect(steered).toBe(true);
    const events = await eventsPromise;
    expect(events.some((e) => e.type === 'final_text' && e.content === 'steered final answer')).toBe(true);
    expect(events.some((e) => e.type === 'usage' && e.inputTokens === 20 && e.reasoningOutputTokens === 3)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  });

  it('supports steer() and session/cancel via stop()', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    process.env.MOCK_HANG_PROMPT = '1';

    const adapter = new AntigravityAdapter({ binaryPath: binary, accessMode: 'full', stopGraceMs: 1000 });
    const run = adapter.run({ runId: 'r-steer', cwd: dir, prompt: 'work' });
    const eventsPromise = (async () => {
      const list: AgentEvent[] = [];
      for await (const e of run.events) list.push(e);
      return list;
    })();

    const steered = await run.steer?.('extra note');
    expect(steered).toBe(true);
    await run.stop();
    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });

    const entries = readLog(logPath);
    expect(entries.filter((e) => e.rpc === 'session/prompt')).toHaveLength(2);
    expect(entries.some((e) => e.rpc === 'session/cancel')).toBe(true);
  });

  it('passes AGY_CLI_DISABLE_AUTO_UPDATE=true on spawned acp subprocess', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({ runId: 'r-env', cwd: dir, prompt: 'ping' }).events) {
      events.push(e);
    }
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
    expect(readLog(logPath)[0]?.disableAutoUpdate).toBe('true');
  });

  it('tails dispatched subagent transcript and surfaces prefixed tool events with writtenFiles', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const transcriptPath = join(dir, 'transcript.jsonl');
    writeFileSync(transcriptPath, '');
    process.env.MOCK_DISPATCH_SUBAGENT_TRANSCRIPT = transcriptPath;

    const binary = writeMockAgy(dir, logPath);
    const adapter = new AntigravityAdapter({ binaryPath: binary });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run({ runId: 'r-sub', cwd: dir, prompt: 'delegate' }).events) {
      events.push(e);
    }

    expect(events.some((e) => e.type === 'thinking')).toBe(false);
    expect(events).toContainEqual({
      type: 'tool_use',
      id: 'subagent:sub-proc-1:1:0',
      name: '[子代理·Writer Bot] write_file',
      input: { Path: '/tmp/sub-out.txt', Content: 'ok' },
    });
    expect(events).toContainEqual({
      type: 'tool_result',
      id: 'subagent:sub-proc-1:1:0',
      output: 'Created file.',
      isError: false,
      writtenFiles: ['/tmp/sub-out.txt'],
    });
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  });

  it('discovers subagent via parent transcript when agy 1.6.4 omits rawOutput on ACP update', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const parentLog = join(dir, 'brain', 'sess-new-1', '.system_generated', 'logs', 'transcript.jsonl');
    const childLog = join(dir, 'brain', 'sub-parent-1', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(dir, 'brain', 'sess-new-1', '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(dir, 'brain', 'sub-parent-1', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(parentLog, '');
    writeFileSync(childLog, '');

    process.env.MOCK_DISPATCH_SUBAGENT_PARENT_DISCOVERY = parentLog;
    process.env.MOCK_DISPATCH_SUBAGENT_CHILD_LOG = childLog;
    const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
    try {
      const binary = writeMockAgy(dir, logPath);
      const adapter = new AntigravityAdapter({ binaryPath: binary });
      const events: AgentEvent[] = [];
      for await (const e of adapter.run({ runId: 'r-sub-parent', cwd: dir, prompt: 'delegate' }).events) {
        events.push(e);
      }
      expect(events).toContainEqual({
        type: 'tool_use',
        id: 'subagent:sub-parent-1:1:0',
        name: '[子代理·Smoke Writer] write_file',
        input: { Path: '/tmp/from-parent.txt', Content: 'ok' },
      });
      expect(events).toContainEqual({
        type: 'tool_result',
        id: 'subagent:sub-parent-1:1:0',
        output: 'Created file.',
        isError: false,
        writtenFiles: ['/tmp/from-parent.txt'],
      });
    } finally {
      if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    }
  });

  it('skips session/cancel and eofWait when stop() is called after terminal done', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    process.env.MOCK_HOLD_AFTER_DONE = '1';
    try {
      const binary = writeMockAgy(dir, logPath);
      const adapter = new AntigravityAdapter({ binaryPath: binary, stopGraceMs: 2_000 });
      const run = adapter.run({ runId: 'r-post-done-stop', cwd: dir, prompt: 'hello' });
      const events: AgentEvent[] = [];
      for await (const e of run.events) {
        events.push(e);
      }
      expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });

      const startedAt = Date.now();
      await run.stop();
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(700);
      const entries = readLog(logPath);
      expect(entries.some((e) => e.rpc === 'session/cancel')).toBe(false);
      expect(entries.some((e) => e.signal === 'SIGTERM')).toBe(true);
    } finally {
      delete process.env.MOCK_HOLD_AFTER_DONE;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reaps spawned grandchildren on stop() but leaves background processes intact on normal exit',
    async () => {
      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code !== 'ESRCH';
        }
      };
      const waitDead = async (pid: number): Promise<boolean> => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          if (!isAlive(pid)) return true;
          await new Promise((r) => setTimeout(r, 25));
        }
        return !isAlive(pid);
      };

      // Case 1: stop() reaps grandchild
      const dir1 = makeTempDir();
      const logPath1 = join(dir1, 'log.jsonl');
      const pidFile1 = join(dir1, 'grandchild.pid');
      process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE = pidFile1;
      process.env.MOCK_HANG_PROMPT = '1';
      process.env.MOCK_IGNORE_CANCEL = '1';
      let pid1 = 0;
      try {
        const binary = writeMockAgy(dir1, logPath1);
        const adapter = new AntigravityAdapter({ binaryPath: binary, stopGraceMs: 150 });
        const run = adapter.run({ runId: 'r-tree-stop', cwd: dir1, prompt: 'hang' });
        const iter = run.events[Symbol.asyncIterator]();
        await iter.next(); // system
        await iter.next(); // thinking
        const deadline = Date.now() + 2000;
        while (!pid1 && Date.now() < deadline) {
          try {
            pid1 = Number(readFileSync(pidFile1, 'utf8').trim());
          } catch {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        expect(pid1).toBeGreaterThan(0);
        expect(isAlive(pid1)).toBe(true);

        await run.stop();
        await iter.return?.();
        expect(await waitDead(pid1)).toBe(true);
      } finally {
        delete process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE;
        delete process.env.MOCK_HANG_PROMPT;
        delete process.env.MOCK_IGNORE_CANCEL;
        if (pid1 && isAlive(pid1)) {
          try { process.kill(pid1, 'SIGKILL'); } catch { /* ignore */ }
        }
      }

      // Case 2: destroy() reaps grandchild
      const dirDestroy = makeTempDir();
      const logPathDestroy = join(dirDestroy, 'log.jsonl');
      const pidFileDestroy = join(dirDestroy, 'grandchild.pid');
      process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE = pidFileDestroy;
      process.env.MOCK_HANG_PROMPT = '1';
      process.env.MOCK_IGNORE_CANCEL = '1';
      let pidDestroy = 0;
      try {
        const binary = writeMockAgy(dirDestroy, logPathDestroy);
        const adapter = new AntigravityAdapter({ binaryPath: binary });
        const run = adapter.run({ runId: 'r-tree-destroy', cwd: dirDestroy, prompt: 'hang' });
        const iter = run.events[Symbol.asyncIterator]();
        await iter.next(); // system
        await iter.next(); // thinking
        const deadline = Date.now() + 2000;
        while (!pidDestroy && Date.now() < deadline) {
          try {
            pidDestroy = Number(readFileSync(pidFileDestroy, 'utf8').trim());
          } catch {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        expect(pidDestroy).toBeGreaterThan(0);
        expect(isAlive(pidDestroy)).toBe(true);

        run.destroy?.();
        await iter.return?.();
        expect(await waitDead(pidDestroy)).toBe(true);
      } finally {
        delete process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE;
        delete process.env.MOCK_HANG_PROMPT;
        delete process.env.MOCK_IGNORE_CANCEL;
        if (pidDestroy && isAlive(pidDestroy)) {
          try { process.kill(pidDestroy, 'SIGKILL'); } catch { /* ignore */ }
        }
      }

      // Case 3: normal exit does not kill background grandchild
      const dir2 = makeTempDir();
      const logPath2 = join(dir2, 'log.jsonl');
      const pidFile2 = join(dir2, 'grandchild.pid');
      process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE = pidFile2;
      let pid2 = 0;
      try {
        const binary = writeMockAgy(dir2, logPath2);
        const adapter = new AntigravityAdapter({ binaryPath: binary });
        const run = adapter.run({ runId: 'r-tree-normal', cwd: dir2, prompt: 'normal' });
        for await (const _e of run.events) {
          // drain
        }
        expect(await run.waitForExit(2000)).toBe(true);
        pid2 = Number(readFileSync(pidFile2, 'utf8').trim());
        expect(pid2).toBeGreaterThan(0);
        expect(isAlive(pid2)).toBe(true);
      } finally {
        delete process.env.MOCK_SPAWN_GRANDCHILD_PID_FILE;
        if (pid2 && isAlive(pid2)) {
          try { process.kill(pid2, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    },
  );

  it('tracks base systemPromptHash separately from per-turn slash delta across ordinary -> /skill -> ordinary turns', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'log.jsonl');
    const binary = writeMockAgy(dir, logPath);
    const smallImg = join(dir, 'slash.png');
    writeFileSync(smallImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    const receivedCommands: Array<readonly { name: string; description?: string }[]> = [];
    process.env.MOCK_AVAILABLE_COMMANDS = '1';

    const adapter = new AntigravityAdapter({
      binaryPath: binary,
      onAvailableCommands: (_cwd, cmds) => {
        receivedCommands.push(cmds);
      },
    });

    // Turn 1: ordinary new session sends base BRIDGE_SYSTEM_PROMPT and returns baseHash.
    const t1: AgentEvent[] = [];
    for await (const e of adapter.run({ runId: 'r1', cwd: dir, prompt: 'hello' }).events) {
      t1.push(e);
    }
    const baseHash = (t1.find((e) => e.type === 'system') as Extract<AgentEvent, { type: 'system' }>).systemPromptHash;
    expect(baseHash).toBeTruthy();

    // Turn 2: slash turn sends ONLY the delta (no base prompt), keeps baseHash, and sends image block.
    const t2: AgentEvent[] = [];
    for await (const e of adapter.run({
      runId: 'r2',
      cwd: dir,
      prompt: '/retro 参数',
      sessionId: 'sess-new-1',
      lastSystemPromptHash: baseHash,
      appendSystemPrompt: 'TURN_DELTA_ONLY_OM_2',
      images: [smallImg],
    }).events) {
      t2.push(e);
    }
    const hash2 = (t2.find((e) => e.type === 'system') as Extract<AgentEvent, { type: 'system' }>).systemPromptHash;
    expect(hash2).toBe(baseHash);

    // Turn 3: ordinary resume with same baseHash sends NO _meta at all.
    for await (const _e of adapter.run({
      runId: 'r3',
      cwd: dir,
      prompt: 'follow up',
      sessionId: 'sess-new-1',
      lastSystemPromptHash: hash2,
    }).events) {
      // drain
    }

    const entries = readLog(logPath);
    const sessionNew = entries.find((e) => e.rpc === 'session/new');
    expect(sessionNew?.params._meta?.antigravity?.systemPrompt?.append).toContain('lark-channel-bridge 运行约定');

    const resumes = entries.filter((e) => e.rpc === 'session/resume');
    expect(resumes).toHaveLength(2);
    expect(resumes[0]?.params._meta?.antigravity?.systemPrompt?.append).toBe('TURN_DELTA_ONLY_OM_2');
    expect(resumes[0]?.params._meta?.antigravity?.systemPrompt?.append).not.toContain('lark-channel-bridge 运行约定');
    expect(resumes[1]?.params._meta).toBeUndefined();

    const prompts = entries.filter((e) => e.rpc === 'session/prompt');
    expect(prompts[1]?.params.prompt[0]).toEqual({ type: 'text', text: '/retro 参数' });
    expect(prompts[1]?.params.prompt[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });

    expect(receivedCommands).toEqual([
      [
        { name: 'retro', description: 'Weekly retro' },
        { name: 'compact', description: 'Compact session' },
      ],
    ]);
  });
});
