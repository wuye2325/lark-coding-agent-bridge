import {
  buildFileChangeToolInput,
  extractWrittenFilesFromChanges,
  formatFileChangeOutput,
  normalizeFileChanges,
} from '../file-change';
import type { AgentEvent } from '../types';

export interface CodexEventTranslatorCallbacks {
  emit: (event: AgentEvent) => void;
  onTurnStarted: (turnId: string) => void;
  onTurnCompleted: (result: { status: string | undefined; errorMessage: string | undefined }) => void;
  onNonTerminalError: (message: string) => void;
}

/**
 * Stateful translator for Codex app-server JSON-RPC notifications.
 *
 * Tracks started tool items, streamed reasoning deltas, and the trailing
 * agentMessage (held until turn/completed so it can become `final_text` or be
 * flushed as process `text` if more events arrive).
 */
export class CodexAppServerEventTranslator {
  private readonly startedItems = new Set<string>();
  private readonly streamedReasoningIds = new Set<string>();
  private readonly pendingReasoningSeparator = new Set<string>();
  private pendingAgentMessage: string | undefined;

  constructor(private readonly callbacks: CodexEventTranslatorCallbacks) {}

  handleNotification(method: string, params: unknown): void {
    switch (method) {
      case 'turn/started': {
        const turnId = stringValue(recordValue(recordValue(params)?.turn)?.id);
        if (turnId) this.callbacks.onTurnStarted(turnId);
        return;
      }
      case 'item/reasoning/summaryPartAdded': {
        const rec = recordValue(params);
        const itemId = stringValue(rec?.itemId ?? rec?.item_id);
        if (itemId && this.streamedReasoningIds.has(itemId)) {
          this.pendingReasoningSeparator.add(itemId);
        }
        return;
      }
      case 'item/reasoning/summaryTextDelta':
        this.handleReasoningSummaryDelta(params);
        return;
      case 'item/started':
        this.handleItemStarted(params);
        return;
      case 'item/completed':
        this.handleItemCompleted(params);
        return;
      case 'turn/completed': {
        const turn = recordValue(recordValue(params)?.turn);
        this.callbacks.onTurnCompleted({
          status: stringValue(turn?.status),
          errorMessage: errorText(turn?.error),
        });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usageEvent = parseUsageEvent(params);
        if (usageEvent) this.callbacks.emit(usageEvent);
        return;
      }
      case 'error': {
        const message = errorText(params) ?? 'codex error';
        this.callbacks.onNonTerminalError(message);
        return;
      }
      default:
        return;
    }
  }

  flushPendingAgentMessageAsText(): void {
    if (!this.pendingAgentMessage) return;
    const pending = this.pendingAgentMessage;
    this.pendingAgentMessage = undefined;
    this.callbacks.emit({ type: 'text', delta: pending });
  }

  consumePendingFinalText(): string | undefined {
    if (!this.pendingAgentMessage) return undefined;
    const pending = this.pendingAgentMessage;
    this.pendingAgentMessage = undefined;
    return pending;
  }

  private handleReasoningSummaryDelta(params: unknown): void {
    const rec = recordValue(params);
    if (!rec) return;
    const itemId = stringValue(rec.itemId ?? rec.item_id);
    const delta = stringValue(rec.delta ?? rec.textDelta ?? rec.text);
    if (!delta) return;
    this.flushPendingAgentMessageAsText();
    const needsSeparator = itemId ? this.pendingReasoningSeparator.delete(itemId) : false;
    if (itemId) this.streamedReasoningIds.add(itemId);
    this.callbacks.emit({ type: 'thinking', delta: needsSeparator ? `\n\n${delta}` : delta });
  }

