import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isSafeAntigravityId, resolveAntigravityDataDirs } from '../agent/antigravity/binary';
import { log } from '../core/logger';

const execFileAsync = promisify(execFile);

const DEFAULT_LIMIT = 5;
const CLI_TIMEOUT_MS = 5_000;
const CLI_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const SUMMARY_QUERY_SQL = `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris FROM conversation_summaries WHERE parent_conversation_id = '' AND nesting_depth = 0 AND non_top_level = 0 AND killed = 0 AND step_count > 0 ORDER BY last_modified_time DESC`;

export interface AntigravitySessionHistoryEntry {
  sessionId: string;
  title: string;
  preview: string;
  stepCount: number;
  updatedAtMs: number;
}

export interface ListAntigravityHistoryOptions {
  cwd: string;
  limit?: number;
  env?: NodeJS.ProcessEnv;
  dataDirs?: string[];
  sqliteDriver?: 'auto' | 'node' | 'cli';
}

interface RawSummaryRow {
  conversation_id?: unknown;
  title?: unknown;
  preview?: unknown;
  step_count?: unknown;
  last_modified_time?: unknown;
  workspace_uris?: unknown;
}

interface NodeSqliteDatabaseSync {
  prepare(sql: string): { all(): unknown[] };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => NodeSqliteDatabaseSync;
}

/**
 * List top-level Antigravity CLI conversations matching `cwd` by read-only
 * inspection of `<app data>/conversation_summaries.db`.
 *
 * Prefers Node's built-in `node:sqlite` (`readOnly: true`) and falls back to
 * `sqlite3 -readonly -json` on older Node versions (zero native npm deps).
 */
export async function listAntigravitySessionHistory(
  opts: ListAntigravityHistoryOptions,
): Promise<AntigravitySessionHistoryEntry[]> {
  const limit = Math.max(1, opts.limit ?? DEFAULT_LIMIT);
  const targetCwd = normalizePathForCompare(opts.cwd);
  const dataDirs = opts.dataDirs ?? resolveAntigravityDataDirs(opts.env);
  const driver = opts.sqliteDriver ?? 'auto';
  const byId = new Map<string, AntigravitySessionHistoryEntry>();
  let foundDbCount = 0;

  for (const dataDir of dataDirs) {
    const dbPath = join(dataDir, 'conversation_summaries.db');
    if (!existsSync(dbPath)) continue;
    foundDbCount += 1;

    const rows = await querySummaryRows(dbPath, driver);
    for (const raw of rows) {
      const sessionId = typeof raw.conversation_id === 'string' ? raw.conversation_id.trim() : '';
      if (!isSafeAntigravityId(sessionId)) continue;
      if (!existsSync(join(dataDir, 'conversations', `${sessionId}.db`))) continue;
      if (!matchesWorkspace(raw.workspace_uris, targetCwd)) continue;

      const stepCount = typeof raw.step_count === 'number' ? raw.step_count : Number(raw.step_count ?? 0);
      if (!Number.isFinite(stepCount) || stepCount <= 0) continue;

      const updatedAtMs = parseSummaryTimestamp(raw.last_modified_time);
      const title = typeof raw.title === 'string' ? raw.title.trim() : '';
      const preview = typeof raw.preview === 'string' ? raw.preview.trim() : '';
      const existing = byId.get(sessionId);
      if (!existing || updatedAtMs > existing.updatedAtMs) {
        byId.set(sessionId, {
          sessionId,
          title,
          preview,
          stepCount,
          updatedAtMs,
        });
      }
    }
  }

  if (foundDbCount === 0) {
    log.warn('session', 'antigravity-history-db-missing', { dataDirs });
  }

  return [...byId.values()]
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, limit);
}

async function querySummaryRows(
  dbPath: string,
  driver: 'auto' | 'node' | 'cli',
): Promise<RawSummaryRow[]> {
  if (driver === 'auto' || driver === 'node') {
    const nodeRows = await queryWithNodeSqlite(dbPath);
    if (nodeRows !== undefined) return nodeRows;
    if (driver === 'node') return [];
  }
  const cliRows = await queryWithSqliteCli(dbPath);
  return cliRows ?? [];
}

async function queryWithNodeSqlite(dbPath: string): Promise<RawSummaryRow[] | undefined> {
  const mod = loadNodeSqlite();
  if (!mod) return undefined;

  let db: NodeSqliteDatabaseSync | undefined;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    return db.prepare(SUMMARY_QUERY_SQL).all() as RawSummaryRow[];
  } catch (err) {
    log.warn('session', 'antigravity-history-failed', {
      driver: 'node:sqlite',
      dbPath,
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function loadNodeSqlite(): NodeSqliteModule | undefined {
  try {
    const getBuiltin = (process as unknown as {
      getBuiltinModule?: (id: string) => unknown;
    }).getBuiltinModule;
    if (typeof getBuiltin === 'function') {
      const mod = getBuiltin('node:sqlite') as NodeSqliteModule | undefined;
      if (mod && typeof mod.DatabaseSync === 'function') return mod;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function queryWithSqliteCli(dbPath: string): Promise<RawSummaryRow[] | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'sqlite3',
      ['-readonly', '-json', dbPath, SUMMARY_QUERY_SQL],
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
      },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? (parsed as RawSummaryRow[]) : [];
  } catch (err) {
    log.warn('session', 'antigravity-history-failed', {
      driver: 'sqlite3',
      dbPath,
      message: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

function matchesWorkspace(rawWorkspaceUris: unknown, targetCwd: string): boolean {
  if (typeof rawWorkspaceUris !== 'string' || !rawWorkspaceUris.trim()) return false;
  let uris: unknown;
  try {
    uris = JSON.parse(rawWorkspaceUris) as unknown;
  } catch {
    return false;
  }
  if (!Array.isArray(uris)) return false;
  for (const item of uris) {
    if (typeof item !== 'string' || !item.trim()) continue;
    let localPath: string;
    try {
      localPath = item.startsWith('file://') ? fileURLToPath(item) : item;
    } catch {
      continue;
    }
    if (normalizePathForCompare(localPath) === targetCwd) return true;
  }
  return false;
}

function normalizePathForCompare(input: string): string {
  const abs = resolve(input);
  let canonical = abs;
  try {
    canonical = realpathSync(abs);
  } catch {
    canonical = abs;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Parse Go/SQLite timestamp strings such as `2026-12-26 11:00:00.987654321+00:00`
 * into epoch milliseconds.
 */
export function parseSummaryTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const iso = raw
    .trim()
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+/, '.$1');
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}
