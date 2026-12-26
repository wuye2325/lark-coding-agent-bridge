import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_MODEL, REASONING_EFFORT_LEVELS, supportedModels, type ModelOption } from './models';
import { AGY_PROBE_ENV, resolveAntigravityBinary } from './antigravity/binary';

export interface AntigravityModelEntry {
  /** Base model ID (with reasoning-effort suffix folded out). */
  slug: string;
  /** Human-readable base label (with trailing `(High)` etc. stripped). */
  label: string;
  /** Supported `thought_level` values in canonical order. Empty for models like Orchestrator. */
  efforts: string[];
}

export interface AntigravityDiscoveryOptions {
  binaryPath?: string;
  cachePath?: string;
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  now?: number;
}

export interface DiscoveredAntigravityCatalog {
  models: AntigravityModelEntry[];
  fromCache: boolean;
  fetchedAt?: number;
}

interface StoredCatalogCache {
  version: 1;
  fetchedAt: number;
  models: AntigravityModelEntry[];
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
const LABEL_SUFFIX_RE = /\s*\((none|low|medium|high|xhigh|max|extra)\)\s*$/i;

const EFFORT_LABELS: Record<string, string> = {
  none: '无（none）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '超高（xhigh）',
  max: '最高（max）',
};

const memoryCache = new Map<string, StoredCatalogCache>();
const inflightRefresh = new Map<string, Promise<DiscoveredAntigravityCatalog>>();

/** Clear in-memory cache (for unit tests). */
export function resetAntigravityCatalogCache(): void {
  memoryCache.clear();
  inflightRefresh.clear();
}

function defaultCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.LARK_CHANNEL_HOME?.trim() || join(env.HOME || homedir(), '.lark-channel');
  return join(home, 'cache', 'antigravity-models.json');
}

function resolveCachePath(opts?: AntigravityDiscoveryOptions): string {
  return opts?.cachePath ?? defaultCachePath(opts?.env);
}

/**
 * Parse `agy models` stdout (`<id>\t<label>` lines), ignoring noise lines such
 * as `Fetching available models...`, and fold per-effort slugs into model
 * families matching ACP `configOptions`.
 */
export function parseAgyModelsOutput(stdout: string): AntigravityModelEntry[] {
  const bySlug = new Map<string, AntigravityModelEntry>();
  const order: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const [rawId, ...labelParts] = line.split('\t');
    const id = rawId?.trim();
    const rawLabel = labelParts.join('\t').trim();
    if (!id || !rawLabel || /\s/.test(id)) continue;

    const effortMatch = EFFORT_SUFFIX_RE.exec(id);
    const effort = effortMatch?.[1]?.toLowerCase();
    const baseSlug = effort ? id.slice(0, effortMatch!.index) : id;
    const baseLabel = effort ? rawLabel.replace(LABEL_SUFFIX_RE, '').trim() || rawLabel : rawLabel;

    let entry = bySlug.get(baseSlug);
    if (!entry) {
      entry = { slug: baseSlug, label: baseLabel, efforts: [] };
      bySlug.set(baseSlug, entry);
      order.push(baseSlug);
    }
    if (effort && !entry.efforts.includes(effort)) {
      entry.efforts.push(effort);
    }
  }

  return order.map((slug) => {
    const entry = bySlug.get(slug)!;
    entry.efforts.sort((a, b) => {
      const ai = EFFORT_ORDER.indexOf(a);
      const bi = EFFORT_ORDER.indexOf(b);
      return (ai < 0 ? EFFORT_ORDER.length : ai) - (bi < 0 ? EFFORT_ORDER.length : bi);
    });
    return entry;
  });
}

