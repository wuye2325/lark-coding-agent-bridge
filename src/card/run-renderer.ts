import { extractWrittenFilesFromChanges, normalizeFileChanges } from '../agent/file-change';
import {
  calloutBox,
  cardBody,
  collapsibleSection,
  HR,
  standardIcon,
  type CardIconToken,
} from './cardkit-primitives';
import { deepMaskEmails, maskEmails } from './mask-email';
import {
  CARD_MAX_TABLES,
  capMarkdownTables,
  countMarkdownTables,
  openFenceAtEnd,
  splitMarkdownForCardChunks,
  stripLocalImageMarkdown,
} from './sanitize-markdown';
import { terminalActionElements } from './terminal-actions';
import type { TerminalActionDeclaration } from './terminal-actions';
import type { Block, FooterStatus, RunState, ToolEntry } from './run-state';
import { toolBodyMd, toolHeaderText } from './tool-render';

const REASONING_MAX = 1500;
const COLLAPSE_TOOL_THRESHOLD = 3;
export const CARD_BUDGET_BYTES = 22_000;
const PROCESS_DETAIL_MAX_BYTES = 6_000;
const PROCESS_TEXT_ITEM_MAX_CHARS = 1_500;
const CARD_OVERFLOW_CHUNK_MAX_CHARS = 12_000;
const WRITTEN_FILES_BUDGET_BYTES = 2_500;
const WRITTEN_FILE_PATH_MAX = 80;

interface ToolGroup {
  kind: 'tools';
  tools: ToolEntry[];
}
interface TextGroup {
  kind: 'text';
  content: string;
}
type Group = ToolGroup | TextGroup;

export interface RunCardRenderOptions {
  signCallback?: (action: string) => string;
  signTerminalAction?: (prompt: string) => string;
  terminalActions?: TerminalActionDeclaration;
  terminalActionsMode?: 'auto' | 'off';
  cwd?: string;
  agentName?: string;
  workspaceName?: string;
  runTopic?: string;
  durationMs?: number;
  writtenFiles?: string[];
  firstToolError?: ToolEntry;
  showToolDetails?: boolean;
  interruptedNotice?: string;
  contextUsage?: { used: number; limit?: number };
}

interface MarkdownElement {
  tag: 'markdown';
  content: string;
  text_size?: string;
}

export interface RenderedRunCardResult {
  card: object;
  overflowChunks: string[];
}

type ProcessDetailItem =
  | { kind: 'tool'; tool: ToolEntry }
  | { kind: 'text'; content: string };

interface CardBudgetRefs {
  elements: object[];
  toolElements: object[];
  toolCount: number;
  processDetailsElement?: object;
  processSummary?: string;
  textElements: Array<{ element: MarkdownElement; content: string }>;
  answerElement?: MarkdownElement;
  reasoningElement?: object;
  writtenFilesElement?: object;
  writtenFiles?: string[];
  agentError?: { element: MarkdownElement; prefix: string; body: string };
}

export function renderCard(state: RunState, options: RunCardRenderOptions = {}): object {
  return renderCardInternal(state, options, false).card;
}

/** 渲染卡片并保留超出 22KB 预算的正文续发分片（按代码围栏与表格边界切分并脱敏邮箱）。 */
export function renderCardWithOverflow(
  state: RunState,
  options: RunCardRenderOptions = {},
): RenderedRunCardResult {
  return renderCardInternal(state, options, true);
}

