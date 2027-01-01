import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import { renderCard } from '../../../src/card/run-renderer.js';
import { initialState, reduce, type RunState } from '../../../src/card/run-state.js';
import { CARD_MAX_TABLES, countMarkdownTables } from '../../../src/card/sanitize-markdown.js';

function stateFrom(events: AgentEvent[]): RunState {
  return events.reduce((state, event) => reduce(state, event), initialState);
}

function makeTable(index: number): string {
  return [`| 表${index}A | 表${index}B |`, '| --- | --- |', `| val_${index}_a | val_${index}_b |`].join('\n');
}

function collectMarkdownContents(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectMarkdownContents(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (rec.tag === 'markdown' && typeof rec.content === 'string') {
    out.push(rec.content);
  }
  if (rec.header && typeof rec.header === 'object') collectMarkdownContents(rec.header, out);
  if (rec.title && typeof rec.title === 'object') collectMarkdownContents(rec.title, out);
  if (rec.body && typeof rec.body === 'object') collectMarkdownContents(rec.body, out);
  if (Array.isArray(rec.elements)) collectMarkdownContents(rec.elements, out);
  if (Array.isArray(rec.columns)) collectMarkdownContents(rec.columns, out);
  return out;
}

describe('renderCard platform safety guards', () => {
  it('降级正文与工具面板外的本地图片路径，保留围栏内代码示例、远程图、img_key 与裸本地路径', () => {
    const state = stateFrom([
      {
        type: 'tool_use',
        id: 't1',
        name: 'Bash',
        input: { command: 'ls /tmp' },
      },
      {
        type: 'tool_result',
        id: 't1',
        output: '工具里 ![工具图](logs/b.png) 与 /Users/example/secret.txt',
        isError: false,
      },
      {
        type: 'text',
        delta: [
          '正文 ![截图](/tmp/a.png)',
          '远程 ![远图](https://example.com/ok.png)',
          '飞书 ![key](img_v3_001)',
        ].join('\n'),
      },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const json = JSON.stringify(renderCard(state));
    expect(json).not.toContain('![截图](/tmp/a.png)');
    expect(json).toContain('截图');
    expect(json).toContain('![工具图](logs/b.png)');
    expect(json).toContain('![远图](https://example.com/ok.png)');
    expect(json).toContain('![key](img_v3_001)');
    expect(json).toContain('/Users/example/secret.txt');
  });

  it('降级折叠面板 header.title 中的本地图片 Markdown', () => {
    const state = stateFrom([
      {
        type: 'tool_use',
        id: 't1',
        name: 'Bash',
        input: { command: 'echo ![头图](/tmp/hdr.png)' },
      },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false },
    ]);
    const card = renderCard(state) as {
      body?: { elements?: Array<{ header?: { title?: { content?: string } } }> };
    };
    const headerTitle = card.body?.elements?.[0]?.header?.title?.content ?? '';
    expect(headerTitle).not.toContain('![头图](/tmp/hdr.png)');
    expect(headerTitle).toContain('头图');
  });

  it('降级终态「过程详情」面板中的本地图片 Markdown', () => {
    const state = stateFrom([
      { type: 'text', delta: '过程 ![本地](/tmp/proc.png)' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo ![产物](out/a.png)' } },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false },
      { type: 'text', delta: '结论' },
      { type: 'final_text', content: '结论' },
      { type: 'done', terminationReason: 'normal' },
    ]);
    const json = JSON.stringify(renderCard(state));
    expect(json).toContain('过程详情');
    expect(json).not.toContain('![本地](/tmp/proc.png)');
    expect(json).not.toContain('![产物](out/a.png)');
    expect(json).toContain('本地');
    expect(json).toContain('产物');
  });

  it('诊断记录面板等未追踪元素含表格时先降级它们，保住正文表格配额', () => {
    const threeTables = [makeTable(1), makeTable(2), makeTable(3)].join('\n\n');
    const state = stateFrom([
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'fail' } },
      { type: 'tool_result', id: 't1', output: threeTables, isError: true },
      { type: 'text', delta: threeTables },
      { type: 'final_text', content: threeTables },
      { type: 'done', terminationReason: 'normal' },
    ]);
    const card = renderCard(state);
    const mdList = collectMarkdownContents(card);
    const totalTables = mdList.reduce((sum, text) => sum + countMarkdownTables(text), 0);
    expect(totalTables).toBeLessThanOrEqual(CARD_MAX_TABLES);
    const answerMd = mdList.find((text) => text.includes('val_1_a') && !text.includes('**错误输出**')) ?? '';
    expect(countMarkdownTables(answerMd)).toBe(3);
  });

  it('折叠过程说明面板 3 表 + 正文 3 表时优先保留正文表格，整卡总表数不超过 5', () => {
    const processTables = [makeTable(1), makeTable(2), makeTable(3)].join('\n\n');
    const answerTables = [makeTable(4), makeTable(5), makeTable(6)].join('\n\n');
    const state = stateFrom([
      { type: 'text', delta: processTables },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'report' } },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false },
      { type: 'text', delta: answerTables },
      { type: 'final_text', content: answerTables },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const card = renderCard(state);
    const mdList = collectMarkdownContents(card);
    const totalTables = mdList.reduce((sum, text) => sum + countMarkdownTables(text), 0);
    expect(totalTables).toBeLessThanOrEqual(CARD_MAX_TABLES);

    const answerMd = mdList.find((text) => text.includes('val_4_a')) ?? '';
    expect(countMarkdownTables(answerMd)).toBe(3);
    expect(JSON.stringify(card)).toContain('val_1_a');
    expect(JSON.stringify(card)).toContain('val_6_b');
  });

  it('单正文 7 张表时保留前 5 张原生表格，将第 6、7 张转为代码块且数据不丢', () => {
    const sevenTables = Array.from({ length: 7 }, (_, i) => makeTable(i + 1)).join('\n\n');
    const state = stateFrom([
      { type: 'text', delta: sevenTables },
      { type: 'final_text', content: sevenTables },
      { type: 'done', terminationReason: 'normal' },
    ]);

    const card = renderCard(state);
    const mdList = collectMarkdownContents(card);
    const totalTables = mdList.reduce((sum, text) => sum + countMarkdownTables(text), 0);
    expect(totalTables).toBe(CARD_MAX_TABLES);

    const answerMd = mdList.find((text) => text.includes('val_1_a')) ?? '';
    expect(answerMd).toContain('```text\n| 表6A | 表6B |');
    expect(answerMd).toContain('```text\n| 表7A | 表7B |');
    for (let i = 1; i <= 7; i += 1) {
      expect(answerMd).toContain(`val_${i}_a`);
      expect(answerMd).toContain(`val_${i}_b`);
    }
  });
});
