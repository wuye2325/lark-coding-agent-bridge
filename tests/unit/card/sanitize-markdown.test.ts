import { describe, expect, it } from 'vitest';
import {
  CARD_MAX_TABLES,
  capMarkdownTables,
  countMarkdownTables,
  splitMarkdownForCardChunks,
  stripLocalImageMarkdown,
} from '../../../src/card/sanitize-markdown.js';

describe('stripLocalImageMarkdown', () => {
  it('降级各类本地图片路径与 data URI，有 alt 留 alt，无 alt 留路径', () => {
    const cases: Array<[string, string]> = [
      ['![截图](/tmp/x.png)', '截图'],
      ['![相对](./a.png)', '相对'],
      ['![上级](../dir/b.jpg)', '上级'],
      ['![裸相对](06-log/shot.png)', '裸相对'],
      ['![家目录](~/pics/c.webp)', '家目录'],
      ['![file协议](file:///tmp/d.png)', 'file协议'],
      ['![Win反斜杠](C:\\Users\\a\\e.png)', 'Win反斜杠'],
      ['![Win正斜杠](C:/Users/a/f.png)', 'Win正斜杠'],
      ['![UNC](\\\\srv\\share\\g.png)', 'UNC'],
      ['![内联数据](data:image/png;base64,abc123)', '内联数据'],
      ['![](/tmp/no-alt.png)', '/tmp/no-alt.png'],
      ['![带标题](</tmp/with space.png> "标题")', '带标题'],
      ['![单引号标题](/tmp/single.png \'标题\')', '单引号标题'],
    ];
    for (const [input, expected] of cases) {
      expect(stripLocalImageMarkdown(input)).toBe(expected);
    }
  });

  it('保留远程图片、Feishu img_key、空目标、普通链接与裸本地路径', () => {
    const kept = [
      '![远程https](https://example.com/a.png)',
      '![远程http](http://example.com/b.png)',
      '![飞书key](img_v3_02ab_1234-5678)',
      '![空目标]()',
      '[普通链接](/tmp/x.png)',
      '读取了 /Users/example/private/secret.txt',
    ];
    for (const sample of kept) {
      expect(stripLocalImageMarkdown(sample)).toBe(sample);
    }
    expect(stripLocalImageMarkdown('![协议相对](//cdn.example.com/c.png)')).toBe('协议相对');
  });

  it('跳过围栏代码块中的本地图片示例，兼容反引号与波浪线长度闭合规则', () => {
    const md = [
      '外层 ![外图](/tmp/out.png)',
      '```md',
      '![示例](/tmp/in-fence.png)',
      '~~~',
      '仍未闭合 ![仍在](/tmp/still-in.png)',
      '```',
      '  ~~~',
      '![波浪线内](/tmp/tilde.png)',
      '~~~~',
      '外层2 ![外图2](logs/out2.png)',
    ].join('\n');
    expect(stripLocalImageMarkdown(md)).toBe([
      '外层 外图',
      '```md',
      '![示例](/tmp/in-fence.png)',
      '~~~',
      '仍未闭合 ![仍在](/tmp/still-in.png)',
      '```',
      '  ~~~',
      '![波浪线内](/tmp/tilde.png)',
      '~~~~',
      '外层2 外图2',
    ].join('\n'));
  });
});

function makeTable(index: number, opts: { outerPipes?: boolean; crlf?: boolean } = {}): string {
  const nl = opts.crlf ? '\r\n' : '\n';
  if (opts.outerPipes === false) {
    return [`表${index}列A | 表${index}列B`, '--- | ---:', `v${index}a | v${index}b`].join(nl);
  }
  return [`| 表${index}列A | 表${index}列B |`, '| --- | ---: |', `| v${index}a | v${index}b |`].join(nl);
}

