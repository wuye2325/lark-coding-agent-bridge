import { describe, expect, it } from 'vitest';
import type { Block, RunState, ToolEntry } from '../../../src/card/run-state.js';
import {
  PROGRESS_MAX_CHARS,
  PROGRESS_MAX_TOOLS,
  STREAM_MAX_ELEMENT_CHARS,
  renderProgressMarkdown,
  renderText,
} from '../../../src/card/text-renderer.js';

function makeTool(
  index: number,
  status: ToolEntry['status'] = 'done',
  command = `python3 scripts/check_item.py --case WO-20261221-9e8daa --step ${String(index).padStart(3, '0')} --verify-strict`,
): Block {
  return {
    kind: 'tool',
    tool: {
      id: `t_${index}`,
      name: 'Bash',
      input: { command },
      status,
    },
  };
}

function makeState(blocks: Block[], overrides: Partial<RunState> = {}): RunState {
  return {
    blocks,
    reasoning: { content: '', active: false },
    footer: 'tool_running',
    terminal: 'running',
    ...overrides,
  };
}

describe('renderProgressMarkdown', () => {
  it('matches renderText when tool count and length are within budget', () => {
    const state = makeState([
      { kind: 'text', content: '正在检查文件', streaming: false },
      makeTool(1, 'done'),
      makeTool(2, 'running'),
    ]);

    expect(renderProgressMarkdown(state)).toBe(renderText(state));
  });

  it('folds older tools beyond PROGRESS_MAX_TOOLS during running and terminal done states', () => {
    const blocks: Block[] = [];
    for (let i = 1; i <= 330; i++) {
      blocks.push(makeTool(i, i === 7 || i === 19 ? 'error' : 'done'));
    }

    const runningState = makeState(blocks, { terminal: 'running', footer: 'tool_running' });
    const doneState = makeState(blocks, { terminal: 'done', footer: null });

    // Confirm raw renderText indeed exceeds Feishu's 30k element limit.
    expect(renderText(runningState).length).toBeGreaterThan(STREAM_MAX_ELEMENT_CHARS);
    expect(renderText(doneState).length).toBeGreaterThan(STREAM_MAX_ELEMENT_CHARS);

    for (const state of [runningState, doneState]) {
      const rendered = renderProgressMarkdown(state);
      expect(rendered.length).toBeLessThanOrEqual(PROGRESS_MAX_CHARS);
      expect(rendered).toContain(`已折叠前面 ${330 - PROGRESS_MAX_TOOLS} 次工具调用`);
      expect(rendered).toContain('异常 2');
      // Keeps the latest PROGRESS_MAX_TOOLS entries and drops the oldest ones.
      expect(rendered).toContain('--step 330');
      expect(rendered).toContain(`--step ${String(330 - PROGRESS_MAX_TOOLS + 1).padStart(3, '0')}`);
      expect(rendered).not.toContain('--step 001');
    }
  });

  it('omits earlier process text blocks before truncating the latest text block', () => {
    const blocks: Block[] = [
      { kind: 'text', content: `早期说明-1 ${'甲'.repeat(10_000)}`, streaming: false },
      { kind: 'text', content: `早期说明-2 ${'乙'.repeat(10_000)}`, streaming: false },
      makeTool(1, 'done'),
      { kind: 'text', content: '最新进展：正在生成最终审阅稿。', streaming: true },
    ];
    const state = makeState(blocks, { footer: 'streaming' });

    const rendered = renderProgressMarkdown(state, { maxChars: 4_000 });
    expect(rendered.length).toBeLessThanOrEqual(4_000);
    expect(rendered).toContain('已省略前面 2 段过程说明');
    expect(rendered).toContain('最新进展：正在生成最终审阅稿。');
    expect(rendered).toContain('_✍️ 正在输出…_');
  });

  it('hard-caps oversized single text blocks, keeps tail, balances code fences, and masks emails', () => {
    const oversized = `prefix\n\`\`\`ts\nconst a = "user@example.com";\n${'x'.repeat(25_000)}\nconst tail = "end@example.com";\n\`\`\``;
    const state = makeState(
      [{ kind: 'text', content: oversized, streaming: false }],
      { footer: 'streaming' },
    );

    const rendered = renderProgressMarkdown(state, { maxChars: 2_000 });
    expect(rendered.length).toBeLessThanOrEqual(2_000);
    expect(rendered).toContain('已省略');
    expect(rendered).toContain('end[at]example.com');
    expect(rendered).not.toContain('end@example.com');
    const fenceCount = (rendered.match(/```/g) ?? []).length;
    expect(fenceCount % 2).toBe(0);
  });

  it('returns empty string for empty finished states', () => {
    expect(renderProgressMarkdown(makeState([], { terminal: 'done', footer: null }))).toBe('');
  });

  it('renders actionable error guidance and automatic retry count in text and progress markdown', () => {
    const state = makeState([], {
      terminal: 'error',
      footer: null,
      errorMsg: '模型服务网络连接失败（并非任务本身问题）。\n处理建议：请稍后重新发送刚才的消息。',
      errorRetryAttempts: 1,
    });

    for (const rendered of [renderText(state), renderProgressMarkdown(state)]) {
      expect(rendered).toContain('模型服务网络连接失败');
      expect(rendered).toContain('处理建议');
      expect(rendered).toContain('已自动重试 1 次仍未连通。');
    }
  });
});
