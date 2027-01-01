import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import {
  CARD_BUDGET_BYTES,
  renderCard,
  renderCardWithOverflow,
} from '../../../src/card/run-renderer.js';
import { initialState, markInterrupted, reduce, type RunState } from '../../../src/card/run-state.js';
import {
  CARD_MAX_TABLES,
  countMarkdownTables,
  openFenceAtEnd,
} from '../../../src/card/sanitize-markdown.js';

function stateFrom(events: AgentEvent[]): RunState {
  return events.reduce((state, event) => reduce(state, event), initialState);
}

interface CardShape {
  body?: {
    elements?: Array<{
      tag?: string;
      content?: string;
      expanded?: boolean;
      header?: { title?: { content?: string } };
      elements?: Array<{ tag?: string; content?: string }>;
    }>;
  };
}

function makeTable(index: number): string {
  return [
    `| 表${index}A | 表${index}B |`,
    '| --- | --- |',
    `| val_${index}_a | val_${index}_b |`,
  ].join('\n');
}

describe('openFenceAtEnd', () => {
  it('返回末尾未闭合的代码围栏信息，已闭合或无围栏时返回 null', () => {
    expect(openFenceAtEnd('plain text')).toBeNull();
    expect(openFenceAtEnd('```ts\nconst a = 1;\n```')).toBeNull();
    expect(openFenceAtEnd('```ts\nconst a = 1;')).toEqual({ marker: '```', info: 'ts' });
    expect(openFenceAtEnd('~~~python\nprint(1)')).toEqual({ marker: '~~~', info: 'python' });
  });
});