function renderCardInternal(
  state: RunState,
  options: RunCardRenderOptions,
  collectOverflow: boolean,
): RenderedRunCardResult {
  const elements: object[] = [];
  const toolElements: object[] = [];
  const textElements: Array<{ element: MarkdownElement; content: string }> = [];
  let reasoningElement: object | undefined;
  let processDetailsElement: object | undefined;
  let processSummary: string | undefined;
  let writtenFilesElement: object | undefined;
  let agentError: { element: MarkdownElement; prefix: string; body: string } | undefined;
  let toolCount = 0;
  const showRunMetadata =
    options.agentName !== undefined ||
    options.workspaceName !== undefined ||
    options.runTopic !== undefined ||
    options.durationMs !== undefined;

  const resultContentStart = elements.length;

  if (state.terminal === 'running') {
    if (state.reasoning.content) {
      reasoningElement = reasoningPanel(state.reasoning.content, state.reasoning.active);
      elements.push(reasoningElement);
    }

    for (const group of groupBlocks(state.blocks)) {
      if (group.kind === 'text') {
        if (group.content.trim()) {
          const element = markdown(group.content);
          textElements.push({ element, content: group.content });
          elements.push(element);
        }
      } else {
        const rendered = renderToolGroup(group.tools, false);
        toolElements.push(...rendered);
        elements.push(...rendered);
        toolCount += group.tools.length;
      }
    }
  } else {
    const answerBlockIndex = findAnswerBlockIndex(state.blocks, state.finalText);
    const processItems: ProcessDetailItem[] = [];
    let processTextCount = 0;
    let answerBlockContent: string | undefined;

    for (let i = 0; i < state.blocks.length; i += 1) {
      const block = state.blocks[i]!;
      if (i === answerBlockIndex && block.kind === 'text') {
        answerBlockContent = block.content;
      } else if (block.kind === 'tool') {
        processItems.push({ kind: 'tool', tool: block.tool });
        toolCount += 1;
      } else if (block.kind === 'text' && block.content.trim()) {
        processItems.push({ kind: 'text', content: block.content.trim() });
        processTextCount += 1;
      }
    }

    if (processItems.length > 0) {
      const built = buildProcessDetailsPanel(processItems, toolCount, processTextCount);
      processDetailsElement = built.panel;
      processSummary = built.summary;
      elements.push(processDetailsElement);
    }

    if (answerBlockContent !== undefined) {
      const element = markdown(answerBlockContent);
      textElements.push({ element, content: answerBlockContent });
      elements.push(element);
    }
  }

  const writtenFiles = options.writtenFiles ?? writtenFilesFromState(state);

  const showToolDetails = options.showToolDetails !== false;
  const firstToolError = showToolDetails
    ? options.firstToolError ?? firstToolErrorFromState(state)
    : undefined;

  if (state.terminal === 'interrupted') {
    const notice = options.interruptedNotice ?? '**运行已被中断**';
    elements.push(calloutBox('grey', [noteMd(`<font color='grey'>${notice}</font>`)]));
  } else if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    const detail =
      state.timeoutStage === 'tool'
        ? `已自动终止：工具执行 ${mins} 分钟无响应`
        : state.timeoutStage === 'response'
          ? `已自动终止：模型 ${mins} 分钟无响应`
          : `已自动终止：${mins} 分钟无响应`;
    elements.push(calloutBox('grey', [noteMd(`<font color='grey'>${detail}</font>`)]));
  } else if (state.terminal === 'error' && state.errorMsg) {
    const prefix = "<font color='grey'>**Agent 运行失败**</font>：";
    const retryNote = state.errorRetryAttempts
      ? `\n<font color='grey'>已自动重试 ${state.errorRetryAttempts} 次仍未连通。</font>`
      : '';
    const body = `${state.errorMsg}${retryNote}`;
    const element = noteMd(`${prefix}${body}`);
    agentError = { element, prefix, body };
    elements.push(calloutBox('grey', [element]));
  } else if (state.terminal === 'done' && elements.length === resultContentStart && writtenFiles.length === 0) {
    elements.push(noteMd('_（未返回内容）_'));
  }

  const hasContentAbove = elements.length > resultContentStart;
  const footerElements: object[] = [];

  if (state.terminal === 'running') {
    if (state.footer) footerElements.push(footerStatus(state.footer, state.silentWaitSeconds));
    footerElements.push(stopButton(options));
  } else if (state.terminal === 'done' && options.terminalActionsMode !== 'off') {
    footerElements.push(...terminalActionElements(options.terminalActions, options.signTerminalAction));
  }

  if (writtenFiles.length > 0) {
    writtenFilesElement = writtenFilesPanel(writtenFiles);
    footerElements.push(writtenFilesElement);
  }

  if (state.terminal !== 'running' && firstToolError) {
    footerElements.push(toolErrorPanel(firstToolError));
  }

  if (state.terminal === 'error' && state.errorDetail) {
    footerElements.push(errorDetailPanel(state.errorDetail));
  }

  // Agent 身份、工作区与处理时长置于卡片底部的弱化元信息行。
  const metaElement = runMetaElement(state, options);
  if (metaElement) footerElements.push(metaElement);

  if (hasContentAbove && footerElements.length > 0) {
    elements.push(HR);
  }
  elements.push(...footerElements);

  // Mask raw emails across every text field so the Feishu tenant audit doesn't
  // reject the (streamed) card with a 400 EMAIL_ADDRESS — see mask-email.ts.
  const card = {
    schema: '2.0',
    ...(showRunMetadata ? { header: runHeader(state, options, writtenFiles.length) } : {}),
    config: {
      streaming_mode: state.terminal === 'running',
      summary: { content: summaryText(state) },
    },
    body: cardBody(elements),
  };
  const answerElement = findAnswerElement(textElements, state.finalText);
  const refs: CardBudgetRefs = {
    elements,
    toolElements,
    toolCount,
    ...(processDetailsElement ? { processDetailsElement, processSummary } : {}),
    textElements,
    answerElement,
    ...(reasoningElement ? { reasoningElement } : {}),
    ...(writtenFilesElement && writtenFiles.length > 0 ? { writtenFilesElement, writtenFiles } : {}),
    ...(agentError ? { agentError } : {}),
  };
  sanitizeCardMarkdown(card, refs);
  const rawAnswerContent = refs.answerElement?.content;
  enforceCardTableBudget(card, refs);
  return fitCardPayload(card, refs, collectOverflow, rawAnswerContent);
}

