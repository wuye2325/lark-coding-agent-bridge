import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent } from '../types';
import {
  extractWrittenFilesFromInput,
  recordValue,
  stringValue,
  truncate,
} from './acp-protocol';
import { resolveAntigravityDataDirs } from './binary';

export interface SubagentDispatchInfo {
  conversationId: string;
  logPath?: string;
  role: string;
}

interface PendingSubagentTool {
  id: string;
  name: string;
  input: unknown;
}

interface TrackedSubagent {
  conversationId: string;
  role: string;
  logPath: string;
  pendingTools: PendingSubagentTool[];
  sentToParent: boolean;
  done: boolean;
}

interface FileCursor {
  byteOffset: number;
  partialLine: string;
}

const DEFAULT_MAX_READER_ENTRIES = 64;
const MAX_SUBAGENT_OUTPUT_CHARS = 1000;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;

/**
 * Extract subagent conversationId, transcript path, and human-readable role
 * from an `invoke_subagent` tool call input and output receipt.
 */
export function extractSubagentDispatch(
  rawInput: unknown,
  rawOutput: string,
  env: NodeJS.ProcessEnv = process.env,
): SubagentDispatchInfo | undefined {
  const payload = parseEmbeddedJson(rawOutput);
  const conversationId = stringValue(payload?.conversationId)?.trim();
  if (!conversationId || !SAFE_CONVERSATION_ID.test(conversationId) || conversationId.includes('..')) {
    return undefined;
  }

  const inputRec = recordValue(rawInput);
  const role =
    unwrapJsonString(inputRec?.Role) ??
    unwrapJsonString(inputRec?.TypeName) ??
    conversationId.slice(0, 8);

  const logUri = stringValue(payload?.logAbsoluteUri)?.trim();
  let logPath: string | undefined;
  if (logUri) {
    try {
      logPath = logUri.startsWith('file://') ? fileURLToPath(logUri) : logUri;
    } catch {
      logPath = undefined;
    }
  }
  if (!logPath) {
    const dirs = resolveAntigravityDataDirs(env);
    for (const dir of dirs) {
      const candidate = join(dir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(candidate)) {
        logPath = candidate;
        break;
      }
    }
    if (!logPath && dirs[0]) {
      logPath = join(dirs[0], 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    }
  }

  return {
    conversationId,
    ...(logPath ? { logPath } : {}),
    role,
  };
}

/**
 * Byte-offset incremental JSONL line reader with per-file deletion cleanup
 * and strict single-entry LRU eviction (avoiding PM-463 full-map clear cliffs).
 */
export class IncrementalLineReader {
  private readonly cursors = new Map<string, FileCursor>();
  private readonly maxEntries: number;

  constructor(opts: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_READER_ENTRIES);
  }

  get size(): number {
    return this.cursors.size;
  }

  async readNewLines(filePath: string): Promise<string[]> {
    let info;
    try {
      info = await stat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cursors.delete(filePath);
      }
      return [];
    }
    if (!info.isFile()) return [];

    let cursor = this.cursors.get(filePath);
    if (!cursor) {
      cursor = { byteOffset: 0, partialLine: '' };
    } else {
      // Promote to most-recently-used.
      this.cursors.delete(filePath);
    }

    if (info.size < cursor.byteOffset) {
      // File was truncated or replaced with a shorter file.
      cursor.byteOffset = 0;
      cursor.partialLine = '';
    }

    this.cursors.set(filePath, cursor);
    this.evictOldestIfNeeded();

    const bytesToRead = info.size - cursor.byteOffset;
    if (bytesToRead <= 0) return [];

    const buf = Buffer.allocUnsafe(bytesToRead);
    let bytesRead = 0;
    const handle = await open(filePath, 'r');
    try {
      const result = await handle.read(buf, 0, bytesToRead, cursor.byteOffset);
      bytesRead = result.bytesRead;
    } finally {
      await handle.close();
    }
    if (bytesRead <= 0) return [];

    cursor.byteOffset += bytesRead;
    const chunk = cursor.partialLine + buf.subarray(0, bytesRead).toString('utf8');
    const parts = chunk.split('\n');
    cursor.partialLine = parts.pop() ?? '';
    return parts.map((line) => line.replace(/\r$/, '')).filter((line) => line.trim().length > 0);
  }

  private evictOldestIfNeeded(): void {
    while (this.cursors.size > this.maxEntries) {
      const oldestKey = this.cursors.keys().next().value;
      if (oldestKey === undefined) break;
      this.cursors.delete(oldestKey);
    }
  }
}

/**
 * Tracks subagents dispatched via `invoke_subagent` during a single run by
 * incrementally reading each subagent's `transcript.jsonl`. Emits flat,
 * role-prefixed `tool_use` / `tool_result` events (never forwarding private
 * subagent `thinking`) so CoT shows live progress, no-progress timers stay
 * alive, and written files flow into the result card.
 */