describe('renderCard P1-1 terminal process consolidation and 22KB overflow', () => {
  it.each(['done', 'interrupted', 'error'] as const)(
    '终态 %s 将多段过程说明与多组工具统一收拢为单个折叠「过程详情」，保留连贯主答复',
    (terminal) => {
      const base = stateFrom([
        { type: 'thinking', delta: 'internal thinking should stay hidden' },
        { type: 'text', delta: '先检查仓库结构。' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
        { type: 'tool_result', id: 't1', output: 'src', isError: false },
        { type: 'text', delta: '再读取关键文件。' },
        { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'src/index.ts' } },
        { type: 'tool_result', id: 't2', output: 'export {}', isError: false },
        { type: 'text', delta: '这是最终完整答复。' },
        { type: 'final_text', content: '这是最终完整答复。' },
      ]);
      const state: RunState =
        terminal === 'done'
          ? reduce(base, { type: 'done', terminationReason: 'normal' })
          : terminal === 'interrupted'
            ? markInterrupted(base)
            : reduce(base, { type: 'error', message: 'boom', terminationReason: 'failed' });

      const card = renderCard(state) as CardShape;
      const elements = card.body?.elements ?? [];
      const panels = elements.filter((el) => el.tag === 'collapsible_panel');
      const processPanels = panels.filter((el) => el.header?.title?.content?.includes('过程详情'));
      const topMarkdowns = elements.filter((el) => el.tag === 'markdown' && !el.content?.includes('**'));

      expect(processPanels).toHaveLength(1);
      expect(processPanels[0]?.expanded).toBe(false);
      expect(processPanels[0]?.header?.title?.content).toContain('2 项工具调用');
      expect(processPanels[0]?.header?.title?.content).toContain('2 段过程说明');

      const detailBody = processPanels[0]?.elements?.[0]?.content ?? '';
      expect(detailBody.indexOf('先检查仓库结构。')).toBeLessThan(detailBody.indexOf('**Bash** — ls'));
      expect(detailBody.indexOf('**Bash** — ls')).toBeLessThan(detailBody.indexOf('再读取关键文件。'));
      expect(detailBody.indexOf('再读取关键文件。')).toBeLessThan(detailBody.indexOf('**Read** — src/index.ts'));

      expect(topMarkdowns).toHaveLength(1);
      expect(topMarkdowns[0]?.content).toBe('这是最终完整答复。');

      const json = JSON.stringify(card);
      expect(json).not.toContain('思考过程');
      expect(json).not.toContain('internal thinking should stay hidden');
    },
  );

  it('无工具且仅有一段正文时不渲染「过程详情」', () => {
    const state = stateFrom([
      { type: 'text', delta: '简单问答结果。' },
      { type: 'done', terminationReason: 'normal' },
    ]);
    const card = renderCard(state) as CardShape;
    expect(JSON.stringify(card)).not.toContain('过程详情');
    expect(card.body?.elements?.filter((el) => el.tag === 'markdown')).toHaveLength(1);
  });

  it('running 态仍保留实时思考面板与最新工具展开行为', () => {
    const state = stateFrom([
      { type: 'thinking', delta: 'analyzing' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo 1' } },
      { type: 'tool_result', id: 't1', output: '1', isError: false },
      { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'echo 2' } },
      { type: 'tool_result', id: 't2', output: '2', isError: false },
      { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'echo 3' } },
    ]);
    const json = JSON.stringify(renderCard(state));
    expect(json).toContain('思考过程（点击查看）');
    expect(json).toContain('过程记录 · 2 项工具调用');
    expect(json).toContain('"expanded":true');
    expect(json).not.toContain('过程详情');
  });

  it('过程记录超长时按 6KB 上限淘汰较早条目并保留最新条目', () => {
    const events: AgentEvent[] = [];
    for (let i = 0; i < 80; i += 1) {
      events.push({ type: 'text', delta: `过程步骤-${i}-${'说明'.repeat(40)}` });
      events.push({ type: 'tool_use', id: `tool-${i}`, name: 'Bash', input: { command: `cmd-${i}` } });
      events.push({ type: 'tool_result', id: `tool-${i}`, output: 'ok', isError: false });
    }
    events.push({ type: 'text', delta: '最终结论' });
    events.push({ type: 'final_text', content: '最终结论' });
    events.push({ type: 'done', terminationReason: 'normal' });

    const card = renderCard(stateFrom(events)) as CardShape;
    const processPanel = card.body?.elements?.find(
      (el) => el.tag === 'collapsible_panel' && el.header?.title?.content?.includes('过程详情'),
    );
    const body = processPanel?.elements?.[0]?.content ?? '';
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(6_000);
    expect(body).toMatch(/已省略较早的 \d+ 条过程记录/);
    expect(body).toContain('cmd-79');
    expect(body).not.toContain('cmd-0');
    expect(JSON.stringify(card)).toContain('最终结论');
  });

  it('CARD_BUDGET_BYTES 为 22000，5500 汉字终态答复单卡完整展示不产生续发', () => {
    expect(CARD_BUDGET_BYTES).toBe(22_000);
    const answer = `HEAD_${'汉'.repeat(5_500)}_TAIL`;
    const state = stateFrom([
      { type: 'text', delta: answer },
      { type: 'final_text', content: answer },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const { card, overflowChunks } = renderCardWithOverflow(state);
    const json = JSON.stringify(card);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(22_000);
    expect(json).toContain('HEAD_');
    expect(json).toContain('_TAIL');
    expect(overflowChunks).toEqual([]);
  });

  it('超 22KB 答复含未闭合围栏与邮箱时，renderCardWithOverflow 主卡闭合且续发不丢字、脱敏邮箱并控表', () => {
    const codeLines = Array.from({ length: 420 }, (_, i) => `const line_${i} = "${'x'.repeat(28)}";`).join('\n');
    const tables = Array.from({ length: 6 }, (_, i) => makeTable(i + 1)).join('\n\n');
    const answer = `START_TAG\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\n${tables}\n\n联系 tail@example.com END_TAG`;
    const state = stateFrom([
      { type: 'text', delta: answer },
      { type: 'final_text', content: answer },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const { card, overflowChunks } = renderCardWithOverflow(state);
    const cardJson = JSON.stringify(card);
    expect(Buffer.byteLength(cardJson, 'utf8')).toBeLessThan(22_000);
    expect(cardJson).toContain('START_TAG');
    expect(cardJson).toMatch(/正文较长，其余 \d+ 个字符见下方续发消息。/);
    expect(cardJson).not.toContain('tail@example.com');

    const mainMd = (card as CardShape).body?.elements?.find((el) => el.tag === 'markdown')?.content ?? '';
    expect(openFenceAtEnd(mainMd)).toBeNull();

    expect(overflowChunks.length).toBeGreaterThan(0);
    const joined = overflowChunks.join('\n');
    expect(joined).toContain('END_TAG');
    expect(joined).toContain('tail[at]example.com');
    expect(joined).not.toContain('tail@example.com');
    expect(overflowChunks[0]).toMatch(/^```ts\n/);
    for (const chunk of overflowChunks) {
      expect(countMarkdownTables(chunk)).toBeLessThanOrEqual(CARD_MAX_TABLES);
      expect(openFenceAtEnd(chunk)).toBeNull();
    }

    // 兼容语义：renderCard 仍返回单卡截断提示
    const singleJson = JSON.stringify(renderCard(state));
    expect(Buffer.byteLength(singleJson, 'utf8')).toBeLessThan(22_000);
    expect(singleJson).toContain('正文因载荷预算截断');
  });

  it('刚好在 22KB 边界仅余单个换行符时不输出悬空续发提示', () => {
    const emptyBaseBytes = Buffer.byteLength(
      JSON.stringify(renderCard(stateFrom([{ type: 'text', delta: 'a' }, { type: 'done', terminationReason: 'normal' }]))),
      'utf8',
    ) - 1;
    const exactFill = 'a'.repeat(CARD_BUDGET_BYTES - emptyBaseBytes - 1);
    const state = stateFrom([
      { type: 'text', delta: `${exactFill}\n` },
      { type: 'final_text', content: `${exactFill}\n` },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const { card, overflowChunks } = renderCardWithOverflow(state);
    const json = JSON.stringify(card);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(CARD_BUDGET_BYTES);
    expect(overflowChunks).toEqual([]);
    expect(json).not.toContain('见下方续发消息');
  });

  it('超 22KB 且含 7 张表格的终态答复在续发消息中保留原生表格而非降级为代码块', () => {
    const preamble = 'p'.repeat(21_900);
    const sevenTables = Array.from({ length: 7 }, (_, i) => makeTable(i + 1)).join('\n\n');
    const answer = `${preamble}\n\n${sevenTables}`;
    const state = stateFrom([
      { type: 'text', delta: answer },
      { type: 'final_text', content: answer },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const { card, overflowChunks } = renderCardWithOverflow(state);
    const mainMd = (card as CardShape).body?.elements?.find((el) => el.tag === 'markdown')?.content ?? '';
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThan(CARD_BUDGET_BYTES);
    expect(countMarkdownTables(mainMd)).toBeLessThanOrEqual(CARD_MAX_TABLES);
    expect(overflowChunks.length).toBeGreaterThanOrEqual(2);
    const joined = overflowChunks.join('\n\n');
    expect(joined).not.toContain('```text\n| 表6A |');
    expect(joined).not.toContain('```text\n| 表7A |');
    expect(countMarkdownTables(joined)).toBe(7);
    for (const chunk of overflowChunks) {
      expect(countMarkdownTables(chunk)).toBeLessThanOrEqual(CARD_MAX_TABLES);
    }
  });
});