export function writtenFilesFromState(state: RunState): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const addFile = (path: unknown): void => {
    if (typeof path !== 'string' || path.length === 0 || seen.has(path)) return;
    seen.add(path);
    files.push(path);
  };
  for (const block of state.blocks) {
    if (block.kind !== 'tool' || block.tool.status !== 'done') continue;
    if (
      Array.isArray(block.tool.writtenFiles) &&
      (block.tool.writtenFiles.length > 0 || block.tool.name === 'file_change')
    ) {
      for (const path of block.tool.writtenFiles) addFile(path);
      continue;
    }
    if (block.tool.name === 'file_change') {
      if (!block.tool.input || typeof block.tool.input !== 'object') continue;
      const changes = (block.tool.input as { changes?: unknown }).changes;
      for (const path of extractWrittenFilesFromChanges(normalizeFileChanges(changes))) {
        addFile(path);
      }
      continue;
    }
    if (block.tool.name !== 'Edit' && block.tool.name !== 'Write' && block.tool.name !== 'NotebookEdit') {
      continue;
    }
    if (!block.tool.input || typeof block.tool.input !== 'object') continue;
    const input = block.tool.input as { file_path?: unknown; notebook_path?: unknown };
    const targetPaths = block.tool.name === 'NotebookEdit'
      ? [input.notebook_path, input.file_path]
      : [input.file_path, input.notebook_path];
    const path = targetPaths.find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    );
    addFile(path);
  }
  return files;
}

export function firstToolErrorFromState(state: RunState): ToolEntry | undefined {
  return toolErrorsFromState(state)[0];
}

function toolErrorsFromState(state: RunState): ToolEntry[] {
  return state.blocks.flatMap((block) =>
    block.kind === 'tool' && block.tool.status === 'error' ? [block.tool] : [],
  );
}

function findAnswerBlockIndex(blocks: readonly Block[], finalText?: string): number {
  const finalAnswer = finalText?.trim();
  let lastNonEmptyTextIndex = -1;
  let lastMatchingIndex = -1;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.kind !== 'text' || !block.content.trim()) continue;
    lastNonEmptyTextIndex = i;
    if (finalAnswer && block.content.includes(finalAnswer)) {
      lastMatchingIndex = i;
    }
  }
  return lastMatchingIndex >= 0 ? lastMatchingIndex : lastNonEmptyTextIndex;
}

function findAnswerElement(
  textElements: Array<{ element: MarkdownElement; content: string }>,
  finalText?: string,
): MarkdownElement | undefined {
  const finalAnswer = finalText?.trim();
  const match = finalAnswer
    ? [...textElements].reverse().find(({ content }) => content.includes(finalAnswer))
    : undefined;
  return match?.element ?? textElements.at(-1)?.element;
}

function collectMarkdownElements(node: unknown, out: MarkdownElement[] = []): MarkdownElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectMarkdownElements(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (rec.tag === 'markdown' && typeof rec.content === 'string') {
    out.push(rec as unknown as MarkdownElement);
  }
  if (rec.header && typeof rec.header === 'object') collectMarkdownElements(rec.header, out);
  if (rec.title && typeof rec.title === 'object') collectMarkdownElements(rec.title, out);
  if (Array.isArray(rec.elements)) collectMarkdownElements(rec.elements, out);
  if (Array.isArray(rec.columns)) collectMarkdownElements(rec.columns, out);
  return out;
}

/** 降级卡片正文与嵌套元素内的本地图片 Markdown，同步刷新载荷预算引用。 */
function sanitizeCardMarkdown(
  card: { body: { elements: object[] } },
  refs: CardBudgetRefs,
): void {
  for (const el of collectMarkdownElements(card.body.elements)) {
    if (el.content.includes('![')) {
      el.content = stripLocalImageMarkdown(el.content);
    }
  }
  for (const textRef of refs.textElements) {
    textRef.content = textRef.element.content;
  }
  if (refs.agentError) {
    refs.agentError.body = stripLocalImageMarkdown(refs.agentError.body);
  }
}

function capElementsTables(elements: readonly object[]): void {
  for (const md of collectMarkdownElements(elements)) {
    if (countMarkdownTables(md.content) > 0) {
      md.content = capMarkdownTables(md.content, 0).content;
    }
  }
}

