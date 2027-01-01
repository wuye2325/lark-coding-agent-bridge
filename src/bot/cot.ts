import type { AgentEvent } from '../agent/types';
import type { CotMessagesMode, TenantBrand } from '../config/schema';
import { log } from '../core/logger';
import { toolHeaderText } from '../card/tool-render';
import type { RunState } from '../card/run-state';

const ENDPOINTS: Record<TenantBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

const COT_UPDATE_THROTTLE_MS = 600;
const COT_TOOL_OUTPUT_MAX_BYTES = 2400;
const COT_TEXT_MAX_BYTES = 2400;
const COT_TOOL_ARGS_MAX_BYTES = 1200;
const COT_TOOL_ARG_FIELD_SUMMARY_BYTES = 200;
const COT_INPUT_PREVIEW_MAX_BYTES = 800;
const COT_ERROR_MAX_BYTES = 1200;
// Feishu message_cot AppendCOTEvents rejects oversized per-event `content`
// with code=10001 ("event[N] content too long"). Keep every serialized event
// strictly below a conservative UTF-8 byte cap.
const COT_EVENT_CONTENT_MAX_BYTES = 3500;
const COT_RETRY_EVENT_CONTENT_MAX_BYTES = 1024;
// Bounds every CoT HTTP call. Without it a hung message_cot endpoint pins
// start() — which runs before any agent event is drained and before the
// plain-reply fallback — to undici's ~300s default.
const COT_REQUEST_TIMEOUT_MS = 15_000;

export class CotClient {
  private readonly baseUrl: string;
  private readonly appId: string;
  private readonly appSecret: string;
  private token: string | undefined;
  private tokenExpiresAt = 0;

  constructor(opts: { tenant: TenantBrand; appId: string; appSecret: string }) {
    this.baseUrl = ENDPOINTS[opts.tenant];
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
  }

