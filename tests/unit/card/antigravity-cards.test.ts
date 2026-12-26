import { describe, expect, it } from 'vitest';
import { configFormCard } from '../../../src/card/config-card';
import { writtenFilesFromState } from '../../../src/card/run-renderer';
import { initialState } from '../../../src/card/run-state';
import { DEFAULT_MODEL } from '../../../src/agent/models';

describe('antigravity card rendering', () => {
  it('collects writtenFiles from any completed tool without hardcoding agy tool names', () => {
    const state = {
      ...initialState,
      blocks: [] as typeof initialState.blocks,
    };
    state.blocks.push(
      {
        kind: 'tool',
        tool: {
          id: 't1',
          name: 'custom_agy_writer',
          input: {},
          status: 'done',
          writtenFiles: ['/repo/a.ts', '/repo/b.ts'],
        },
      },
      {
        kind: 'tool',
        tool: {
          id: 't2',
          name: 'edit_file',
          input: {},
          status: 'error',
          writtenFiles: ['/repo/should-skip.ts'],
        },
      },
      {
        kind: 'tool',
        tool: {
          id: 't3',
          name: 'write_file',
          input: {},
          status: 'done',
          writtenFiles: ['/repo/a.ts', '/repo/c.ts'],
        },
      },
    );
    expect(writtenFilesFromState(state)).toEqual(['/repo/a.ts', '/repo/b.ts', '/repo/c.ts']);
  });

  it('renders /config dual-dropdown with Antigravity thought_level copy', () => {
    const card = configFormCard({
      agentKind: 'antigravity',
      mode: 'personal',
      model: 'gemini-pro-orchestrator-neon',
      models: [
        { value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' },
        { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      ],
      reasoningEffort: DEFAULT_MODEL,
      reasoningEfforts: [
        { value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' },
        { value: 'high', label: '高（high）' },
      ],
      messageReply: 'markdown',
      showToolCalls: true,
      cotMessages: 'brief',
      maxConcurrentRuns: 1,
      runIdleTimeoutMinutes: 10,
      requireMentionInGroup: true,
      larkCliIdentity: 'bot-only',
      allowedUsers: [],
      allowedChats: [],
      admins: [],
      knownChats: [],
    });
    const text = JSON.stringify(card);
    expect(text).toContain('Antigravity thought_level');
    expect(text).toContain('Orchestrator (Neon)');
  });
});
