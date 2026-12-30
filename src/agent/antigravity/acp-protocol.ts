import type { AgentEvent } from '../types';

export interface AcpConfigOptionChoice {
  value: string;
  name?: string;
}

export interface AcpConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  options: AcpConfigOptionChoice[];
}

export interface AcpToolState {
  id: string;
  name: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
  locations: string[];
  started: boolean;
  finished: boolean;
}

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'notebook_edit',
]);

const WRITE_PATH_KEYS = ['Path', 'TargetFile', 'file_path', 'notebook_path', 'path'] as const;

/**
 * Parse `configOptions` returned by `session/new`, `session/resume`, or
 * `session/set_config_option`.
 */
export function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    const rec = recordValue(item);
    const id = stringValue(rec?.id);
    if (!rec || !id) continue;
    const rawOptions = Array.isArray(rec.options) ? rec.options : [];
    const options: AcpConfigOptionChoice[] = [];
    for (const opt of rawOptions) {
      const optRec = recordValue(opt);
      const value = stringValue(optRec?.value);
      if (!value) continue;
      const name = stringValue(optRec?.name);
      options.push({ value, ...(name ? { name } : {}) });
    }
    const category = stringValue(rec.category);
    const currentValue = stringValue(rec.currentValue);
    out.push({
      id,
      ...(category ? { category } : {}),
      ...(currentValue ? { currentValue } : {}),
      options,
    });
  }
  return out;
}

/**
 * Identify ACP errors meaning the requested `sessionId` does not exist locally
 * and can safely trigger session invalidation + fresh retry.
 *
 * Confirmed on `agy 1.6.4`: `session/resume` returns `-32603` with
 * `"Failed to read session <id>..."` rather than `-32002`. Authentication errors
 * (`-32000`) and unrelated transport errors are strictly excluded.
 */
export function isAntigravityMissingSessionError(
  code: number | undefined,
  message: string,
): boolean {
  if (code === -32000) return false;
  if (/authentication required|not signed in|not logged in|unauthorized/i.test(message)) {
    return false;
  }
  if (code === -32002) return true;
  if (/session not found|conversation not found|unknown session/i.test(message)) {
    return true;
  }
  if (code === -32603 && /failed to read session/i.test(message)) {
    return true;
  }
  return false;
}

export function isAntigravityAuthError(
  code: number | undefined,
  message: string,
): boolean {
  if (code === -32000 || code === 401) return true;
  return /authentication required|not signed in|not logged in|please log in|sign in|\(code\s+401\)|\bunauthenticated\b/i.test(
    message,
  );
}

/**
 * Identify rate-limit / account-quota errors so the bridge can append a
 * concise hint pointing administrators to `/usage`.
 */
export function isAntigravityQuotaError(
  code: number | undefined,
  message: string,
): boolean {
  if (isAntigravityAuthError(code, message)) return false;
  if (isAntigravityMissingSessionError(code, message)) return false;
  if (code === 429) return true;
  return /\b429\b|resource_exhausted|quota|rate[- ]?limit|too many requests|limit exceeded/i.test(
    message,
  );
}

/**
 * Identify single-line fatal executor construction errors emitted inline as
 * plain `agent_message_chunk` text by `agy acp` (instead of JSON-RPC errors).
 * Multi-line bodies are excluded so LLM explanations quoting the error are not
 * misclassified.
 */
export function isAntigravityInlineExecutorErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  return /^(?:⚠️?\s*)?failed to construct executor:\s*\S/i.test(trimmed);
}

/**
 * Identify single-line upstream HTTP status errors emitted inline as plain
 * `agent_message_chunk` text by `agy acp` (e.g.
 * `⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.`).
 * Multi-line bodies and inline citations mid-sentence are excluded.
 */
export function isAntigravityInlineUpstreamErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  return /^(?:⚠️?\s*)?[A-Z][A-Z0-9_]{2,}\s*\(code\s+[45]\d{2}\):\s*\S/.test(trimmed);
}

/**
 * Identify single-line fatal executor or upstream errors emitted inline as
 * plain `agent_message_chunk` text by `agy acp`.
 */
export function isAntigravityInlineFatalErrorText(text: string): boolean {
  return (
    isAntigravityInlineExecutorErrorText(text) ||
    isAntigravityInlineUpstreamErrorText(text)
  );
}

/**
 * Identify transient upstream 5xx errors (500/502/503/504) emitted inline.
 * Excludes 400/401/403/429 and multi-line text.
 */
export function isAntigravityTransientInlineUpstreamErrorText(text: string): boolean {
  if (!isAntigravityInlineUpstreamErrorText(text)) return false;
  return /\(code\s+5(?:00|02|03|04)\)/.test(text);
}

/**
 * Identify executor construction failures caused by an empty/unavailable model
 * catalog (typically transient proxy or network disruption during startup).
 */