/** 飞书单卡最多 5 张表格（含折叠面板）；超限时优先收拢工具/过程/诊断表格，保住最终答复。 */
function enforceCardTableBudget(
  card: { body: { elements: object[] } },
  refs: CardBudgetRefs,
): void {
  const countAll = (): number =>
    collectMarkdownElements(card.body.elements).reduce(
      (sum, md) => sum + countMarkdownTables(md.content),
      0,
    );
  if (countAll() <= CARD_MAX_TABLES) return;

  if (refs.processDetailsElement) {
    capElementsTables([refs.processDetailsElement]);
    if (countAll() <= CARD_MAX_TABLES) return;
  }

  if (refs.toolElements.length > 0) {
    capElementsTables(refs.toolElements);
    if (countAll() <= CARD_MAX_TABLES) return;
  }

  if (refs.reasoningElement) {
    capElementsTables([refs.reasoningElement]);
    if (countAll() <= CARD_MAX_TABLES) return;
  }

  const processTexts = refs.textElements.filter(({ element }) => element !== refs.answerElement);
  for (const ref of processTexts) {
    if (countAll() <= CARD_MAX_TABLES) return;
    if (countMarkdownTables(ref.element.content) > 0) {
      ref.element.content = capMarkdownTables(ref.element.content, 0).content;
      ref.content = ref.element.content;
    }
  }

  if (countAll() <= CARD_MAX_TABLES) return;
  if (refs.agentError && countMarkdownTables(refs.agentError.element.content) > 0) {
    refs.agentError.body = capMarkdownTables(refs.agentError.body, 0).content;
    refs.agentError.element.content = `${refs.agentError.prefix}${refs.agentError.body}`;
    if (countAll() <= CARD_MAX_TABLES) return;
  }

  // 先降级其他未追踪元素（如诊断记录/标题），再动正文表格，避免误伤最终答复。
  for (const md of collectMarkdownElements(card.body.elements)) {
    if (countAll() <= CARD_MAX_TABLES) break;
    if (md === refs.answerElement) continue;
    if (countMarkdownTables(md.content) > 0) {
      md.content = capMarkdownTables(md.content, 0).content;
    }
  }

  const answerRef = refs.answerElement
    ? refs.textElements.find(({ element }) => element === refs.answerElement)
    : undefined;
  if (answerRef) {
    const answerTables = countMarkdownTables(answerRef.element.content);
    const nonAnswerTables = countAll() - answerTables;
    const allowedForAnswer = Math.max(0, CARD_MAX_TABLES - nonAnswerTables);
    if (answerTables > allowedForAnswer) {
      answerRef.element.content = capMarkdownTables(answerRef.element.content, allowedForAnswer).content;
      answerRef.content = answerRef.element.content;
    }
  }
}

function fitCardPayload<T extends { body: { elements: object[] }; header?: unknown }>(
  card: T,
  refs: CardBudgetRefs,
  collectOverflow: boolean,
  rawAnswerContent?: string,
): { card: T; overflowChunks: string[] } {
  const measure = (): { masked: T; bytes: number } => {
    const masked = deepMaskEmails(card);
    return { masked, bytes: cardByteLength(masked) };
  };
  let overflowChunks: string[] = [];
  let current = measure();
  if (current.bytes < CARD_BUDGET_BYTES) return { card: current.masked, overflowChunks };

  if (refs.reasoningElement) {
    replaceElements(
      refs.elements,
      [refs.reasoningElement],
      noteMd("<font color='grey'>载荷预算有限，已省略 1 段思考内容。</font>"),
    );
    current = measure();
  }

  if (current.bytes >= CARD_BUDGET_BYTES && refs.processDetailsElement) {
    replaceElements(
      refs.elements,
      [refs.processDetailsElement],
      noteMd(`<font color='grey'>过程详情超出载荷预算，已省略 ${refs.processSummary ?? '过程记录'}。</font>`),
    );
    current = measure();
  }

  if (current.bytes >= CARD_BUDGET_BYTES && refs.toolElements.length > 0) {
    replaceElements(
      refs.elements,
      refs.toolElements,
      noteMd(`<font color='grey'>工具摘要超出载荷预算，已省略 ${refs.toolCount} 项工具调用。</font>`),
    );
    current = measure();
  }

  if (
    current.bytes >= CARD_BUDGET_BYTES &&
    refs.writtenFilesElement &&
    refs.writtenFiles &&
    refs.writtenFiles.length > 0
  ) {
    const compacted = compactWrittenFilesPanel(refs.writtenFiles);
    replaceElements(refs.elements, [refs.writtenFilesElement], compacted);
    current = measure();
  }

  const processTexts = refs.textElements.filter(({ element }) => element !== refs.answerElement);
  if (current.bytes >= CARD_BUDGET_BYTES && processTexts.length > 0) {
    replaceElements(
      refs.elements,
      processTexts.map(({ element }) => element),
      noteMd(`<font color='grey'>载荷预算有限，已省略 ${processTexts.length} 段过程文本。</font>`),
    );
    current = measure();
  }

  if (current.bytes >= CARD_BUDGET_BYTES && refs.agentError) {
    fitMarkdownContent(
      card,
      refs.agentError.element,
      refs.agentError.body,
      'Agent 错误',
      refs.agentError.prefix,
    );
    current = measure();
  }

  if (current.bytes >= CARD_BUDGET_BYTES && refs.answerElement) {
    if (collectOverflow) {
      const nonAnswerTables = collectMarkdownElements(card.body.elements)
        .filter((md) => md !== refs.answerElement)
        .reduce((sum, md) => sum + countMarkdownTables(md.content), 0);
      const allowedForAnswer = Math.max(0, CARD_MAX_TABLES - nonAnswerTables);
      overflowChunks = splitAnswerForOverflow(
        card,
        refs.answerElement,
        rawAnswerContent ?? refs.answerElement.content,
        allowedForAnswer,
      );
    } else {
      fitMarkdownContent(card, refs.answerElement, refs.answerElement.content, '正文');
    }
    current = measure();
  }

  if (current.bytes >= CARD_BUDGET_BYTES) {
    compactHeader(card);
    current = measure();
  }

  return { card: current.masked, overflowChunks };
}

function cardByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function replaceElements(elements: object[], removed: object[], replacement: object): void {
  const removedSet = new Set(removed);
  const firstIndex = elements.findIndex((element) => removedSet.has(element));
  if (firstIndex < 0) return;
  const retained = elements.filter((element) => !removedSet.has(element));
  retained.splice(Math.min(firstIndex, retained.length), 0, replacement);
  elements.splice(0, elements.length, ...retained);
}

function compactWrittenFilesPanel(files: string[]): object {
  let low = 0;
  let high = files.length;
  let visibleCount = 0;
  while (low <= high) {
    const candidate = Math.floor((low + high) / 2);
    const panel = writtenFilesPanel(files, candidate, WRITTEN_FILE_PATH_MAX);
    const bytes = cardByteLength(deepMaskEmails(panel));
    if (bytes <= WRITTEN_FILES_BUDGET_BYTES) {
      visibleCount = candidate;
      low = candidate + 1;
    } else {
      high = candidate - 1;
    }
  }
  return writtenFilesPanel(files, visibleCount, WRITTEN_FILE_PATH_MAX);
}

function fitMarkdownContent<T extends { body: { elements: object[] }; header?: unknown }>(
  card: T,
  element: MarkdownElement,
  original: string,
  label: string,
  prefix = '',
): void {
  const characters = Array.from(original);
  let low = 0;
  let high = characters.length;
  let best = -1;
  while (low <= high) {
    const visibleCount = Math.floor((low + high) / 2);
    element.content = `${prefix}${truncatedText(characters, visibleCount, label)}`;
    if (cardByteLength(deepMaskEmails(card)) < CARD_BUDGET_BYTES) {
      best = visibleCount;
      low = visibleCount + 1;
    } else {
      high = visibleCount - 1;
    }
  }
  element.content = `${prefix}${truncatedText(characters, Math.max(0, best), label)}`;
}

function truncatedText(characters: string[], visibleCount: number, label: string): string {
  const omitted = characters.length - visibleCount;
  if (omitted <= 0) return characters.join('');
  const prefix = characters.slice(0, visibleCount).join('');
  const omissionNotice = `<font color='grey'>${label}因载荷预算截断，另有 ${omitted} 个字符未显示。</font>`;
  return `${prefix}${prefix ? '\n\n' : ''}${omissionNotice}`;
}

/** 将超预算正文按代码围栏与换行边界切分，主卡控表并保留续发提示，尾部保留原生表格脱敏后拆片续发。 */
function splitAnswerForOverflow<T extends { body: { elements: object[] }; header?: unknown }>(
  card: T,
  element: MarkdownElement,
  original: string,
  allowedTables: number,
): string[] {
  const characters = Array.from(original);
  const computeTail = (count: number): string => {
    const tail = characters.slice(count).join('');
    return tail.startsWith('\n') ? tail.slice(1) : tail;
  };
  const buildPrefix = (count: number) => {
    const rawPrefix = characters.slice(0, count).join('');
    const cappedPrefix = capMarkdownTables(rawPrefix, allowedTables).content;
    const fence = openFenceAtEnd(cappedPrefix);
    const closedPrefix = fence ? `${cappedPrefix}\n${fence.marker}` : cappedPrefix;
    const rawTail = computeTail(count);
    const tailChars = Array.from(rawTail).length;
    if (tailChars === 0) {
      return { content: closedPrefix, fence, rawTail, tailChars: 0 };
    }
    const notice = `<font color='grey'>正文较长，其余 ${tailChars} 个字符见下方续发消息。</font>`;
    return {
      content: `${closedPrefix}${closedPrefix ? '\n\n' : ''}${notice}`,
      fence,
      rawTail,
      tailChars,
    };
  };

  // 若仅余单个末尾换行符即可装入主卡，直接省去续发提示避免非单调二分漏判。
  if (characters.length > 0 && characters.at(-1) === '\n') {
    const withoutTrailingNewline = buildPrefix(characters.length - 1);
    element.content = withoutTrailingNewline.content;
    if (cardByteLength(deepMaskEmails(card)) < CARD_BUDGET_BYTES) {
      return [];
    }
  }

  let low = 0;
  let high = characters.length;
  let best = -1;
  while (low <= high) {
    const candidate = Math.floor((low + high) / 2);
    element.content = buildPrefix(candidate).content;
    if (cardByteLength(deepMaskEmails(card)) < CARD_BUDGET_BYTES) {
      best = candidate;
      low = candidate + 1;
    } else {
      high = candidate - 1;
    }
  }

  let splitIndex = Math.max(0, best);
  if (splitIndex > 0 && splitIndex < characters.length) {
    const lookback = Math.min(200, Math.floor(splitIndex * 0.15));
    const windowStart = Math.max(1, splitIndex - lookback);
    let preferred = -1;
    for (let i = splitIndex; i >= windowStart; i -= 1) {
      if (characters[i - 1] === '\n' && characters[i - 2] === '\n') {
        preferred = i;
        break;
      }
      if (preferred < 0 && characters[i - 1] === '\n') {
        preferred = i;
      }
    }
    if (preferred > 0) {
      element.content = buildPrefix(preferred).content;
      if (cardByteLength(deepMaskEmails(card)) < CARD_BUDGET_BYTES) {
        splitIndex = preferred;
      }
    }
  }

  const chosen = buildPrefix(splitIndex);
  element.content = chosen.content;
  if (chosen.tailChars === 0) return [];

  const tailWithFence = chosen.fence
    ? `${chosen.fence.marker}${chosen.fence.info}\n${chosen.rawTail}`
    : chosen.rawTail;
  const maskedTail = maskEmails(tailWithFence);
  return splitMarkdownForCardChunks(maskedTail, { maxChars: CARD_OVERFLOW_CHUNK_MAX_CHARS });
}