export class AntigravitySubagentTracker {
  private readonly reader: IncrementalLineReader;
  private readonly tracked = new Map<string, TrackedSubagent>();
  private readonly env: NodeJS.ProcessEnv;
  private disposed = false;

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    opts: { maxReaderEntries?: number; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.reader = new IncrementalLineReader({ maxEntries: opts.maxReaderEntries });
    this.env = opts.env ?? process.env;
  }

  registerDispatch(rawInput: unknown, rawOutput: string): boolean {
    if (this.disposed) return false;
    const info = extractSubagentDispatch(rawInput, rawOutput, this.env);
    if (!info || !info.logPath) return false;
    if (this.tracked.has(info.conversationId)) return false;

    this.tracked.set(info.conversationId, {
      conversationId: info.conversationId,
      role: info.role,
      logPath: info.logPath,
      pendingTools: [],
      sentToParent: false,
      done: false,
    });
    return true;
  }

  hasActive(): boolean {
    if (this.disposed) return false;
    for (const sub of this.tracked.values()) {
      if (!sub.done) return true;
    }
    return false;
  }

  async poll(): Promise<void> {
    if (this.disposed) return;
    for (const sub of this.tracked.values()) {
      if (sub.done) continue;
      const lines = await this.reader.readNewLines(sub.logPath);
      for (const line of lines) {
        if (this.disposed) return;
        this.processLine(sub, line);
        if (sub.done) break;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.tracked.clear();
  }

  private processLine(sub: TrackedSubagent, line: string): void {
    let row: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      const rec = recordValue(parsed);
      if (!rec) return;
      row = rec;
    } catch {
      return;
    }

    const stepType = stringValue(row.type);
    const stepIndex = typeof row.step_index === 'number' ? row.step_index : 0;

    if (stepType === 'PLANNER_RESPONSE') {
      // Deliberately skip `row.thinking` so parallel subagents don't flood main CoT.
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      if (toolCalls.length > 0) {
        for (let idx = 0; idx < toolCalls.length; idx++) {
          const tc = recordValue(toolCalls[idx]);
          const toolName = stringValue(tc?.name);
          if (!toolName) continue;
          const id = `subagent:${sub.conversationId}:${stepIndex}:${idx}`;
          const parsedArgs = unwrapArgsObject(tc?.args);
          sub.pendingTools.push({ id, name: toolName, input: parsedArgs });
          this.emit({
            type: 'tool_use',
            id,
            name: `[子代理·${sub.role}] ${toolName}`,
            input: parsedArgs,
          });
        }
        return;
      }

      const content = stringValue(row.content);
      if (content?.trim() || sub.sentToParent) {
        this.finishSubagent(sub);
      }
      return;
    }

    if (stepType === 'GENERIC') {
      const pending = sub.pendingTools.shift();
      if (!pending) return;
      const status = stringValue(row.status)?.toUpperCase();
      const exitCode = typeof row.exit_code === 'number' ? row.exit_code : undefined;
      const isError =
        status === 'ERROR' ||
        status === 'FAILED' ||
        (exitCode !== undefined && exitCode !== 0);
      const output = truncate(stringValue(row.content) ?? '', MAX_SUBAGENT_OUTPUT_CHARS);
      const writtenFiles = isError
        ? []
        : extractWrittenFilesFromInput(pending.name, pending.input);

      this.emit({
        type: 'tool_result',
        id: pending.id,
        output,
        isError,
        ...(writtenFiles.length > 0 ? { writtenFiles } : {}),
      });

      if (!isError && pending.name === 'send_message') {
        sub.sentToParent = true;
      }
    }
  }

  private finishSubagent(sub: TrackedSubagent): void {
    while (sub.pendingTools.length > 0) {
      const pending = sub.pendingTools.shift()!;
      this.emit({
        type: 'tool_result',
        id: pending.id,
        output: '',
        isError: false,
      });
    }
    sub.done = true;
  }
}

function parseEmbeddedJson(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const rec = recordValue(JSON.parse(trimmed));
    if (rec) return rec;
  } catch {
    // Fall through to embedded JSON object scan.
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    return recordValue(JSON.parse(trimmed.slice(start, end + 1)));
  } catch {
    return undefined;
  }
}

function unwrapJsonString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') trimmed = parsed.trim();
    } catch {
      // Keep original string.
    }
  }
  return trimmed || undefined;
}

function unwrapArgsObject(raw: unknown): unknown {
  const rec = recordValue(raw);
  if (!rec) return raw ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && v.startsWith('"') && v.endsWith('"')) {
      try {
        out[k] = JSON.parse(v) as unknown;
        continue;
      } catch {
        // Keep raw value.
      }
    }
    out[k] = v;
  }
  return out;
}
