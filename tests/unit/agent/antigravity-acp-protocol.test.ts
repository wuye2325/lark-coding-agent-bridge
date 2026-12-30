import { describe, expect, it } from 'vitest';
import {
  AntigravityAcpEventTranslator,
  isAntigravityAuthError,
  isAntigravityInlineExecutorErrorText,
  isAntigravityInlineFatalErrorText,
  isAntigravityInlineUpstreamErrorText,
  isAntigravityMissingSessionError,
  isAntigravityTransientExecutorErrorText,
  isAntigravityTransientInlineUpstreamErrorText,
  parseAcpConfigOptions,
} from '../../../src/agent/antigravity/acp-protocol';
import type { AgentEvent } from '../../../src/agent/types';

describe('isAntigravityMissingSessionError', () => {
  it('recognizes -32002 and agy 1.6.4 -32603 missing session errors', () => {
    expect(isAntigravityMissingSessionError(-32002, 'Session not found')).toBe(true);
    expect(
      isAntigravityMissingSessionError(
        -32603,
        'Failed to read session abc-123; retry, or load it with session/load',
      ),
    ).toBe(true);
  });

  it('strictly excludes -32000 auth errors and unrelated transport errors', () => {
    expect(isAntigravityMissingSessionError(-32000, 'Session not found')).toBe(false);
    expect(isAntigravityMissingSessionError(-32603, 'Authentication required')).toBe(false);
    expect(isAntigravityMissingSessionError(-32603, 'Internal database timeout')).toBe(false);
    expect(isAntigravityAuthError(-32000, 'nope')).toBe(true);
  });
});

describe('AntigravityAcpEventTranslator', () => {
  it('translates thoughts, messages, tools with writtenFiles, subagent dispatch, and usage', () => {
    const events: AgentEvent[] = [];
    const translator = new AntigravityAcpEventTranslator((e) => events.push(e));

    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Let me inspect ' },
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        name: 'edit_file',
        kind: 'edit',
        locations: [{ path: '/repo/src/a.ts' }],
        rawInput: { Path: '/repo/src/a.ts' },
        status: 'in_progress',
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        rawOutput: 'ok',
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't2',
        name: 'write_to_file',
        rawInput: { TargetFile: '/repo/src/legacy.ts' },
        status: 'completed',
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 't3',
        name: 'invoke_subagent',
        rawInput: { Role: 'Researcher', Prompt: 'check docs' },
        status: 'completed',
        rawOutput: 'launched id=sub-1',
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done!' },
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'usage_update',
        inputTokens: 120,
        outputTokens: 30,
        cachedReadTokens: 80,
        thoughtTokens: 45,
      },
    });

    expect(events).toEqual([
      { type: 'thinking', delta: 'Let me inspect ' },
      { type: 'tool_use', id: 't1', name: 'edit_file', input: { Path: '/repo/src/a.ts' } },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false, writtenFiles: ['/repo/src/a.ts'] },
      { type: 'tool_use', id: 't2', name: 'write_to_file', input: { TargetFile: '/repo/src/legacy.ts' } },
      { type: 'tool_result', id: 't2', output: '', isError: false, writtenFiles: ['/repo/src/legacy.ts'] },
      { type: 'tool_use', id: 't3', name: 'invoke_subagent', input: { Role: 'Researcher', Prompt: 'check docs' } },
      {
        type: 'tool_result',
        id: 't3',
        output: '已派发子代理（以下为派发回执，子代理仍在运行）：\nlaunched id=sub-1',
        isError: false,
      },
      { type: 'text', delta: 'Done!' },
      {
        type: 'usage',
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 80,
        reasoningOutputTokens: 45,
      },
    ]);
    expect(translator.consumeFinalText()).toBe('Done!');
  });

  it('excludes delete and failed tool calls from writtenFiles', () => {
    const events: AgentEvent[] = [];
    const translator = new AntigravityAcpEventTranslator((e) => events.push(e));
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'd1',
        kind: 'delete',
        locations: [{ path: '/repo/old.ts' }],
        status: 'completed',
      },
    });
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'f1',
        name: 'write_file',
        kind: 'edit',
        locations: [{ path: '/repo/fail.ts' }],
        status: 'failed',
      },
    });
    const results = events.filter((e) => e.type === 'tool_result');
    expect(results).toEqual([
      { type: 'tool_result', id: 'd1', output: '', isError: false },
      { type: 'tool_result', id: 'f1', output: '', isError: true },
    ]);
  });

  it('parses configOptions cleanly', () => {
    const parsed = parseAcpConfigOptions([
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
      },
      { id: 'mode', options: [{ value: 'plan' }] },
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.options[0]?.value).toBe('gemini-4-neon');
  });

  it('extracts context usage and window size from usage_update', () => {
    const events: AgentEvent[] = [];
    const translator = new AntigravityAcpEventTranslator((e) => events.push(e));
    translator.handleSessionUpdate({
      update: {
        sessionUpdate: 'usage_update',
        used: 32_000,
        size: 1_000_000,
      },
    });
    expect(events).toEqual([
      {
        type: 'usage',
        lastRequestContextTokens: 32_000,
        contextWindowTokens: 1_000_000,
      },
    ]);
  });

  it('tracks non-text activity across thought, tool, update usage, and prompt usage', () => {
    const tText = new AntigravityAcpEventTranslator(() => {});
    tText.handleSessionUpdate({
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'only text' } },
    });
    expect(tText.hasNonTextActivity()).toBe(false);

    const tThought = new AntigravityAcpEventTranslator(() => {});
    tThought.handleSessionUpdate({
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } },
    });
    expect(tThought.hasNonTextActivity()).toBe(true);

    const tTool = new AntigravityAcpEventTranslator(() => {});
    tTool.handleSessionUpdate({
      update: { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'read_file', status: 'in_progress' },
    });
    expect(tTool.hasNonTextActivity()).toBe(true);

    const tUsageUpdate = new AntigravityAcpEventTranslator(() => {});
    tUsageUpdate.handleSessionUpdate({
      update: { sessionUpdate: 'usage_update', inputTokens: 10, outputTokens: 2 },
    });
    expect(tUsageUpdate.hasNonTextActivity()).toBe(true);

    const tPromptUsage = new AntigravityAcpEventTranslator(() => {});
    tPromptUsage.emitPromptResultUsage({ usage: { inputTokens: 5, outputTokens: 1 } });
    expect(tPromptUsage.hasNonTextActivity()).toBe(true);
  });
});