function compactHeader<T extends { header?: unknown }>(card: T): void {
  const header = card.header as {
    title?: { content?: string };
    subtitle?: { content?: string };
  } | undefined;
  if (!header) return;
  if (header.title?.content && Array.from(header.title.content).length > 80) {
    header.title.content = truncateCodePoints(header.title.content, 80);
  }
  if (header.subtitle?.content && Array.from(header.subtitle.content).length > 160) {
    header.subtitle.content = truncateCodePoints(header.subtitle.content, 160);
  }
}

function runHeader(state: RunState, options: RunCardRenderOptions, writtenFileCount: number): object {
  const status = runStatus(state);
  const subtitle = state.terminal === 'running' ? runningStage(state) : '';
  const tags: object[] = [
    {
      tag: 'text_tag',
      text: { tag: 'plain_text', content: status.label },
      color: status.color,
    },
  ];
  if (state.terminal !== 'running' && writtenFileCount > 0) {
    tags.push({
      tag: 'text_tag',
      text: { tag: 'plain_text', content: `${writtenFileCount} 个文件` },
      color: 'neutral',
    });
  }

  return {
    template: status.template,
    title: { tag: 'plain_text', content: options.runTopic || options.workspaceName || '任务' },
    ...(subtitle ? { subtitle: { tag: 'plain_text', content: subtitle } } : {}),
    icon: standardIcon(status.iconToken, status.iconColor),
    text_tag_list: tags,
  };
}

function runStatus(state: RunState): {
  label: string;
  color: string;
  template: string;
  iconToken: CardIconToken;
  iconColor: string;
} {
  if (state.terminal === 'interrupted') {
    return { label: '已中断', color: 'neutral', template: 'grey', iconToken: 'stop_outlined', iconColor: 'grey' };
  }
  if (state.terminal === 'idle_timeout') {
    return { label: '已超时', color: 'orange', template: 'orange', iconToken: 'time_outlined', iconColor: 'orange' };
  }
  if (state.terminal === 'error') {
    return { label: '运行失败', color: 'red', template: 'red', iconToken: 'warning_outlined', iconColor: 'red' };
  }
  if (state.terminal === 'done') {
    return { label: '已完成', color: 'green', template: 'green', iconToken: 'done_outlined', iconColor: 'green' };
  }
  return { label: '运行中', color: 'wathet', template: 'wathet', iconToken: 'refresh_outlined', iconColor: 'blue' };
}

function runMetaElement(
  state: RunState,
  options: RunCardRenderOptions,
): MarkdownElement | undefined {
  const cleanAgentName = options.agentName?.replace(/^🤖\s*/u, '').trim() ?? '';
  const parts = [
    cleanAgentName,
    options.workspaceName ?? '',
  ];
  if (state.terminal !== 'running' && options.durationMs !== undefined) {
    parts.push(`处理时长 ${formatDuration(options.durationMs)}`);
  }
  if (state.terminal !== 'running' && options.contextUsage && options.contextUsage.used > 0) {
    const { used, limit } = options.contextUsage;
    if (limit && limit > 0) {
      const pct = Math.min(999, Math.round((used / limit) * 100));
      parts.push(`上下文 ${pct}% (${formatCompactTokens(used)}/${formatCompactTokens(limit)})`);
    } else {
      parts.push(`上下文 ${formatCompactTokens(used)}`);
    }
  }
  const content = parts.filter(Boolean).join(' · ');
  return content ? noteMd(`<font color='grey'>${content}</font>`) : undefined;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (tokens >= 10_000) return `${Math.round(tokens / 1_000)}K`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return `${Math.round(tokens)}`;
}

function formatWaitDuration(seconds: number): string {
  const sec = Math.max(1, Math.floor(seconds));
  if (sec < 60) return `${sec}s`;
  const minutes = Math.floor(sec / 60);
  const rest = sec % 60;
  return `${minutes} 分 ${String(rest).padStart(2, '0')} 秒`;
}

function runningStage(state: RunState): string {
  if (state.footer === 'tool_running') return '正在调用工具';
  if (state.footer === 'streaming') return '正在输出';
  return '正在思考';
}

function writtenFilesPanel(
  files: string[],
  visibleCount = files.length,
  maxPathCharacters = Number.POSITIVE_INFINITY,
): object {
  const visibleFiles = files.slice(0, visibleCount);
  const truncatedPaths = visibleFiles.filter(
    (file) => Array.from(file).length > maxPathCharacters,
  ).length;
  const lines = visibleFiles.map((file) => `- ${truncateCodePoints(file, maxPathCharacters)}`);
  if (visibleFiles.length < files.length) {
    lines.push(`<font color='grey'>另有 ${files.length - visibleFiles.length} 个文件未显示。</font>`);
  }
  if (truncatedPaths > 0) {
    lines.push(`<font color='grey'>${truncatedPaths} 条路径因载荷限制已截断。</font>`);
  }
  return collapsibleSection({
    title: `**写入文件清单**（${files.length} 个文件）`,
    expanded: false,
    elements: [{ tag: 'markdown', content: lines.join('\n'), text_size: 'notation' }],
  });
}