  private handleItemStarted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item) return;
    const type = stringValue(item.type);
    const id = stringValue(item.id);
    if (!id) return;

    if (type === 'commandExecution' || type === 'command_execution') {
      this.flushPendingAgentMessageAsText();
      this.startedItems.add(id);
      this.callbacks.emit({
        type: 'tool_use',
        id,
        name: 'command_execution',
        input: { command: stringValue(item.command) ?? '' },
      });
      return;
    }

    if (type === 'fileChange' || type === 'file_change') {
      this.flushPendingAgentMessageAsText();
      const changes = normalizeFileChanges(item.changes);
      this.startedItems.add(id);
      this.callbacks.emit({
        type: 'tool_use',
        id,
        name: 'file_change',
        input: buildFileChangeToolInput(changes),
      });
    }
  }

  private handleItemCompleted(params: unknown): void {
    const item = recordValue(recordValue(params)?.item);
    if (!item) return;
    const type = stringValue(item.type);

    if (type === 'error') {
      const message = stringValue(item.message ?? item.text);
      if (message) this.callbacks.onNonTerminalError(message);
      return;
    }
    if (type === 'agentMessage' || type === 'agent_message') {
      const text = stringValue(item.text ?? item.message);
      if (text) this.queueAgentMessage(text);
      return;
    }
    if (type === 'reasoning') {
      const id = stringValue(item.id);
      const alreadyStreamed = id ? this.streamedReasoningIds.has(id) : false;
      if (id) {
        this.streamedReasoningIds.delete(id);
        this.pendingReasoningSeparator.delete(id);
      }
      if (!alreadyStreamed) {
        const summary = extractReasoningSummary(item);
        if (summary) {
          this.flushPendingAgentMessageAsText();
          this.callbacks.emit({ type: 'thinking', delta: summary });
        }
      }
      return;
    }

    const id = stringValue(item.id);
    if (!id) return;

    if (type === 'commandExecution' || type === 'command_execution') {
      this.flushPendingAgentMessageAsText();
      if (!this.startedItems.has(id)) {
        this.callbacks.emit({
          type: 'tool_use',
          id,
          name: 'command_execution',
          input: { command: stringValue(item.command) ?? '' },
        });
      }
      this.startedItems.delete(id);
      const exitCode = numberValue(item.exitCode ?? item.exit_code);
      const status = stringValue(item.status)?.toLowerCase();
      const isError =
        (exitCode !== undefined && exitCode !== 0) ||
        status === 'failed' ||
        status === 'declined';
      this.callbacks.emit({
        type: 'tool_result',
        id,
        output:
          stringValue(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout) ??
          '',
        isError,
      });
      return;
    }

    if (type === 'fileChange' || type === 'file_change') {
      this.flushPendingAgentMessageAsText();
      const changes = normalizeFileChanges(item.changes);
      const status = stringValue(item.status)?.toLowerCase();
      const isError = status === 'failed' || status === 'declined';
      if (!this.startedItems.has(id)) {
        this.callbacks.emit({
          type: 'tool_use',
          id,
          name: 'file_change',
          input: buildFileChangeToolInput(changes),
        });
      }
      this.startedItems.delete(id);
      const writtenFiles = isError ? [] : extractWrittenFilesFromChanges(changes);
      this.callbacks.emit({
        type: 'tool_result',
        id,
        output: formatFileChangeOutput(changes, status),
        isError,
        ...(writtenFiles.length > 0 ? { writtenFiles } : {}),
      });
    }
  }

  private queueAgentMessage(message: string): void {
    if (message === this.pendingAgentMessage) return;
    this.flushPendingAgentMessageAsText();
    this.pendingAgentMessage = message;
  }
}

export function parseUsageEvent(params: unknown): Extract<AgentEvent, { type: 'usage' }> | undefined {
  const record = recordValue(params);
  if (!record) return undefined;
  const usage = recordValue(record.tokenUsage) ?? recordValue(record.usage);
  if (!usage) return undefined;
  const totals = recordValue(usage.total) ?? recordValue(usage.last) ?? usage;
  const inputTokens = numberValue(totals.inputTokens ?? totals.input_tokens);
  const outputTokens = numberValue(totals.outputTokens ?? totals.output_tokens);
  const cachedInputTokens = numberValue(
    totals.cachedInputTokens ?? totals.cached_input_tokens,
  );
  const reasoningOutputTokens = numberValue(
    totals.reasoningOutputTokens ?? totals.reasoning_output_tokens,
  );
  const costUsd = numberValue(totals.costUsd ?? totals.cost_usd);
  const last = recordValue(usage.last);
  const lastTotal = last ? numberValue(last.totalTokens ?? last.total_tokens) : undefined;
  const lastInput = last ? numberValue(last.inputTokens ?? last.input_tokens) : undefined;
  const lastRequestContextTokens =
    lastTotal !== undefined && lastTotal > 0
      ? lastTotal
      : lastInput !== undefined && lastInput > 0
        ? lastInput
        : undefined;
  const rawContextWindow = numberValue(usage.modelContextWindow ?? usage.model_context_window);
  const contextWindowTokens =
    rawContextWindow !== undefined && rawContextWindow > 0 ? rawContextWindow : undefined;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    reasoningOutputTokens === undefined &&
    costUsd === undefined &&
    lastRequestContextTokens === undefined &&
    contextWindowTokens === undefined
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

export function extractReasoningSummary(item: Record<string, unknown>): string {
  const summary = item.summary;
  if (typeof summary === 'string') return summary.trim();
  if (Array.isArray(summary)) {
    return summary
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map((part) => part.trim())
      .join('\n\n');
  }
  const fallback = stringValue(item.text);
  return fallback ? fallback.trim() : '';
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
  return typeof value === 'number' ? value : undefined;
}

export function errorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const record = recordValue(value);
  if (!record) return undefined;
  const direct = stringValue(record.message) ?? stringValue(record.error);
  if (direct) return direct;
  return errorText(record.error);
}

export function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export function extractNotificationThreadId(params: unknown): string | undefined {
  const rec = recordValue(params);
  return stringValue(rec?.threadId ?? rec?.thread_id);
}