  async tenantToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.tokenExpiresAt - now > 60_000) return this.token;
    const resp = await fetch(`${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: AbortSignal.timeout(COT_REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`tenant token HTTP ${resp.status}`);
    const data = await resp.json() as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`tenant token failed: code=${data.code ?? '?'} msg=${data.msg ?? '<no msg>'}`);
    }
    this.token = data.tenant_access_token;
    const expireSeconds = typeof data.expire === 'number' ? data.expire : 7200;
    this.tokenExpiresAt = now + Math.max(60, expireSeconds - 60) * 1000;
    return this.token;
  }

  async request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const token = await this.tenantToken();
    const resp = await fetch(`${this.baseUrl}${path}`, {
      signal: AbortSignal.timeout(COT_REQUEST_TIMEOUT_MS),
      ...init,
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
    });
    if (!resp.ok) throw new Error(`COT HTTP ${resp.status}`);
    const text = await resp.text();
    if (!text) return {};
    const data = JSON.parse(text) as { code?: number; msg?: string; data?: Record<string, unknown> } & Record<string, unknown>;
    if (data.code !== undefined && data.code !== 0) {
      throw new Error(`COT API failed: code=${data.code} msg=${data.msg ?? '<no msg>'}`);
    }
    return data.data ?? data;
  }

  async create(chatId: string, originMessageId?: string): Promise<Record<string, unknown>> {
    // message_cot only accepts receive_id_type=chat_id. thread_id is NOT a
    // valid receive type for this endpoint (it exists only on the forward
    // APIs) — addressing the create to an omt_* thread id is rejected with
    // code=10002 "Bot/User can NOT be out of the chat" (the backend tries to
    // resolve the omt_* id as a chat the bot belongs to and finds none).
    //
    // Placement inside a topic is instead governed by origin_message_id: the
    // bubble inherits the topic of the message it originates from. Passing an
    // in-topic message id keeps the bubble in the topic; the topic's root
    // (首楼) message has no thread of its own, so a bubble originated from it
    // lands at the group top level. Callers pick origin_message_id
    // accordingly.
    return this.request('/open-apis/im/v1/message_cot?receive_id_type=chat_id', {
      method: 'POST',
      body: JSON.stringify({
        receive_id: chatId,
        ...(originMessageId ? { origin_message_id: originMessageId } : {}),
        enable_badge: false,
        update_feed_rank: false,
      }),
    });
  }

  async update(ref: CotRef, events: readonly CotEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.request('/open-apis/im/v1/message_cot', {
      method: 'PUT',
      body: JSON.stringify({
        cot_id: ref.cotId,
        message_id: ref.messageId,
        events,
      }),
    });
  }

  async complete(ref: CotRef, reason: string): Promise<void> {
    const cotId = encodeURIComponent(ref.cotId);
    const messageId = encodeURIComponent(ref.messageId);
    await this.request(`/open-apis/im/v1/message_cot/complete/${cotId}?message_id=${messageId}&reason=${reason}`, {
      method: 'POST',
      body: '',
    });
  }
}

interface CotRef {
  cotId: string;
  messageId: string;
}

interface CotEvent {
  event_type: string;
  content: string;
  timestamp: number;
}

const COT_TOOL_EVENT_TYPES = new Set([
  'TOOL_CALL_START',
  'TOOL_CALL_ARGS',
  'TOOL_CALL_END',
  'TOOL_CALL_RESULT',
]);

export class CotPublisher {
  private readonly client: Pick<CotClient, 'create' | 'update' | 'complete'>;
  readonly chatId: string;
  readonly originMessageId: string;
  readonly runId: string;
  readonly scope: string;
  readonly inputPreview: string;
  private readonly showTools: () => boolean;
  private readonly visibleToolCalls = new Set<string>();
  ref: CotRef | undefined;
  disabled = false;
  degradedReason: string | undefined;
  private buffer: CotEvent[] = [];
  private flushing: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastTimestamp = 0;

  constructor(opts: {
    client: Pick<CotClient, 'create' | 'update' | 'complete'>;
    chatId: string;
    originMessageId: string;
    runId: string;
    scope: string;
    inputPreview: string;
    showTools?: () => boolean;
  }) {
    this.client = opts.client;
    this.chatId = opts.chatId;
    this.originMessageId = opts.originMessageId;
    this.runId = opts.runId;
    this.scope = opts.scope;
    this.inputPreview = opts.inputPreview;
    this.showTools = opts.showTools ?? (() => true);
  }

  async start(): Promise<void> {
    // Single chat_id-addressed create. In topics the bubble follows
    // originMessageId's thread (see CotClient.create); the caller passes an
    // in-topic origin so it lands in the topic. On any failure we disable CoT
    // and let the caller fall back to a plain reply — never retry, since a
    // create that failed after committing server-side would leave a duplicate
    // bubble spinning forever.
    let created: Record<string, unknown>;
    try {
      created = await this.client.create(this.chatId, this.originMessageId);
    } catch (err) {
      this.disabled = true;
      log.warn('cot', 'create-failed', { err: err instanceof Error ? err.message : String(err) });
      return;
    }
    const cotId = stringValue(created.cot_id ?? created.cotId);
    const messageId = stringValue(created.message_id ?? created.messageId);
    if (!cotId || !messageId) {
      this.disabled = true;
      log.warn('cot', 'create-failed', {
        err: `CreateCOT missing ids: ${JSON.stringify(created).slice(0, 200)}`,
      });
      return;
    }
    this.ref = { cotId, messageId };
    log.info('cot', 'created', { cotId, messageId });
    this.enqueue('RUN_STARTED', {
      threadId: this.scope,
      runId: this.runId,
      input: { query: truncateUtf8Bytes(this.inputPreview, COT_INPUT_PREVIEW_MAX_BYTES) },
    });
    this.enqueue('STEP_STARTED', {
      stepId: `step-understand-${this.runId}`,
      stepName: '理解用户问题',
    });
  }

  enqueue(eventType: string, content: unknown): void {
    if (this.disabled || !this.ref) return;
    const timestamp = Math.max(Date.now(), this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    this.buffer.push({
      event_type: eventType,
      content: serializeCotContent(content, COT_EVENT_CONTENT_MAX_BYTES),
      timestamp,
    });
    this.scheduleFlush();
  }

  async finish(reason: string): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.flush();
    if (!this.ref) return;
    // 更新失败后不再追加事件，但已有 CoT 气泡仍需收尾，避免一直处于加载态；
    // 收尾状态保持本轮运行的真实结果，避免成功运行在飞书 CoT 中被标成「任务失败」。
    const completionReason = reason;
    try {
      await this.client.complete(this.ref, completionReason);
      log.info('cot', 'completed', { cotId: this.ref.cotId, reason: completionReason });
    } catch (err) {
      log.warn('cot', 'complete-failed', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  private scheduleFlush(): void {
    if (this.timer || this.flushing) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, COT_UPDATE_THROTTLE_MS);
  }

  private async flush(): Promise<void> {
    if (this.disabled || !this.ref) return;
    if (this.flushing) {
      await this.flushing;
      if (this.buffer.length > 0 && !this.disabled) await this.flush();
      return;
    }
    const buffered = this.buffer.splice(0);
    const events = this.visibleEvents(buffered);
    if (events.length === 0) return;
    this.flushing = this.sendBatch(this.ref, events)
      .catch((err) => {
        this.disabled = true;
        this.degradedReason = err instanceof Error ? err.message : String(err);
        log.warn('cot', 'update-failed', { err: this.degradedReason });
      })
      .finally(() => {
        this.flushing = undefined;
        if (this.buffer.length > 0 && !this.disabled) this.scheduleFlush();
      });
    await this.flushing;
  }

  private async sendBatch(ref: CotRef, events: CotEvent[]): Promise<void> {
    try {
      await this.client.update(ref, events);
    } catch (err) {
      if (!isContentTooLongError(err)) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      log.warn('cot', 'update-content-too-long-retry', { err: reason, count: events.length });
      const shrunk = shrinkBatchForRetry(events);
      if (shrunk.length === 0) return;
      await this.client.update(ref, shrunk);
    }
  }

  private visibleEvents(buffered: CotEvent[]): CotEvent[] {
    if (!this.showTools()) {
      return buffered.filter((event) => !COT_TOOL_EVENT_TYPES.has(event.event_type));
    }

    const visibleToolCalls = new Set(this.visibleToolCalls);
    const events: CotEvent[] = [];
    for (const event of buffered) {
      if (!COT_TOOL_EVENT_TYPES.has(event.event_type)) {
        events.push(event);
        continue;
      }
      const toolCallId = toolCallIdFromEvent(event);
      if (!toolCallId) continue;
      if (event.event_type === 'TOOL_CALL_START') {
        visibleToolCalls.add(toolCallId);
        events.push(event);
      } else if (visibleToolCalls.has(toolCallId)) {
        events.push(event);
        if (event.event_type === 'TOOL_CALL_RESULT') visibleToolCalls.delete(toolCallId);
      }
    }
    this.visibleToolCalls.clear();
    for (const id of visibleToolCalls) this.visibleToolCalls.add(id);
    return events;
  }
}

function toolCallIdFromEvent(event: CotEvent): string | undefined {
  try {
    const payload = JSON.parse(event.content) as { toolCallId?: unknown };
    return typeof payload.toolCallId === 'string' ? payload.toolCallId : undefined;
  } catch {
    return undefined;
  }
}

export function finalAnswerOnlyState(state: RunState): RunState {
  return {
    ...state,
    blocks: state.finalText
      ? [{ kind: 'text', content: state.finalText, streaming: false }]
      : state.blocks.filter((b) => b.kind === 'text'),
    reasoning: { content: '', active: false },
    footer: null,
  };
}

export async function consumeCotEvents(
  events: AsyncIterable<AgentEvent>,
  publisher: CotPublisher,
  opts: { detail: CotMessagesMode; showTools?: () => boolean },
): Promise<void> {
  let reasoningOpen = false;
  let textMessageOpen = false;
  let textMessageIndex = 0;
  let textMessageId: string | undefined;
  const pendingTextDeltas: string[] = [];
  const toolBrief = new Map<string, { name: string; input: unknown }>();
  const reasoningMessageId = `reasoning-${publisher.runId}`;
  const understandStep = { stepId: `step-understand-${publisher.runId}`, stepName: '理解用户问题' };
  const processStep = { stepId: `step-process-${publisher.runId}`, stepName: '处理任务' };
  const resultsStep = { stepId: `step-results-${publisher.runId}`, stepName: '整理结果' };
  let activeStep: typeof understandStep | undefined = understandStep;

  try {
    for await (const evt of events) {
      if (evt.type === 'system' || evt.type === 'usage') continue;
      if (evt.type === 'thinking') {
        flushPendingText();
        closeTextIfNeeded();
        moveToStep(processStep);
        if (!reasoningOpen) {
          reasoningOpen = true;
          publisher.enqueue('REASONING_START', { messageId: reasoningMessageId });
          publisher.enqueue('REASONING_MESSAGE_START', {
            messageId: reasoningMessageId,
            role: 'reasoning',
          });
        }
        publisher.enqueue('REASONING_MESSAGE_CONTENT', {
          messageId: reasoningMessageId,
          delta: truncateUtf8Bytes(evt.delta, COT_TEXT_MAX_BYTES),
        });
        continue;
      }
      if (evt.type === 'tool_use') {
        flushPendingText();
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        moveToStep(processStep);
        if (!showTools()) continue;
        const toolCallId = evt.id;
        const detailed = opts.detail === 'detailed';
        const showSummary = opts.detail === 'brief' || detailed;
        const title = showSummary ? cotBriefToolTitle(evt.name, evt.input, 'running') : '正在调用工具';
        toolBrief.set(toolCallId, { name: evt.name, input: evt.input });
        publisher.enqueue('TOOL_CALL_START', {
          toolCallId,
          icon: showSummary ? cotToolIcon(evt.name) : 'default',
          // 简略模式只保留调用摘要，不留下无法原位更新的“运行中”标记。
          title: opts.detail === 'brief' ? title.replace(/^⏳ /u, '') : title,
          toolCallName: showSummary ? evt.name : 'tool',
        });
        if (detailed && evt.input !== undefined) {
          publisher.enqueue('TOOL_CALL_ARGS', {
            toolCallId,
            delta: formatCotToolArgs(evt.name, evt.input),
          });
        }
        publisher.enqueue('TOOL_CALL_END', { toolCallId });
        continue;
      }
      if (evt.type === 'tool_result') {
        flushPendingText();
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        moveToStep(processStep);
        if (!showTools()) {
          toolBrief.delete(evt.id);
          continue;
        }
        const detailed = opts.detail === 'detailed';
        const brief = toolBrief.get(evt.id);
        if (!brief) continue;
        publisher.enqueue('TOOL_CALL_RESULT', {
          messageId: `tool-result-${evt.id}`,
          toolCallId: evt.id,
          role: 'tool',
          content: detailed
            ? { type: 'code', code: truncateUtf8Bytes(evt.output ?? '', COT_TOOL_OUTPUT_MAX_BYTES) }
            : '',
        });
        toolBrief.delete(evt.id);
        continue;
      }
      if (evt.type === 'text') {
        closeReasoningIfNeeded();
        moveToStep(processStep);
        pendingTextDeltas.push(evt.delta);
        continue;
      }
      if (evt.type === 'final_text') {
        flushPendingText(evt.content);
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        moveToStep(resultsStep);
        continue;
      }
      if (evt.type === 'done' || evt.type === 'error') {
        flushPendingText();
        closeReasoningIfNeeded();
        closeTextIfNeeded();
        const interrupted = evt.terminationReason === 'interrupted';
        if (interrupted) {
          publishTextDelta('本轮任务已中断。');
          closeTextIfNeeded();
        }
        finishStep();
        if (evt.type === 'error' && !interrupted) {
          publisher.enqueue('RUN_ERROR', {
            message: truncateUtf8Bytes(evt.message, COT_ERROR_MAX_BYTES),
            code: evt.terminationReason ?? 'error',
          });
          await publisher.finish('error');
        } else {
          const status = evt.terminationReason === 'normal' ? 'done' : evt.terminationReason ?? 'done';
          publisher.enqueue('RUN_FINISHED', {
            threadId: publisher.scope,
            runId: publisher.runId,
            status,
          });
          // done 表示过程气泡结束；任务是否成功仍由 RUN_FINISHED 和结果卡的真实终态表达。
          await publisher.finish(status === 'done' || interrupted ? 'done' : 'error');
        }
        return;
      }
    }
    flushPendingText();
    closeReasoningIfNeeded();
    closeTextIfNeeded();
    finishStep();
    await publisher.finish('done');
  } catch (err) {
    log.warn('cot', 'consume-failed', { err: err instanceof Error ? err.message : String(err) });
    flushPendingText();
    closeReasoningIfNeeded();
    closeTextIfNeeded();
    finishStep();
    await publisher.finish('error');
  }

  function moveToStep(step: typeof understandStep): void {
    if (activeStep?.stepId === step.stepId) return;
    finishStep();
    activeStep = step;
    publisher.enqueue('STEP_STARTED', step);
  }

  function finishStep(): void {
    if (!activeStep) return;
    publisher.enqueue('STEP_FINISHED', activeStep);
    activeStep = undefined;
  }

  function flushPendingText(finalAnswer?: string): void {
    if (pendingTextDeltas.length === 0) return;
    const pendingText = pendingTextDeltas.join('');
    const matchingFinalLength = finalAnswer && pendingText.endsWith(finalAnswer)
      ? Array.from(finalAnswer).length
      : 0;
    let remaining = Array.from(pendingText).length - matchingFinalLength;
    for (const delta of pendingTextDeltas) {
      if (remaining <= 0) break;
      const characters = Array.from(delta);
      const visible = characters.length > remaining
        ? characters.slice(0, remaining).join('')
        : delta;
      if (visible) publishTextDelta(visible);
      remaining -= Array.from(visible).length;
    }
    pendingTextDeltas.length = 0;
  }

  function publishTextDelta(delta: string): void {
    if (!textMessageOpen) {
      textMessageOpen = true;
      textMessageId = `text-${publisher.runId}-${++textMessageIndex}`;
      publisher.enqueue('TEXT_MESSAGE_START', { messageId: textMessageId, role: 'assistant' });
    }
    publisher.enqueue('TEXT_MESSAGE_CONTENT', {
      messageId: textMessageId,
      delta: truncateUtf8Bytes(delta, COT_TEXT_MAX_BYTES),
    });
  }

  function closeReasoningIfNeeded(): void {
    if (!reasoningOpen) return;
    reasoningOpen = false;
    publisher.enqueue('REASONING_MESSAGE_END', { messageId: reasoningMessageId });
    publisher.enqueue('REASONING_END', { messageId: reasoningMessageId });
  }

  function showTools(): boolean {
    return opts.showTools?.() ?? true;
  }

  function closeTextIfNeeded(): void {
    if (!textMessageOpen || !textMessageId) return;
    publisher.enqueue('TEXT_MESSAGE_END', { messageId: textMessageId });
    textMessageOpen = false;
    textMessageId = undefined;
  }
}

export function cotBriefToolTitle(
  name: string,
  input: unknown,
  status: 'running' | 'done' | 'error' = 'running',
): string {
  return toolHeaderText({ id: 'cot-tool', name, input, status }).replace(/\*\*/g, '');
}

function cotToolIcon(name: string): string {
  const lower = String(name ?? '').toLowerCase();
  if (lower.includes('search') || lower.includes('grep') || lower.includes('rg')) return 'search';
  if (lower.includes('read')) return 'read';
  if (lower.includes('write') || lower.includes('edit') || lower.includes('file_change') || lower.includes('filechange')) return 'write';
  if (lower.includes('doc')) return 'doc';
  if (lower.includes('calendar')) return 'calendar';
  if (lower.includes('task')) return 'task';
  if (lower.includes('command') || lower.includes('bash')) return 'bash';
  return 'default';
}

const FILE_BODY_TOOL_NAMES = new Set(['Write', 'Edit', 'NotebookEdit', 'file_change']);
const FILE_BODY_ARG_KEYS = new Set(['content', 'old_string', 'new_string', 'new_source', 'diff']);

function summarizeLargeFileArgField(key: string, value: unknown): unknown {
  if (FILE_BODY_ARG_KEYS.has(key) && typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf8');
    return bytes > COT_TOOL_ARG_FIELD_SUMMARY_BYTES ? `[omitted ${bytes} bytes]` : value;
  }
  return value;
}

function summarizeRecordFields(record: Record<string, unknown>): Record<string, unknown> {
  const summarized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    summarized[key] = summarizeLargeFileArgField(key, value);
  }
  return summarized;
}

function formatCotToolArgs(toolName: string, input: unknown): string {
  let payload = input;
  if (FILE_BODY_TOOL_NAMES.has(toolName) && input && typeof input === 'object' && !Array.isArray(input)) {
    const summarized = summarizeRecordFields(input as Record<string, unknown>);
    if (toolName === 'file_change' && Array.isArray(summarized.changes)) {
      summarized.changes = summarized.changes.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? summarizeRecordFields(item as Record<string, unknown>)
          : item,
      );
    }
    payload = summarized;
  }
  const serialized = JSON.stringify(payload) ?? '';
  return truncateUtf8Bytes(serialized, COT_TOOL_ARGS_MAX_BYTES);
}

function truncateUtf8Bytes(value: unknown, maxBytes: number): string {
  const text = String(value ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '...';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) return suffix.slice(0, maxBytes);
  const budget = maxBytes - suffixBytes;
  let used = 0;
  let out = '';
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out}${suffix}`;
}