function plainToolLabel(tool: ToolEntry): string {
  return toolHeaderText(tool)
    .replace(/^[✅❌⏳]\s*/u, '')
    .replace(/\*\*/g, '');
}

function toolErrorPanel(tool: ToolEntry): object {
  // 先脱敏再截断，避免 @→[at] 扩长后突破 500 字符上限。
  const output = truncateErrorOutput(maskEmails(tool.output ?? '未返回错误内容'));
  return collapsiblePanel({
    title: `<font color='grey'>诊断记录 · ${plainToolLabel(tool)}</font>`,
    expanded: false,
    tone: 'quiet',
    body: `**错误输出**\n\`\`\`\n${output}\n\`\`\``,
  });
}

function errorDetailPanel(detail: string): object {
  const output = truncateErrorOutput(maskEmails(detail));
  return collapsiblePanel({
    title: "<font color='grey'>诊断记录 · 错误详情</font>",
    expanded: false,
    tone: 'quiet',
    body: `**原始错误**\n\`\`\`\n${output}\n\`\`\``,
  });
}

function truncateErrorOutput(output: string): string {
  const characters = Array.from(output);
  return characters.length > 500 ? `${characters.slice(0, 499).join('')}…` : output;
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.floor(Math.max(0, durationMs) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes} 分 ${String(seconds).padStart(2, '0')} 秒`
    : `${seconds} 秒`;
}

function* groupBlocks(blocks: Block[]): Generator<Group> {
  let toolBuf: ToolEntry[] = [];
  for (const b of blocks) {
    if (b.kind === 'tool') {
      toolBuf.push(b.tool);
    } else {
      if (toolBuf.length > 0) {
        yield { kind: 'tools', tools: toolBuf };
        toolBuf = [];
      }
      yield { kind: 'text', content: b.content };
    }
  }
  if (toolBuf.length > 0) yield { kind: 'tools', tools: toolBuf };
}

function renderToolGroup(tools: ToolEntry[], finalized: boolean): object[] {
  if (tools.length === 0) return [];
  if (tools.length < COLLAPSE_TOOL_THRESHOLD) {
    return tools.map((t) => toolPanel(t, false, finalized));
  }
  if (finalized) {
    return [collapsedToolSummary(tools, true)];
  }
  // Running: collapse prior tools, keep latest visible.
  const prior = tools.slice(0, -1);
  const latest = tools[tools.length - 1];
  const out: object[] = [];
  if (prior.length > 0) out.push(collapsedToolSummary(prior, false));
  if (latest) out.push(toolPanel(latest, true, false));
  return out;
}

function reasoningPanel(content: string, active: boolean): object {
  const title = active
    ? "<font color='grey'>思考中…</font>"
    : "<font color='grey'>思考过程（点击查看）</font>";
  return collapsiblePanel({
    title,
    expanded: false,
    tone: 'quiet',
    body: truncate(content, REASONING_MAX),
  });
}

function toolPanel(tool: ToolEntry, expanded: boolean, finalized: boolean): object {
  const prefix = tool.status === 'error' ? '异常 · ' : '';
  return collapsiblePanel({
    title: `<font color='grey'>${prefix}${plainToolLabel(tool)}</font>`,
    expanded,
    tone: 'quiet',
    body:
      finalized && tool.status === 'error'
        ? '错误详情已收拢，首个工具错误见下方诊断记录。'
        : toolBodyMd(tool) || '_无输出_',
  });
}

/**
 * Render N tool calls as a single collapsed panel. **Body content is dropped**
 * — only the per-tool header line (icon + name + short summary) is kept.
 *
 * Why no bodies: with full input/output panels nested, the serialized JSON
 * can easily exceed Feishu's per-element size limit (~30KB), causing 400
 * errors that abort the entire card stream. Tool details are still in the
 * file log; users who really need them can `/doctor` to inspect.
 *
 * The latest-running tool, when applicable, is rendered separately via
 * `toolPanel(latest, true)` so live observation isn't sacrificed.
 */
function buildProcessDetailsPanel(
  items: readonly ProcessDetailItem[],
  toolCount: number,
  processTextCount: number,
): { panel: object; summary: string } {
  const titleParts: string[] = [];
  if (toolCount > 0) titleParts.push(`${toolCount} 项工具调用`);
  if (processTextCount > 0) titleParts.push(`${processTextCount} 段过程说明`);
  const summary = titleParts.join('、');
  const title = `<font color='grey'>过程详情 · ${titleParts.join(' · ')}</font>`;

  let body: string;
  if (toolCount === 1 && processTextCount === 0 && items[0]?.kind === 'tool') {
    const tool = items[0].tool;
    const detail =
      tool.status === 'error'
        ? '错误详情已收拢，首个工具错误见下方诊断记录。'
        : toolBodyMd(tool);
    const raw = detail ? `- ${toolHeaderText(tool)}\n\n${detail}` : `- ${toolHeaderText(tool)}`;
    body = truncateUtf8Bytes(raw, PROCESS_DETAIL_MAX_BYTES);
  } else {
    const formatted = items.map((item) => ({
      kind: item.kind,
      text:
        item.kind === 'tool'
          ? `- ${toolHeaderText(item.tool)}`
          : truncate(item.content, PROCESS_TEXT_ITEM_MAX_CHARS),
    }));
    body = joinProcessDetailEntries(formatted, PROCESS_DETAIL_MAX_BYTES);
  }

  return {
    panel: collapsiblePanel({
      title,
      expanded: false,
      tone: 'quiet',
      body,
    }),
    summary,
  };
}

function joinProcessDetailEntries(
  entries: ReadonlyArray<{ kind: 'tool' | 'text'; text: string }>,
  maxBytes: number,
): string {
  const joinEntries = (slice: ReadonlyArray<{ kind: 'tool' | 'text'; text: string }>): string => {
    let out = '';
    for (let i = 0; i < slice.length; i += 1) {
      if (i > 0) {
        const sep = slice[i - 1]!.kind === 'tool' && slice[i]!.kind === 'tool' ? '\n' : '\n\n';
        out += sep;
      }
      out += slice[i]!.text;
    }
    return out;
  };
  const noticeFor = (omitted: number): string =>
    `<font color='grey'>已省略较早的 ${omitted} 条过程记录</font>`;

  for (let omitted = 0; omitted < entries.length; omitted += 1) {
    const joined = joinEntries(entries.slice(omitted));
    const candidate = omitted > 0 ? `${noticeFor(omitted)}\n\n${joined}` : joined;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
  }

  const latest = entries[entries.length - 1];
  if (!latest) return '';
  const omitted = entries.length - 1;
  const prefix = omitted > 0 ? `${noticeFor(omitted)}\n\n` : '';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(prefix, 'utf8'));
  return `${prefix}${truncateUtf8Bytes(latest.text, budget)}`;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffix = '…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) return '';
  const budget = maxBytes - suffixBytes;
  let used = 0;
  let out = '';
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out}${suffix}`;
}