describe('countMarkdownTables', () => {
  it('准确统计标准表、省略外围竖线表、单列表、转义竖线与行内代码竖线并兼容 CRLF', () => {
    const sample = [
      makeTable(1),
      '',
      makeTable(2, { outerPipes: false }),
      '',
      '| 单列 |\r\n| :---: |\r\n| 值1 |\r\n| --- |',
      '',
      '| A \\| B | ``x | y`` |\r\n| --- | --- |\r\n| 1 | 2 |',
    ].join('\n');
    expect(CARD_MAX_TABLES).toBe(5);
    expect(countMarkdownTables(sample)).toBe(4);
  });

  it('跳过围栏代码块、缩进代码、Setext 标题与普通含竖线文本', () => {
    const sample = [
      '二级标题',
      '---',
      '',
      '段落文字',
      '---',
      '',
      '这是普通文字 | 不是表格',
      '下一行也不是分隔行',
      '```md',
      makeTable(1),
      '```',
      '    | 缩进A | 缩进B |',
      '    | --- | --- |',
      '\t| TabA | TabB |',
      '\t| --- | --- |',
      makeTable(2),
    ].join('\n');
    expect(countMarkdownTables(sample)).toBe(1);
    expect(countMarkdownTables('二级标题\n---')).toBe(0);
    expect(countMarkdownTables('段落文字\n---')).toBe(0);
  });
});

describe('capMarkdownTables', () => {
  it('不超过 5 张时原样返回，超过 5 张时保留前 5 张并将第 6+ 张包裹进代码块', () => {
    const five = Array.from({ length: 5 }, (_, i) => makeTable(i + 1)).join('\n\n');
    expect(capMarkdownTables(five)).toEqual({
      content: five,
      retainedTables: 5,
      convertedTables: 0,
    });

    const seven = [
      ...Array.from({ length: 6 }, (_, i) => makeTable(i + 1)),
      '| 表7含反引号 | 值 |\n| --- | --- |\n| ```x``` | ok |',
    ].join('\n\n');
    const capped = capMarkdownTables(seven);
    expect(capped.retainedTables).toBe(5);
    expect(capped.convertedTables).toBe(2);
    expect(countMarkdownTables(capped.content)).toBe(5);
    expect(capped.content).toContain('```text\n| 表6列A | 表6列B |');
    expect(capped.content).toContain('````text\n| 表7含反引号 | 值 |');
    expect(capped.content).toContain('| ```x``` | ok |');
  });
});

describe('splitMarkdownForCardChunks', () => {
  it('按 5 张表格边界切分且绝不拆断表头与分隔行', () => {
    const eleven = Array.from({ length: 11 }, (_, i) => makeTable(i + 1)).join('\n\n');
    const chunks = splitMarkdownForCardChunks(eleven, { maxChars: 28_000, maxTables: 5 });
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => countMarkdownTables(c))).toEqual([5, 5, 1]);
    expect(chunks[0]).toContain('| 表5列A | 表5列B |\n| --- | ---: |\n| v5a | v5b |');
    expect(chunks[1]).toContain('| 表6列A | 表6列B |\n| --- | ---: |\n| v6a | v6b |');
    expect(chunks[2]).toContain('| 表11列A | 表11列B |\n| --- | ---: |\n| v11a | v11b |');
  });

  it('超过 maxChars 时按行切分并在跨段处自动闭合与重开代码围栏', () => {
    const body = [
      '前导说明',
      '```ts',
      ...Array.from({ length: 12 }, (_, i) => `const line_${i} = "${'x'.repeat(20)}";`),
      '```',
      '结尾说明',
    ].join('\n');
    const chunks = splitMarkdownForCardChunks(body, { maxChars: 160, maxTables: 5 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(160);
      expect((chunk.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(chunks[0]).toContain('前导说明');
    expect(chunks.at(-1)).toContain('结尾说明');
    expect(chunks.join('\n')).toContain('const line_0');
    expect(chunks.join('\n')).toContain('const line_11');
  });

  it('围栏代码块内的超长单行切分后每段均保持成对代码围栏且无丢字', () => {
    const payload = 'a'.repeat(350);
    const body = `\`\`\`ts\n${payload}\n\`\`\``;
    const chunks = splitMarkdownForCardChunks(body, { maxChars: 120, maxTables: 5 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
      expect(chunk.startsWith('```ts\n')).toBe(true);
      expect(chunk.endsWith('\n```')).toBe(true);
      expect((chunk.match(/```/g) ?? []).length).toBe(2);
    }
    const restored = chunks
      .map((chunk) => chunk.replace(/^```ts\n/, '').replace(/\n```$/, ''))
      .join('');
    expect(restored).toBe(payload);
  });
});