export function isAntigravityTransientExecutorErrorText(text: string): boolean {
  return /failed to construct executor:.*(?:unknown model key|plan model not specified|model not found)/i.test(
    text,
  );
}

export interface AntigravityAcpEventTranslatorOptions {
  onSubagentDispatched?: (info: { rawInput: unknown; rawOutput: string }) => void;
}

/**
 * Stateful translator for `agy acp` `session/update` notifications and
 * `session/prompt` usage payloads.
 */
export class AntigravityAcpEventTranslator {
  private readonly tools = new Map<string, AcpToolState>();
  private trailingText = '';
  private sawThought = false;
  private sawToolCall = false;
  private sawUsage = false;

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    private readonly opts: AntigravityAcpEventTranslatorOptions = {},
  ) {}

  handleSessionUpdate(params: unknown): void {
    const rec = recordValue(params);
    const update = recordValue(rec?.update) ?? rec;
    if (!update) return;
    const kind = stringValue(update.sessionUpdate);

    switch (kind) {
      case 'agent_message_chunk': {
        const text = extractChunkText(update.content);
        if (!text) return;
        this.trailingText += text;
        this.emit({ type: 'text', delta: text });
        return;
      }
      case 'agent_thought_chunk': {
        const text = extractChunkText(update.content);
        if (!text) return;
        this.sawThought = true;
        this.resetTrailingText();
        this.emit({ type: 'thinking', delta: text });
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.handleToolUpdate(update);
        return;
      case 'usage_update': {
        const usage = parseAcpUsage(update);
        if (usage) {
          this.sawUsage = true;
          this.emit(usage);
        }
        return;
      }
      default:
        return;
    }
  }

  emitPromptResultUsage(result: unknown): void {
    const rec = recordValue(result);
    if (!rec) return;
    const usage =
      parseAcpUsage(rec.usage) ??
      parseAcpUsage(recordValue(recordValue(rec._meta)?.antigravity)?.turnUsage);
    if (usage) {
      this.sawUsage = true;
      this.emit(usage);
    }
  }

  hasNonTextActivity(): boolean {
    return this.sawThought || this.sawToolCall || this.sawUsage;
  }

  consumeFinalText(): string | undefined {
    const text = this.trailingText;
    this.trailingText = '';
    return text.trim() ? text : undefined;
  }

  resetTrailingText(): void {
    this.trailingText = '';
  }

  private handleToolUpdate(update: Record<string, unknown>): void {
    const id = stringValue(update.toolCallId ?? update.id);
    if (!id) return;
    this.sawToolCall = true;

    let tool = this.tools.get(id);
    if (!tool) {
      tool = {
        id,
        name: resolveToolName(update),
        locations: [],
        started: false,
        finished: false,
      };
      this.tools.set(id, tool);
    } else {
      const updatedName = stringValue(update.name ?? update._toolName);
      if (updatedName) tool.name = updatedName;
      else if (tool.name === 'tool') {
        const candidate = resolveToolName(update);
        if (candidate !== 'tool') tool.name = candidate;
      }
    }

    const kind = stringValue(update.kind);
    if (kind) tool.kind = kind;
    const title = stringValue(update.title);
    if (title) tool.title = title;
    if (update.rawInput !== undefined) tool.rawInput = update.rawInput;

    const newLocations = extractLocationPaths(update.locations);
    for (const path of newLocations) {
      if (!tool.locations.includes(path)) tool.locations.push(path);
    }

    const status = stringValue(update.status)?.toLowerCase();

    if (!tool.started) {
      this.resetTrailingText();
      tool.started = true;
      this.emit({
        type: 'tool_use',
        id: tool.id,
        name: tool.name,
        input: normalizeToolInput(tool),
      });
    }

    if (tool.finished) return;
    if (status !== 'completed' && status !== 'failed' && status !== 'error' && status !== 'cancelled') {
      return;
    }
    tool.finished = true;
    const isError = status === 'failed' || status === 'error' || status === 'cancelled';
    const rawOutput = formatToolOutput(update.rawOutput, update.content);
    if (!isError && tool.name.toLowerCase() === 'invoke_subagent') {
      this.opts.onSubagentDispatched?.({ rawInput: tool.rawInput, rawOutput });
    }
    const output = formatSubagentDispatchOutput(tool.name, rawOutput, isError);
    const writtenFiles = isError ? [] : extractWrittenFiles(tool);

    this.emit({
      type: 'tool_result',
      id: tool.id,
      output,
      isError,
      ...(writtenFiles.length > 0 ? { writtenFiles } : {}),
    });
  }
}