function collapsedToolSummary(tools: ToolEntry[], finalized: boolean): object {
  const suffix = finalized ? '（已结束）' : '';
  const title = `<font color='grey'>过程记录 · ${tools.length} 项工具调用${suffix}</font>`;
  const headerList = tools.map((t) => `- ${toolHeaderText(t)}`).join('\n');
  return collapsibleSection({
    title,
    expanded: false,
    tone: 'quiet',
    elements: [{ tag: 'markdown', content: headerList, text_size: 'notation' }],
  });
}

interface PanelOpts {
  title: string;
  expanded: boolean;
  tone: 'grey' | 'quiet';
  body: string;
}

function collapsiblePanel(opts: PanelOpts): object {
  return collapsibleSection({
    title: opts.title,
    expanded: opts.expanded,
    tone: opts.tone,
    elements: [{ tag: 'markdown', content: opts.body, text_size: 'notation' }],
  });
}

function markdown(content: string): MarkdownElement {
  return { tag: 'markdown', content };
}

function noteMd(content: string): MarkdownElement {
  return { tag: 'markdown', content, text_size: 'notation' };
}

function stopButton(options: RunCardRenderOptions): object {
  const value: Record<string, unknown> = { cmd: 'stop' };
  if (options.signCallback) {
    value.__bridge_cb = true;
    value.bridge_token = options.signCallback('stop');
  }
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '终止' },
    type: 'danger',
    size: 'small',
    icon: standardIcon('stop_outlined', 'red'),
    behaviors: [{ type: 'callback', value }],
  };
}

function footerStatus(status: Exclude<FooterStatus, null>, silentWaitSeconds?: number): object {
  const text =
    status === 'thinking'
      ? silentWaitSeconds && silentWaitSeconds > 0
        ? `🧠 正在思考 · ${formatWaitDuration(silentWaitSeconds)}`
        : '🧠 正在思考'
      : status === 'tool_running'
        ? '🧰 正在调用工具'
        : '✍️ 正在输出';
  return noteMd(text);
}

function summaryText(state: RunState): string {
  if (state.terminal === 'interrupted') return '已中断';
  if (state.terminal === 'idle_timeout') return '已超时';
  if (state.terminal === 'error') return '出错';
  if (state.terminal === 'done') return '已完成';
  if (state.footer === 'tool_running') return '正在调用工具';
  if (state.footer === 'streaming') return '正在输出';
  return '思考中';
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function truncateCodePoints(s: string, max: number): string {
  const characters = Array.from(s);
  if (characters.length <= max) return s;
  if (max <= 1) return '…';
  const startCount = Math.ceil((max - 1) / 2);
  const endCount = Math.floor((max - 1) / 2);
  const prefix = characters.slice(0, startCount).join('');
  const suffix = endCount > 0 ? characters.slice(-endCount).join('') : '';
  return `${prefix}…${suffix}`;
}
