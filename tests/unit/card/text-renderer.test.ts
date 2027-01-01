import { describe, expect, it } from 'vitest';
import type { Block, RunState, ToolEntry } from '../../../src/card/run-state.js';
import {
  PROGRESS_MAX_CHARS,
  PROGRESS_MAX_TOOLS,
  STREAM_MAX_ELEMENT_CHARS,
  TERMINAL_STREAM_MAX_CHARS,
  renderProgressMarkdown,
  renderTerminalMarkdownChunks,
  renderText,
} from '../../../src/card/text-renderer.js';
import { CARD_MAX_TABLES, countMarkdownTables } from '../../../src/card/sanitize-markdown.js';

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

  it('降级本地图片并将超出 5 张的表格转为代码块且严守 maxChars', () => {
    const tables = Array.from({ length: 7 }, (_, i) => `| T${i + 1}A | T${i + 1}B |\n| --- | --- |\n| v${i + 1} | w${i + 1} |`).join('\n\n');
    const state = makeState([
      { kind: 'text', content: `![预览](/tmp/shot.png)\n\n${tables}`, streaming: false },
    ]);

    const rendered = renderProgressMarkdown(state, { maxChars: 1_000 });
    expect(rendered.length).toBeLessThanOrEqual(1_000);
    expect(rendered).not.toContain('![预览](/tmp/shot.png)');
    expect(rendered).toContain('预览');
    expect(countMarkdownTables(rendered)).toBeLessThanOrEqual(CARD_MAX_TABLES);
  });
});

describe('renderTerminalMarkdownChunks', () => {
  it('330 次工具调用 + 短结论仍返回单段且不超过 PROGRESS_MAX_CHARS', () => {
    const blocks: Block[] = [];
    for (let i = 1; i <= 330; i++) blocks.push(makeTool(i, 'done'));
    blocks.push({ kind: 'text', content: '短结论完成。', streaming: false });
    const chunks = renderTerminalMarkdownChunks(makeState(blocks, { terminal: 'done', footer: null }));

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.length).toBeLessThanOrEqual(PROGRESS_MAX_CHARS);
    expect(chunks[0]).toContain('短结论完成。');
    expect(chunks[0]).toContain('已折叠前面');
  });

  it('22k 字长终稿在单卡内完整保留开头与结尾，不砍前文', () => {
    const longAnswer = `START_MARKER\n${'甲'.repeat(22_000)}\nEND_MARKER`;
    const chunks = renderTerminalMarkdownChunks(
      makeState([{ kind: 'text', content: longAnswer, streaming: false }], { terminal: 'done', footer: null }),
    );

    expect(TERMINAL_STREAM_MAX_CHARS).toBe(28_000);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('START_MARKER');
    expect(chunks[0]).toContain('END_MARKER');
    expect(chunks[0]!.length).toBeLessThanOrEqual(TERMINAL_STREAM_MAX_CHARS);
  });

  it('35k 字含跨段代码块的超长终稿拆为 2 段且围栏成对闭合、不丢内容', () => {
    const codeLines = Array.from({ length: 1_000 }, (_, i) => `const item_${String(i).padStart(4, '0')} = "${'x'.repeat(18)}";`).join('\n');
    const huge = `HEAD_TOKEN\n\`\`\`ts\n${codeLines}\n\`\`\`\nTAIL_TOKEN`;
    const chunks = renderTerminalMarkdownChunks(
      makeState([{ kind: 'text', content: huge, streaming: false }], { terminal: 'done', footer: null }),
    );

    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TERMINAL_STREAM_MAX_CHARS);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    const combined = chunks.join('\n');
    expect(combined).toContain('HEAD_TOKEN');
    expect(combined).toContain('TAIL_TOKEN');
    expect(combined).toContain('item_0000');
    expect(combined).toContain('item_0999');
  });

  it('含 7 张表格的终稿拆为 2 段，每段表数不超过 5 且 7 张表完整保留', () => {
    const sevenTables = Array.from(
      { length: 7 },
      (_, i) => `| 表${i + 1}A | 表${i + 1}B |\n| --- | --- |\n| r${i + 1}a | r${i + 1}b |`,
    ).join('\n\n');
    const chunks = renderTerminalMarkdownChunks(
      makeState([{ kind: 'text', content: sevenTables, streaming: false }], { terminal: 'done', footer: null }),
    );

    expect(chunks).toHaveLength(2);
    expect(chunks.map((c) => countMarkdownTables(c))).toEqual([5, 2]);
    const combined = chunks.join('\n\n');
    for (let i = 1; i <= 7; i += 1) {
      expect(combined).toContain(`| 表${i}A | 表${i}B |\n| --- | --- |\n| r${i}a | r${i}b |`);
    }
  });

  it('空终态返回空数组', () => {
    expect(renderTerminalMarkdownChunks(makeState([], { terminal: 'done', footer: null }))).toEqual([]);
  });
});
