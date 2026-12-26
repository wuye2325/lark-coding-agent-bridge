import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AGY_PROBE_ENV, resolveAntigravityBinary } from './antigravity/binary';
import { recordValue, stringValue, numberValue } from './antigravity/acp-protocol';

const execFileAsync = promisify(execFile);

export const DEFAULT_USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_KEY = 'default';

export interface AntigravityQuotaBucket {
  id?: string;
  name: string;
  window: '5h' | 'weekly' | 'other';
  remainingPercent: number;
  resetTime?: string;
}

export interface AntigravityQuotaGroup {
  name: string;
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityUsageSnapshot {
  fetchedAt: number;
  groups: AntigravityQuotaGroup[];
}

export type AntigravityUsageResult =
  | { ok: true; snapshot: AntigravityUsageSnapshot }
  | { ok: false; error: string };

export interface FetchAntigravityUsageOptions {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  force?: boolean;
  cacheKey?: string;
  now?: number;
}

const usageCache = new Map<string, AntigravityUsageSnapshot>();

/**
 * Synchronous, non-blocking read of a fresh cached `agy usage` snapshot
 * (within 5-minute TTL). Used by `/status` in private chats.
 */
export function getCachedAntigravityUsage(
  cacheKey = DEFAULT_CACHE_KEY,
  now = Date.now(),
): AntigravityUsageSnapshot | undefined {
  const cached = usageCache.get(cacheKey);
  if (!cached) return undefined;
  if (now - cached.fetchedAt >= DEFAULT_USAGE_CACHE_TTL_MS) {
    usageCache.delete(cacheKey);
    return undefined;
  }
  return cached;
}

export function setCachedAntigravityUsageForTests(
  snapshot: AntigravityUsageSnapshot,
  cacheKey = DEFAULT_CACHE_KEY,
): void {
  usageCache.set(cacheKey, snapshot);
}

export function clearAntigravityUsageCacheForTests(): void {
  usageCache.clear();
}

/**
 * Execute `agy usage --json` (with `AGY_CLI_DISABLE_AUTO_UPDATE=true`), parse
 * account quota buckets, and update the 5-minute in-process cache.
 */
export async function fetchAntigravityUsage(
  opts: FetchAntigravityUsageOptions = {},
): Promise<AntigravityUsageResult> {
  const cacheKey = opts.cacheKey ?? DEFAULT_CACHE_KEY;
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    const cached = getCachedAntigravityUsage(cacheKey, now);
    if (cached) return { ok: true, snapshot: cached };
  }