function resolveToolName(update: Record<string, unknown>): string {
  const meta = recordValue(update._meta);
  const agyMeta = recordValue(meta?.antigravity);
  const explicit =
    stringValue(update.name) ??
    stringValue(agyMeta?.toolName) ??
    stringValue(meta?.toolName);
  if (explicit) return explicit;
  const title = stringValue(update.title)?.trim();
  if (title) {
    // Some ACP servers format title as `write_file: /path` or `run_command`.
    const token = title.split(/[\s:(]/)[0]?.trim();
    if (token && /^[a-z][a-z0-9_]+$/i.test(token)) return token;
  }
  const kind = stringValue(update.kind)?.trim();
  if (kind) return kind;
  return 'tool';
}

function normalizeToolInput(tool: AcpToolState): unknown {
  if (tool.rawInput && typeof tool.rawInput === 'object') {
    return tool.rawInput;
  }
  if (tool.locations.length > 0) {
    return { path: tool.locations[0] };
  }
  if (tool.title) {
    return { title: tool.title };
  }
  return {};
}

function extractLocationPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const rec = recordValue(item);
    const path = stringValue(rec?.path)?.trim();
    if (path && !out.includes(path)) out.push(path);
  }
  return out;
}

export function extractWrittenFilesFromInput(
  toolName: string,
  rawInput: unknown,
  forceInclude = false,
): string[] {
  if (!forceInclude && !WRITE_TOOL_NAMES.has(toolName.toLowerCase())) return [];
  const rec = recordValue(rawInput);
  if (!rec) return [];
  const files: string[] = [];
  const seen = new Set<string>();
  for (const key of WRITE_PATH_KEYS) {
    const val = rec[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    files.push(trimmed);
  }
  return files;
}

function extractWrittenFiles(tool: AcpToolState): string[] {
  const kind = tool.kind?.toLowerCase();
  if (kind === 'delete') return [];

  const isEditOrMove = kind === 'edit' || kind === 'move';
  // Prefer ACP-standardized edit/move locations. Only fall back to rawInput
  // path keys when locations is empty so absolute/relative duplicates aren't
  // counted twice for the same file.
  if (isEditOrMove && tool.locations.length > 0) {
    return [...new Set(tool.locations.map((loc) => loc.trim()).filter(Boolean))];
  }

  const fromInput = extractWrittenFilesFromInput(tool.name, tool.rawInput, isEditOrMove);
  if (fromInput.length > 0) return fromInput;
  if (isEditOrMove) {
    return [...new Set(tool.locations.map((loc) => loc.trim()).filter(Boolean))];
  }
  return [];
}

function formatSubagentDispatchOutput(toolName: string, output: string, isError: boolean): string {
  if (isError || toolName.toLowerCase() !== 'invoke_subagent') return output;
  if (!output.trim()) return '已派发子代理（异步执行中）';
  if (output.includes('已派发子代理')) return output;
  return `已派发子代理（以下为派发回执，子代理仍在运行）：\n${output}`;
}

function formatToolOutput(rawOutput: unknown, content: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    try {
      return JSON.stringify(rawOutput);
    } catch {
      return String(rawOutput);
    }
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const rec = recordValue(item);
      if (!rec) continue;
      if (rec.type === 'content') {
        const text = extractChunkText(rec.content);
        if (text) parts.push(text);
      } else if (rec.type === 'diff') {
        const path = stringValue(rec.path);
        if (path) parts.push(`updated: ${path}`);
      } else if (typeof rec.text === 'string' && rec.text) {
        parts.push(rec.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractChunkText(item))
      .filter(Boolean)
      .join('');
  }
  const rec = recordValue(content);
  if (!rec) return '';
  if (rec.type === 'text' && typeof rec.text === 'string') return rec.text;
  if (typeof rec.text === 'string') return rec.text;
  return '';
}

export function parseAcpUsage(raw: unknown): Extract<AgentEvent, { type: 'usage' }> | undefined {
  const rec = recordValue(raw);
  if (!rec) return undefined;
  const inputTokens = numberValue(rec.inputTokens ?? rec.input_tokens);
  const outputTokens = numberValue(rec.outputTokens ?? rec.output_tokens);
  const cachedInputTokens = numberValue(
    rec.cachedReadTokens ??
      rec.cached_read_tokens ??
      rec.cachedInputTokens ??
      rec.cached_input_tokens,
  );
  const reasoningOutputTokens = numberValue(
    rec.thoughtTokens ??
      rec.thought_tokens ??
      rec.reasoningOutputTokens ??
      rec.reasoning_output_tokens,
  );
  const rawUsed = numberValue(rec.used ?? rec.contextUsed ?? rec.context_used);
  const rawSize = numberValue(rec.size ?? rec.contextWindow ?? rec.context_window);
  const lastRequestContextTokens = rawUsed !== undefined && rawUsed > 0 ? rawUsed : undefined;
  const contextWindowTokens = rawSize !== undefined && rawSize > 0 ? rawSize : undefined;
  const costUsd = numberValue(rec.costUsd ?? rec.cost_usd);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    reasoningOutputTokens === undefined &&
    lastRequestContextTokens === undefined &&
    contextWindowTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  return {
    type: 'usage',
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(lastRequestContextTokens !== undefined ? { lastRequestContextTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
