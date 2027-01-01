const REMOTE_IMAGE_TARGET = /^https?:\/\//i;
const FEISHU_IMAGE_KEY = /^img_[A-Za-z0-9_-]+$/;
const IMAGE_MARKDOWN_RE = /!\[([^\]]*)\]\(([^)\n]*)\)/g;

/** 识别围栏代码块的开/闭标记（允许前导 0-3 空格，闭合须同字符且长度不少于开围栏）。 */
function nextFenceState(current: string | null, rawLine: string): string | null {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (current) {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === current[0] && close[1]!.length >= current.length) {
      return null;
    }
    return current;
  }
  const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (open && (open[1]![0] !== '`' || !open[2]!.includes('`'))) {
    return open[1]!;
  }
  return null;
}

/** 返回文本末尾尚未闭合的代码围栏信息；无未闭合围栏时返回 null。 */
export function openFenceAtEnd(text: string): { marker: string; info: string } | null {
  if (!text) return null;
  let fence: { marker: string; info: string } | null = null;
  for (const rawLine of text.split('\n')) {
    const updated = nextFenceState(fence?.marker ?? null, rawLine);
    if (!fence && updated !== null) {
      const info = rawLine.replace(/\r$/, '').trimStart().slice(updated.length);
      fence = { marker: updated, info };
    } else if (fence && updated === null) {
      fence = null;
    }
  }
  return fence;
}

function isLocalImageTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  return !REMOTE_IMAGE_TARGET.test(trimmed) && !FEISHU_IMAGE_KEY.test(trimmed);
}

/**
 * 飞书卡片会把非 http(s) / 非 img_key 的 Markdown 图片解析为非法 image_key，
 * 触发 230099 / 200570 拒收整张卡片；此处在围栏代码块外将其降级为 alt 或路径文本。
 */
export function stripLocalImageMarkdown(text: string): string {
  if (!text.includes('![')) return text;
  const lines = text.split('\n');
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const updatedFence = nextFenceState(fence, line);
    if (fence !== null || updatedFence !== null) {
      fence = updatedFence;
      continue;
    }
    if (!line.includes('![')) continue;
    lines[i] = line.replace(IMAGE_MARKDOWN_RE, (match, rawAlt: string, rawTarget: string) => {
      const target = rawTarget
        .trim()
        .replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '')
        .trim()
        .replace(/^<(.*)>$/, '$1')
        .trim();
      if (!isLocalImageTarget(target)) return match;
      return rawAlt.trim() || target;
    });
  }
  return lines.join('\n');
}

/** 飞书单张卡片实测最多允许 5 个 Markdown 表格（含折叠面板内表格）。 */
export const CARD_MAX_TABLES = 5;

const TABLE_DELIMITER_CELL_RE = /^\s*:?-+:?\s*$/;

interface TableSpan {
  start: number;
  end: number;
}

function hasClosingBacktickRun(text: string, start: number, length: number): boolean {
  for (let index = start; index < text.length;) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (text[end] === '`') end += 1;
    if (end - index === length) return true;
    index = end;
  }
  return false;
}

function gfmTableCells(rawLine: string): string[] | null {
  const normalized = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (normalized.startsWith('    ') || normalized.startsWith('\t')) return null;
  const text = normalized.trim();
  if (!text) return null;

  const cells: string[] = [];
  let cell = '';
  let separators = 0;
  let codeRun = 0;
  for (let index = 0; index < text.length;) {
    const ch = text[index]!;
    if (ch === '\\' && index + 1 < text.length) {
      cell += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === '`') {
      let end = index + 1;
      while (text[end] === '`') end += 1;
      const len = end - index;
      if (codeRun === len) codeRun = 0;
      else if (codeRun === 0 && hasClosingBacktickRun(text, end, len)) codeRun = len;
      cell += text.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '|' && codeRun === 0) {
      cells.push(cell);
      cell = '';
      separators += 1;
      index += 1;
      continue;
    }
    cell += ch;
    index += 1;
  }
  if (separators === 0) return null;
  cells.push(cell);
  if (cells[0]!.trim() === '') cells.shift();
  if (cells.at(-1)?.trim() === '') cells.pop();
  return cells.length > 0 ? cells : null;
}

function locateMarkdownTables(text: string): TableSpan[] {
  if (!text) return [];
  const lines = text.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }

  const spans: TableSpan[] = [];
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const updatedFence = nextFenceState(fence, line);
    if (fence !== null || updatedFence !== null) {
      fence = updatedFence;
      continue;
    }
    if (index + 1 >= lines.length) continue;
    const nextLine = lines[index + 1]!;
    const header = gfmTableCells(line);
    const delimiter = gfmTableCells(nextLine);
    const isTable = Boolean(
      header &&
      delimiter &&
      header.length === delimiter.length &&
      delimiter.every((cell) => TABLE_DELIMITER_CELL_RE.test(cell)),
    );
    if (!isTable) continue;

    const start = offsets[index]!;
    let lastRow = index + 1;
    while (lastRow + 1 < lines.length && gfmTableCells(lines[lastRow + 1]!)) {
      lastRow += 1;
    }
    const endLine = lines[lastRow]!.replace(/\r$/, '');
    const end = offsets[lastRow]! + endLine.length;
    spans.push({ start, end });
    index = lastRow;
  }
  return spans;
}

