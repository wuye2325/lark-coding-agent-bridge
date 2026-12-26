import { maskEmails } from './mask-email';
import type { Block, RunState, ToolEntry } from './run-state';
import { toolHeaderText } from './tool-render';

export const PROGRESS_MAX_TOOLS = 10;
export const PROGRESS_MAX_CHARS = 16_000;
export const STREAM_MAX_ELEMENT_CHARS = 30_000;

export interface ProgressMarkdownOptions {
  /** Max recent tool lines expanded in the progress card before folding older ones. */
  maxTools?: number;
  /** Hard character budget (after email masking) so setContent never triggers SDK rollover. */
  maxChars?: number;
}

/**
 * Render `RunState` as plain markdown text — used in `messageReply: 'text'`
 * mode where we post the full final reply as a plain markdown message.
 *
 * Differences vs `renderCard`:
 *   - No collapsible panels, no buttons (markdown messages have neither)
 *   - Tool calls collapse to a single short line each (no body)
 *   - No reasoning / thinking output (no place to fold it; would be noise)
 *   - Footer is appended inline at the bottom while running
 */
export function renderText(state: RunState): string {
  const parts: string[] = [];

  for (const block of state.blocks) {
    const piece = renderBlock(block);
    if (piece) parts.push(piece);
  }

  const tail = terminalOrFooterLine(state);
  if (tail) parts.push(tail);

  // Strip raw emails so the Feishu tenant audit doesn't reject the message
  // (see mask-email.ts). Never removes content, so emptiness checks upstream
  // still behave.
  return maskEmails(parts.join('\n\n'));
}

/**
 * Render `RunState` for the streaming `markdown` progress card.
 *
 * Unlike `renderText`, this applies both on running updates and on the final
 * flush of the progress stream so a long task (hundreds of tool calls or
 * lengthy intermediate prose) stays readable in one screen and strictly below
 * Feishu's 30k markdown element cap (preventing SDK rollover card spam).
 */
export function renderProgressMarkdown(
  state: RunState,
  options: ProgressMarkdownOptions = {},
): string {
  const maxTools = Math.max(0, options.maxTools ?? PROGRESS_MAX_TOOLS);
  const maxChars = Math.max(1, options.maxChars ?? PROGRESS_MAX_CHARS);

  const rawTail = terminalOrFooterLine(state);
  const tail = rawTail ? maskEmails(rawTail) : '';
  const allBlocks = state.blocks;

  // Stage 1: fold older tools beyond `maxTools`, keep all text blocks.
  const firstPass = assembleProgress(allBlocks, tail, {
    maxVisibleTools: maxTools,
    omitEarlierTextCount: 0,
  });
  if (firstPass.length <= maxChars) return firstPass;

  // Stage 2: omit earlier non-final text blocks one by one.
  const textBlockCount = allBlocks.filter((b) => b.kind === 'text' && b.content.trim()).length;
  const maxOmittableTexts = Math.max(0, textBlockCount - 1);
  for (let omitTexts = 1; omitTexts <= maxOmittableTexts; omitTexts++) {
    const candidate = assembleProgress(allBlocks, tail, {
      maxVisibleTools: maxTools,
      omitEarlierTextCount: omitTexts,
    });
    if (candidate.length <= maxChars) return candidate;
  }

  // Stage 3: tighten visible tool lines (down to 3, then 0 = single folded summary line).
  const tightToolBudgets = [Math.min(3, maxTools), 0].filter((n, i, arr) => n < maxTools && arr.indexOf(n) === i);
  for (const toolBudget of tightToolBudgets) {
    const candidate = assembleProgress(allBlocks, tail, {
      maxVisibleTools: toolBudget,
      omitEarlierTextCount: maxOmittableTexts,
    });
    if (candidate.length <= maxChars) return candidate;
  }

  // Stage 4: hard-cap the remaining latest text block (preserving tail + fence balance).
  return assembleHardCappedProgress(allBlocks, tail, maxOmittableTexts, maxChars);
}