describe('inline executor error detection', () => {
  it('matches single-line fatal executor errors and excludes normal or multi-line text', () => {
    const unknownModel =
      '⚠️ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M537: model not found';
    const planModelMissing =
      'failed to construct executor: plan model not specified; you must specify a valid model';
    const otherFatal = 'failed to construct executor: invalid runtime config';

    expect(isAntigravityInlineFatalErrorText(unknownModel)).toBe(true);
    expect(isAntigravityInlineFatalErrorText(planModelMissing)).toBe(true);
    expect(isAntigravityInlineFatalErrorText(otherFatal)).toBe(true);
    expect(isAntigravityTransientExecutorErrorText(unknownModel)).toBe(true);
    expect(isAntigravityTransientExecutorErrorText(planModelMissing)).toBe(true);
    expect(isAntigravityTransientExecutorErrorText(otherFatal)).toBe(false);

    expect(isAntigravityInlineFatalErrorText('一切正常，已完成修复。')).toBe(false);
    expect(
      isAntigravityInlineFatalErrorText(`${unknownModel}\n以上报错来自历史日志分析。`),
    ).toBe(false);
    expect(isAntigravityInlineFatalErrorText('failed to construct executor:')).toBe(false);
    expect(isAntigravityInlineFatalErrorText('   ')).toBe(false);
  });

  it('matches single-line inline upstream status errors and excludes citations, 2xx, and multi-line text', () => {
    const invalidArg = '⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';
    const unavailable = '⚠️ UNAVAILABLE (code 503): Service temporarily unavailable.';
    const quota = '⚠️ RESOURCE_EXHAUSTED (code 429): Quota exceeded.';
    const internal = 'INTERNAL (code 500): Internal error encountered.';
    const noEmoji = 'DEADLINE_EXCEEDED (code 504): Deadline exceeded.';

    for (const errText of [invalidArg, unavailable, quota, internal, noEmoji]) {
      expect(isAntigravityInlineUpstreamErrorText(errText)).toBe(true);
      expect(isAntigravityInlineFatalErrorText(errText)).toBe(true);
      expect(isAntigravityInlineExecutorErrorText(errText)).toBe(false);
    }

    expect(isAntigravityTransientInlineUpstreamErrorText(unavailable)).toBe(true);
    expect(isAntigravityTransientInlineUpstreamErrorText(internal)).toBe(true);
    expect(isAntigravityTransientInlineUpstreamErrorText(noEmoji)).toBe(true);
    expect(isAntigravityTransientInlineUpstreamErrorText(invalidArg)).toBe(false);
    expect(isAntigravityTransientInlineUpstreamErrorText(quota)).toBe(false);

    expect(isAntigravityInlineUpstreamErrorText(`${invalidArg}\n这是对报错日志的中文说明。`)).toBe(false);
    expect(isAntigravityInlineUpstreamErrorText(`日志里出现 ${invalidArg}`)).toBe(false);
    expect(isAntigravityInlineUpstreamErrorText('OK (code 200): All good.')).toBe(false);
    expect(isAntigravityInlineUpstreamErrorText('INVALID_ARGUMENT (code 400):   ')).toBe(false);
  });
});