export function countMarkdownTables(text: string): number {
  return locateMarkdownTables(text).length;
}

function wrapInCodeFence(block: string): string {
  const matches = block.match(/`+/g) ?? [];
  const maxRun = matches.reduce((max, m) => Math.max(max, m.length), 2);
  const fence = '`'.repeat(maxRun + 1);
  return `${fence}text\n${block}\n${fence}`;
}

/** 保留前 maxTables 张原生 GFM 表格，超出上限的表格包裹为代码块避免触发 230099 / 11310。 */
export function capMarkdownTables(
  text: string,
  maxTables = CARD_MAX_TABLES,
): { content: string; convertedTables: number; retainedTables: number } {
  const limit = Math.max(0, maxTables);
  const spans = locateMarkdownTables(text);
  if (spans.length <= limit) {
    return { content: text, retainedTables: spans.length, convertedTables: 0 };
  }
  const toConvert = spans.slice(limit);
  let out = '';
  let cursor = 0;
  for (const span of toConvert) {
    out += text.slice(cursor, span.start);
    out += wrapInCodeFence(text.slice(span.start, span.end));
    cursor = span.end;
  }
  out += text.slice(cursor);
  return {
    content: out,
    retainedTables: limit,
    convertedTables: toConvert.length,
  };
}

function splitChunkByMaxChars(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const lines = text.split('\n');
  const out: string[] = [];
  let buf: string[] = [];
  let bufLen = 0;
  let fence: { marker: string; info: string } | null = null;

  const flush = (): void => {
    if (buf.length === 0) return;
    let chunk = buf.join('\n');
    if (fence) chunk += `\n${fence.marker}`;
    out.push(chunk);
    buf = [];
    bufLen = 0;
    if (fence) {
      const reopen = `${fence.marker}${fence.info}`;
      buf.push(reopen);
      bufLen = reopen.length;
    }
  };

  for (const line of lines) {
    const updatedFence = nextFenceState(fence?.marker ?? null, line);
    const closingFence = Boolean(fence && updatedFence === null);

    if (closingFence) {
      const sep = buf.length > 0 ? 1 : 0;
      if (bufLen + sep + line.length > maxChars && buf.length > 0) flush();
      buf.push(line);
      bufLen += (buf.length > 1 ? 1 : 0) + line.length;
      fence = null;
      continue;
    }

    if (line.length === 0) {
      const reserveClose = fence ? fence.marker.length + 1 : 0;
      const sep = buf.length > 0 ? 1 : 0;
      if (bufLen + sep + reserveClose > maxChars && buf.length > 0) flush();
      buf.push('');
      bufLen += buf.length > 1 ? 1 : 0;
    } else {
      let rest = line;
      while (rest.length > 0) {
        const reserveClose = fence ? fence.marker.length + 1 : 0;
        const sep = buf.length > 0 ? 1 : 0;
        const avail = maxChars - bufLen - sep - reserveClose;
        if (avail <= 0) {
          flush();
          if (maxChars - bufLen - (buf.length > 0 ? 1 : 0) - reserveClose <= 0) {
            // maxChars 极小连重开围栏都放不下时直接兜底写入，避免死循环。
            buf.push(rest);
            bufLen += (buf.length > 1 ? 1 : 0) + rest.length;
            break;
          }
          continue;
        }
        if (rest.length <= avail) {
          buf.push(rest);
          bufLen += sep + rest.length;
          break;
        }
        if (buf.length > (fence ? 1 : 0)) {
          flush();
          continue;
        }
        const piece = rest.slice(0, avail);
        buf.push(piece);
        bufLen += sep + piece.length;
        rest = rest.slice(avail);
        flush();
      }
    }

    if (!fence && updatedFence !== null) {
      const trimmed = line.trimStart();
      const info = trimmed.slice(updatedFence.length);
      fence = { marker: updatedFence, info };
    }
  }
  flush();
  return out;
}

/** 先按单卡表格上限在表头边界切分，再按 maxChars 切分并保持跨段代码围栏成对闭合。 */
export function splitMarkdownForCardChunks(
  text: string,
  opts: { maxChars?: number; maxTables?: number } = {},
): string[] {
  if (!text) return [];
  const maxChars = Math.max(1, opts.maxChars ?? 28_000);
  const maxTables = Math.max(1, opts.maxTables ?? CARD_MAX_TABLES);

  const spans = locateMarkdownTables(text);
  const tableChunks: string[] = [];
  if (spans.length <= maxTables) {
    tableChunks.push(text);
  } else {
    let from = 0;
    for (let index = maxTables; index < spans.length; index += maxTables) {
      const splitAt = spans[index]!.start;
      tableChunks.push(text.slice(from, splitAt).replace(/\n+$/, ''));
      from = splitAt;
    }
    tableChunks.push(text.slice(from));
  }

  return tableChunks.flatMap((part) => splitChunkByMaxChars(part, maxChars)).filter((part) => part.length > 0);
}