function terminalOrFooterLine(state: RunState): string | undefined {
  if (state.terminal === 'interrupted') {
    return '_⏹ 已被中断_';
  }
  if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    if (state.timeoutStage === 'tool') {
      return `_⏱ 工具执行 ${mins} 分钟无响应，已自动终止_`;
    }
    if (state.timeoutStage === 'response') {
      return `_⏱ 模型 ${mins} 分钟无响应，已自动终止_`;
    }
    return `_⏱ ${mins} 分钟无响应,已自动终止_`;
  }
  if (state.terminal === 'error' && state.errorMsg) {
    const retryNote = state.errorRetryAttempts
      ? `\n已自动重试 ${state.errorRetryAttempts} 次仍未连通。`
      : '';
    return `⚠️ agent 失败:${state.errorMsg}${retryNote}`;
  }
  if (state.terminal === 'running' && state.footer) {
    return footerLine(state.footer);
  }
  return undefined;
}

function assembleProgress(
  blocks: readonly Block[],
  maskedTail: string,
  opts: { maxVisibleTools: number; omitEarlierTextCount: number },
): string {
  const toolIndices: number[] = [];
  const nonEmptyTextIndices: number[] = [];
  blocks.forEach((b, idx) => {
    if (b.kind === 'tool') toolIndices.push(idx);
    else if (b.content.trim()) nonEmptyTextIndices.push(idx);
  });

  const hiddenToolCount = Math.max(0, toolIndices.length - opts.maxVisibleTools);
  const hiddenToolIndexSet = new Set(toolIndices.slice(0, hiddenToolCount));
  const hiddenTools = toolIndices
    .slice(0, hiddenToolCount)
    .map((idx) => (blocks[idx] as Extract<Block, { kind: 'tool' }>).tool);

  const omittedTextIndexSet = new Set(nonEmptyTextIndices.slice(0, opts.omitEarlierTextCount));

  const parts: string[] = [];
  let insertedToolSummary = false;
  let insertedTextSummary = false;

  blocks.forEach((block, idx) => {
    if (block.kind === 'tool') {
      if (hiddenToolIndexSet.has(idx)) {
        if (!insertedToolSummary) {
          parts.push(foldedToolsLine(hiddenTools));
          insertedToolSummary = true;
        }
        return;
      }
      parts.push(toolLine(block.tool));
      return;
    }

    const trimmed = block.content.trim();
    if (!trimmed) return;
    if (omittedTextIndexSet.has(idx)) {
      if (!insertedTextSummary) {
        parts.push(`> _…已省略前面 ${opts.omitEarlierTextCount} 段过程说明_`);
        insertedTextSummary = true;
      }
      return;
    }
    parts.push(trimmed);
  });

  const maskedParts = parts.map((p) => maskEmails(p));
  if (maskedTail) maskedParts.push(maskedTail);
  return maskedParts.join('\n\n');
}