function readDiskCache(path: string): StoredCatalogCache | undefined {
  const mem = memoryCache.get(path);
  if (mem) return mem;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredCatalogCache>;
    if (parsed.version !== 1 || !Array.isArray(parsed.models) || typeof parsed.fetchedAt !== 'number') {
      return undefined;
    }
    const models = parsed.models.filter(
      (m): m is AntigravityModelEntry =>
        Boolean(m) &&
        typeof m.slug === 'string' &&
        typeof m.label === 'string' &&
        Array.isArray(m.efforts) &&
        m.efforts.every((e) => typeof e === 'string'),
    );
    if (models.length === 0) return undefined;
    const normalized: StoredCatalogCache = { version: 1, fetchedAt: parsed.fetchedAt, models };
    memoryCache.set(path, normalized);
    return normalized;
  } catch {
    return undefined;
  }
}

function writeDiskCache(path: string, models: AntigravityModelEntry[], fetchedAt: number): void {
  const payload: StoredCatalogCache = { version: 1, fetchedAt, models };
  memoryCache.set(path, payload);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Non-fatal: keep in-memory cache even if disk write fails.
  }
}

async function fetchAgyModels(
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<AntigravityModelEntry[]> {
  const binary = await resolveAntigravityBinary(binaryPath, env);
  return new Promise<AntigravityModelEntry[]>((resolve, reject) => {
    execFile(
      binary,
      ['models'],
      {
        env: { ...env, ...AGY_PROBE_ENV },
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const parsed = parseAgyModelsOutput(String(stdout ?? ''));
        if (parsed.length === 0) {
          reject(new Error('agy models returned no parseable entries'));
          return;
        }
        resolve(parsed);
      },
    );
  });
}

/**
 * Refresh the disk & memory catalog cache asynchronously (deduplicated per
 * cache path). Safe to call fire-and-forget for stale-while-revalidate.
 */
export async function warmAntigravityCatalog(
  opts?: AntigravityDiscoveryOptions,
): Promise<DiscoveredAntigravityCatalog> {
  const cachePath = resolveCachePath(opts);
  const existing = inflightRefresh.get(cachePath);
  if (existing) return existing;
  const env = opts?.env ?? process.env;
  const promise = (async (): Promise<DiscoveredAntigravityCatalog> => {
    try {
      const models = await fetchAgyModels(opts?.binaryPath, env);
      const fetchedAt = opts?.now ?? Date.now();
      writeDiskCache(cachePath, models, fetchedAt);
      return { models, fromCache: true, fetchedAt };
    } catch {
      const stale = readDiskCache(cachePath);
      if (stale) {
        return { models: stale.models, fromCache: true, fetchedAt: stale.fetchedAt };
      }
      return { models: [], fromCache: false };
    } finally {
      inflightRefresh.delete(cachePath);
    }
  })();
  inflightRefresh.set(cachePath, promise);
  return promise;
}

/**
 * Synchronous SWR catalog reader matching `discoverCodexCatalog`. Triggers a
 * non-blocking background refresh when the cache is missing or older than TTL.
 */
export function discoverAntigravityCatalog(
  opts?: AntigravityDiscoveryOptions,
): DiscoveredAntigravityCatalog {
  const cachePath = resolveCachePath(opts);
  const ttlMs = opts?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = opts?.now ?? Date.now();
  const cached = readDiskCache(cachePath);

  const isStale = !cached || now - cached.fetchedAt > ttlMs;
  if (isStale && !inflightRefresh.has(cachePath) && opts?.env === undefined) {
    void warmAntigravityCatalog(opts).catch(() => undefined);
  }

  if (cached && cached.models.length > 0) {
    return { models: cached.models, fromCache: true, fetchedAt: cached.fetchedAt };
  }
  return { models: [], fromCache: false };
}

/**
 * Picker options for Antigravity CLI, led by `DEFAULT_MODEL` ("follow default").
 * Retains `selected` when not currently listed so stored preferences are never
 * silently erased in the UI.
 */
export function resolveAntigravityModels(
  opts?: AntigravityDiscoveryOptions,
  selected?: string,
): ModelOption[] {
  const catalog = discoverAntigravityCatalog(opts);
  const options: ModelOption[] = [
    { value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' },
  ];
  const seen = new Set<string>([DEFAULT_MODEL]);
  const add = (value: string, label: string): void => {
    if (seen.has(value)) return;
    seen.add(value);
    options.push({ value, label });
  };
  if (catalog.fromCache) {
    for (const model of catalog.models) add(model.slug, model.label);
  } else {
    for (const model of supportedModels('antigravity')) {
      if (model.value === DEFAULT_MODEL) continue;
      add(model.value, model.label);
    }
  }
  if (selected && selected !== DEFAULT_MODEL) {
    add(selected, `当前选择 · ${selected}`);
  }
  return options;
}

/**
 * Picker options for `thought_level`, unioned across models that advertise
 * reasoning-effort levels. Models without efforts (e.g. Orchestrator) are
 * excluded from the denominator so labels accurately note partial support.
 */
export function resolveAntigravityReasoningLevels(
  opts?: AntigravityDiscoveryOptions,
  selected?: string,
): ModelOption[] {
  const catalog = discoverAntigravityCatalog(opts);
  if (!catalog.fromCache) return withSelectedEffort(REASONING_EFFORT_LEVELS, selected);
  const effortModels = catalog.models.filter((m) => m.efforts.length > 0);
  if (effortModels.length === 0) {
    return withSelectedEffort(
      [{ value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' }],
      selected,
    );
  }
  const union: string[] = [];
  for (const model of effortModels) {
    for (const effort of model.efforts) {
      if (!union.includes(effort)) union.push(effort);
    }
  }
  union.sort((a, b) => {
    const ai = EFFORT_ORDER.indexOf(a);
    const bi = EFFORT_ORDER.indexOf(b);
    return (ai < 0 ? EFFORT_ORDER.length : ai) - (bi < 0 ? EFFORT_ORDER.length : bi);
  });
  const options: ModelOption[] = [
    { value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' },
  ];
  for (const effort of union) {
    const supporting = effortModels.filter((m) => m.efforts.includes(effort));
    const base = EFFORT_LABELS[effort] ?? effort;
    const label =
      supporting.length === effortModels.length
        ? base
        : supporting.length === 1
          ? `${base} — 仅 ${supporting[0]!.label} 支持`
          : `${base} — 部分模型支持`;
    options.push({ value: effort, label });
  }
  return withSelectedEffort(options, selected);
}

function withSelectedEffort(
  options: readonly ModelOption[],
  selected: string | undefined,
): ModelOption[] {
  if (!selected || selected === DEFAULT_MODEL) return [...options];
  if (options.some((o) => o.value === selected)) return [...options];
  return [...options, { value: selected, label: `当前选择 · ${EFFORT_LABELS[selected] ?? selected}` }];
}

/**
 * Drop a `thought_level` override when the selected model does not support it
 * (e.g. Orchestrator models with `efforts: []`).
 */
export function resolveAntigravityEffortForModel(
  opts: AntigravityDiscoveryOptions | undefined,
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (!effort) return undefined;
  const catalog = discoverAntigravityCatalog(opts);
  if (!catalog.fromCache) return effort;
  if (!model) return effort;
  const target = catalog.models.find((entry) => entry.slug === model);
  if (!target) return effort;
  if (target.efforts.length === 0) return undefined;
  return target.efforts.includes(effort) ? effort : undefined;
}

/**
 * Resolve runtime `model` arg safely: when the account's live catalog is
 * known and does not include `model`, return `undefined` (follow default)
 * instead of forwarding an unsupported model ID.
 */
export function resolveAntigravityModelForRun(
  opts: AntigravityDiscoveryOptions | undefined,
  model: string | undefined,
): { model: string | undefined; dropped?: string } {
  if (!model) return { model: undefined };
  const catalog = discoverAntigravityCatalog(opts);
  if (!catalog.fromCache) return { model };
  if (catalog.models.some((entry) => entry.slug === model)) return { model };
  return { model: undefined, dropped: model };
}