function serializeCotContent(content: unknown, maxBytes: number): string {
  const raw = JSON.stringify(content);
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw;
  const trimmed = trimCotPayloadToBytes(content, maxBytes);
  const serialized = JSON.stringify(trimmed);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) return serialized;
  return JSON.stringify({});
}

function trimCotPayloadToBytes(content: unknown, maxBytes: number): unknown {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return typeof content === 'string' ? truncateUtf8Bytes(content, Math.max(0, maxBytes - 2)) : content;
  }
  const copy: Record<string, unknown> = { ...(content as Record<string, unknown>) };
  const nestedInput = copy.input;
  if (nestedInput && typeof nestedInput === 'object' && !Array.isArray(nestedInput)) {
    copy.input = { ...(nestedInput as Record<string, unknown>) };
  }
  const nestedContent = copy.content;
  if (nestedContent && typeof nestedContent === 'object' && !Array.isArray(nestedContent)) {
    copy.content = { ...(nestedContent as Record<string, unknown>) };
  }
  const fields: Array<{ get(): unknown; set(v: string): void }> = [
    { get: () => copy.delta, set: (v) => { copy.delta = v; } },
    { get: () => copy.content, set: (v) => { copy.content = v; } },
    {
      get: () =>
        copy.content && typeof copy.content === 'object' && !Array.isArray(copy.content)
          ? (copy.content as Record<string, unknown>).code
          : undefined,
      set: (v) => {
        if (copy.content && typeof copy.content === 'object' && !Array.isArray(copy.content)) {
          (copy.content as Record<string, unknown>).code = v;
        }
      },
    },
    { get: () => copy.message, set: (v) => { copy.message = v; } },
    { get: () => copy.title, set: (v) => { copy.title = v; } },
    {
      get: () => (copy.input && typeof copy.input === 'object' ? (copy.input as Record<string, unknown>).query : undefined),
      set: (v) => {
        if (copy.input && typeof copy.input === 'object') {
          (copy.input as Record<string, unknown>).query = v;
        }
      },
    },
  ];
  for (const field of fields) {
    const current = field.get();
    if (typeof current !== 'string') continue;
    const totalBytes = Buffer.byteLength(JSON.stringify(copy), 'utf8');
    if (totalBytes <= maxBytes) return copy;
    let lo = 0;
    let hi = Buffer.byteLength(current, 'utf8');
    let best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = truncateUtf8Bytes(current, mid);
      field.set(candidate);
      if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    field.set(best);
    if (Buffer.byteLength(JSON.stringify(copy), 'utf8') <= maxBytes) return copy;
  }
  return copy;
}

function isContentTooLongError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /content too long/i.test(msg);
}

function shrinkBatchForRetry(events: readonly CotEvent[]): CotEvent[] {
  const shrunk: CotEvent[] = [];
  for (const event of events) {
    if (event.event_type === 'TOOL_CALL_ARGS') continue;
    let content = event.content;
    if (Buffer.byteLength(content, 'utf8') > COT_RETRY_EVENT_CONTENT_MAX_BYTES) {
      try {
        const parsed = JSON.parse(content);
        content = serializeCotContent(parsed, COT_RETRY_EVENT_CONTENT_MAX_BYTES);
      } catch {
        content = JSON.stringify({});
      }
    }
    shrunk.push({ ...event, content });
  }
  return shrunk;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