function assembleHardCappedProgress(
  blocks: readonly Block[],
  maskedTail: string,
  omitEarlierTextCount: number,
  maxChars: number,
): string {
  const tools = blocks
    .filter((b): b is Extract<Block, { kind: 'tool' }> => b.kind === 'tool')
    .map((b) => b.tool);
  const nonEmptyTexts = blocks
    .filter((b): b is Extract<Block, { kind: 'text' }> => b.kind === 'text' && b.content.trim().length > 0)
    .map((b) => maskEmails(b.content.trim()));

  const prefixParts: string[] = [];
  if (tools.length > 0) prefixParts.push(maskEmails(foldedToolsLine(tools)));
  if (omitEarlierTextCount > 0) {
    prefixParts.push(`> _…已省略前面 ${omitEarlierTextCount} 段过程说明_`);
  }

  const latestText = nonEmptyTexts.at(-1) ?? '';
  const tailPart = maskedTail;

  const fixedParts = [...prefixParts, ...(tailPart ? [tailPart] : [])];
  const fixedJoined = fixedParts.join('\n\n');

  if (!latestText) {
    return hardSlice(fixedJoined, maxChars);
  }

  const overhead = fixedJoined ? fixedJoined.length + 2 : 0;
  const availableForText = maxChars - overhead;
  if (availableForText <= 32) {
    // Budget is too small to keep prefixes alongside text; prioritize tail text + status.
    const tailOverhead = tailPart ? tailPart.length + 2 : 0;
    const textBudget = maxChars - tailOverhead;
    if (textBudget <= 0) return hardSlice(tailPart, maxChars);
    const trimmedLatest = keepTailWithFenceBalance(latestText, textBudget);
    return hardSlice(tailPart ? `${trimmedLatest}\n\n${tailPart}` : trimmedLatest, maxChars);
  }

  const trimmedLatest = keepTailWithFenceBalance(latestText, availableForText);
  const assembled = [...prefixParts, trimmedLatest, ...(tailPart ? [tailPart] : [])].join('\n\n');
  return hardSlice(assembled, maxChars);
}

function foldedToolsLine(tools: readonly ToolEntry[]): string {
  const total = tools.length;
  const errorCount = tools.filter((t) => t.status === 'error').length;
  const runningCount = tools.filter((t) => t.status === 'running').length;
  const doneCount = total - errorCount - runningCount;
  if (errorCount === 0 && runningCount === 0) {
    return `> _…已折叠前面 ${total} 次工具调用_`;
  }
  const details = [`成功 ${doneCount}`, `异常 ${errorCount}`];
  if (runningCount > 0) details.push(`进行中 ${runningCount}`);
  return `> _…已折叠前面 ${total} 次工具调用（${details.join(' / ')}）_`;
}

function keepTailWithFenceBalance(text: string, budget: number): string {
  if (text.length <= budget) return text;
  if (budget <= 1) return text.slice(-Math.max(0, budget));

  // Reserve room for the omission notice and an optional opening code fence.
  const reserveNotice = (omitted: number, needFence: boolean): string =>
    `_…前面另有 ${omitted} 字已省略…_\n\n${needFence ? '```\n' : ''}`;

  // Multi-pass convergence so the reported omitted count matches the actual slice.
  let sliceLen = Math.max(0, budget - 40);
  let result = '';
  for (let pass = 0; pass < 3; pass++) {
    const tail = sliceLen > 0 ? text.slice(-sliceLen) : '';
    const fenceCount = (tail.match(/```/g) ?? []).length;
    const needFence = fenceCount % 2 === 1;
    const omitted = Math.max(1, text.length - tail.length);
    const notice = reserveNotice(omitted, needFence);
    const maxTail = budget - notice.length;
    if (maxTail <= 0) {
      result = hardSlice(notice.trim(), budget);
      break;
    }
    if (tail.length <= maxTail) {
      result = `${notice}${tail}`;
      if (tail.length === maxTail) break;
    }
    sliceLen = maxTail;
  }
  return result.length <= budget ? result : hardSlice(result, budget);
}

function hardSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function renderBlock(block: Block): string {
  if (block.kind === 'text') {
    return block.content.trim();
  }
  return toolLine(block.tool);
}

/**
 * One-line summary for a tool call:
 *   `> ⏳ **Bash** — git status`
 *   `> ✅ **Read** — ~/code/foo.ts`
 * Reuses `toolHeaderText` so the format matches the card mode header.
 */
function toolLine(tool: ToolEntry): string {
  return `> ${toolHeaderText(tool)}`;
}

function footerLine(status: 'thinking' | 'tool_running' | 'streaming'): string {
  if (status === 'thinking') return '_🧠 正在思考…_';
  if (status === 'tool_running') return '_🧰 正在调用工具…_';
  return '_✍️ 正在输出…_';
}