  const env = { ...(opts.env ?? process.env), ...AGY_PROBE_ENV };
  let binary: string;
  try {
    binary = await resolveAntigravityBinary(opts.binary, env);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const { stdout } = await execFileAsync(binary, ['usage', '--json'], {
      env,
      timeout: opts.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const snapshot = parseAntigravityUsageOutput(stdout, opts.now ?? Date.now());
    if (!snapshot) {
      return { ok: false, error: '无法解析 agy usage 输出' };
    }
    usageCache.set(cacheKey, snapshot);
    return { ok: true, snapshot };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * Parse `agy usage --json` structured output, falling back to TSV text parsing
 * (`group\tbucketName\tpercent\tresetTime`) when structured groups are absent.
 */
export function parseAntigravityUsageOutput(
  stdout: string,
  now = Date.now(),
): AntigravityUsageSnapshot | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;

  let tsvCandidate = trimmed;
  try {
    const parsed = recordValue(JSON.parse(trimmed));
    if (parsed) {
      const commandRec = recordValue(parsed.command);
      const dataRec = recordValue(commandRec?.data);
      const rawGroups = Array.isArray(dataRec?.groups) ? dataRec.groups : undefined;
      if (rawGroups && rawGroups.length > 0) {
        const groups = parseStructuredGroups(rawGroups);
        if (groups.length > 0) return { fetchedAt: now, groups };
      }
      const responseText = stringValue(parsed.response);
      if (responseText) tsvCandidate = responseText;
    }
  } catch {
    // Not JSON — fall through to TSV parser.
  }

  const tsvGroups = parseTsvGroups(tsvCandidate);
  if (tsvGroups.length > 0) {
    return { fetchedAt: now, groups: tsvGroups };
  }
  return undefined;
}

function parseStructuredGroups(rawGroups: unknown[]): AntigravityQuotaGroup[] {
  const groups: AntigravityQuotaGroup[] = [];
  for (const item of rawGroups) {
    const rec = recordValue(item);
    const name = stringValue(rec?.name)?.trim();
    const rawBuckets = Array.isArray(rec?.buckets) ? rec.buckets : [];
    if (!name || rawBuckets.length === 0) continue;

    const buckets: AntigravityQuotaBucket[] = [];
    for (const b of rawBuckets) {
      const bRec = recordValue(b);
      const bName = stringValue(bRec?.name)?.trim();
      const fraction = numberValue(bRec?.remaining_fraction);
      if (!bName || fraction === undefined) continue;
      const id = stringValue(bRec?.id)?.trim();
      const rawWindow = stringValue(bRec?.window)?.toLowerCase();
      const window: AntigravityQuotaBucket['window'] =
        rawWindow === '5h' || rawWindow === 'weekly'
          ? rawWindow
          : inferWindow(bName);
      const resetTime = stringValue(bRec?.reset_time)?.trim() || undefined;
      buckets.push({
        ...(id ? { id } : {}),
        name: bName,
        window,
        remainingPercent: clampPercent(Math.round(fraction * 100)),
        ...(resetTime ? { resetTime } : {}),
      });
    }
    if (buckets.length > 0) groups.push({ name, buckets });
  }
  return groups;
}

function parseTsvGroups(text: string): AntigravityQuotaGroup[] {
  const byName = new Map<string, AntigravityQuotaBucket[]>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const cols = rawLine.split('\t');
    const groupName = cols[0]?.trim();
    const bucketName = cols[1]?.trim();
    const percentRaw = cols[2]?.trim();
    const resetTime = cols[3]?.trim() || undefined;
    if (!groupName || !bucketName || !percentRaw) continue;
    const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(percentRaw);
    if (!match) continue;
    const percent = clampPercent(Math.round(Number(match[1])));
    const list = byName.get(groupName) ?? [];
    list.push({
      name: bucketName,
      window: inferWindow(bucketName),
      remainingPercent: percent,
      ...(resetTime ? { resetTime } : {}),
    });
    byName.set(groupName, list);
  }
  return [...byName.entries()].map(([name, buckets]) => ({ name, buckets }));
}

function inferWindow(label: string): AntigravityQuotaBucket['window'] {
  const lower = label.toLowerCase();
  if (lower.includes('five hour') || lower.includes('5h') || lower.includes('5-hour')) return '5h';
  if (lower.includes('week')) return 'weekly';
  return 'other';
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function shortenGroupName(name: string): string {
  if (/^gemini models$/i.test(name)) return 'Gemini';
  if (/^claude and gpt models$/i.test(name)) return 'Claude/GPT';
  return name.replace(/\s+models?$/i, '').trim() || name;
}

/**
 * Single-line summary for `/status` and `/doctor`.
 * Example: `Gemini 5h 96% / 周 96%；Claude/GPT 5h 100% / 周 47%`
 */
export function formatAntigravityUsageSummary(snapshot: AntigravityUsageSnapshot): string {
  return snapshot.groups
    .map((group) => {
      const fiveHour = group.buckets.find((b) => b.window === '5h');
      const weekly = group.buckets.find((b) => b.window === 'weekly');
      const parts: string[] = [];
      if (fiveHour) parts.push(`5h ${fiveHour.remainingPercent}%`);
      if (weekly) parts.push(`周 ${weekly.remainingPercent}%`);
      if (parts.length === 0) {
        for (const b of group.buckets) parts.push(`${b.name} ${b.remainingPercent}%`);
      }
      return `${shortenGroupName(group.name)} ${parts.join(' / ')}`;
    })
    .join('；');
}

/**
 * Multi-line Chinese report for `/usage`.
 */
export function formatAntigravityUsageReport(
  snapshot: AntigravityUsageSnapshot,
  now = Date.now(),
): string {
  const lines = ['**Antigravity 账号配额**'];
  for (const group of snapshot.groups) {
    lines.push('', `**${group.name}**`);
    for (const bucket of group.buckets) {
      const windowLabel =
        bucket.window === '5h'
          ? '5 小时'
          : bucket.window === 'weekly'
            ? '每周'
            : bucket.name;
      const resetSuffix = bucket.resetTime
        ? `（重置：${formatResetTime(bucket.resetTime, now)}）`
        : '';
      lines.push(`- ${windowLabel}剩余：**${bucket.remainingPercent}%**${resetSuffix}`);
    }
  }
  return lines.join('\n');
}

function formatResetTime(iso: string, now: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMs = ts - now;
  const local = new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (diffMs <= 0) return `即将重置（${local}）`;
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} 分钟后，${local}`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 24) return mins > 0 ? `${hours} 小时 ${mins} 分钟后，${local}` : `${hours} 小时后，${local}`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后，${local}` : `${days} 天后，${local}`;
}
