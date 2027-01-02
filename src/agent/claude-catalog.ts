import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnProcess } from '../platform/spawn';

export const CLAUDE_CATALOG_TTL_MS = 30 * 60_000;
export const CLAUDE_CATALOG_FAILURE_BACKOFF_MS = 5 * 60_000;
export const CLAUDE_CATALOG_PROBE_TIMEOUT_MS = 8_000;

const MAX_MODEL_ID_LENGTH = 160;
const MAX_LABEL_LENGTH = 96;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const ALIAS_PATTERN = /^[a-z][a-z0-9]{1,15}$/;

export const CLAUDE_PROBE_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  apiKeyHelper: '',
  awsAuthRefresh: '',
  awsCredentialExport: '',
  gcpAuthRefresh: '',
  otelHeadersHelper: '',
});

export interface ClaudeDynamicModelEntry {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  disabled?: boolean;
  supportedEffortLevels?: string[];
}

export interface ClaudeModelPickerOption {
  value: string;
  label: string;
  description?: string;
}

export interface ClaudeModelPickerConfig {
  options: ClaudeModelPickerOption[];
  replaceBuiltInOptions: boolean;
}

export interface ClaudeDynamicCommandEntry {
  name: string;
  description?: string;
  argumentHint?: string;
}

export interface ClaudeCatalogDiscoveryOptions {
  binaryPath?: string;
  cwd?: string;
  settingsPath?: string;
  managedSettingsPath?: string;
  cachePath?: string;
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  failureBackoffMs?: number;
  timeoutMs?: number;
  now?: number;
}

export interface DiscoveredClaudeCatalog {
  defaultModel?: string;
  models: ClaudeDynamicModelEntry[];
  fromCache: boolean;
  fetchedAt?: number;
}

interface StoredClaudeCatalogCache {
  version: 1;
  fetchedAt: number;
  settingsFingerprint: string;
  defaultModel?: string;
  models: ClaudeDynamicModelEntry[];
  failedAt?: number;
}

interface RawClaudeSettingsWithPicker {
  modelPicker?: {
    options?: unknown;
    replaceBuiltInOptions?: unknown;
  };
}

const memoryCache = new Map<string, StoredClaudeCatalogCache>();
const inflightRefresh = new Map<string, Promise<DiscoveredClaudeCatalog>>();

/** Clear in-memory cache and inflight refresh state (for unit tests). */
export function resetClaudeCatalogCache(): void {
  memoryCache.clear();
  inflightRefresh.clear();
}

function isSafeModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_ID_LENGTH) return false;
  if (trimmed.startsWith('-')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

function truncateLabel(label: string): string {
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label;
}

function resolveClaudeConfigDir(env: NodeJS.ProcessEnv): string {
  const override = typeof env.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  return override || join(env.HOME || homedir(), '.claude');
}

function resolveSettingsPath(opts?: ClaudeCatalogDiscoveryOptions): string {
  if (opts?.settingsPath) return opts.settingsPath;
  const env = opts?.env ?? process.env;
  return join(resolveClaudeConfigDir(env), 'settings.json');
}

function defaultManagedSettingsPath(): string {
  if (process.platform === 'darwin') {
    return '/Library/Application Support/ClaudeCode/managed-settings.json';
  }
  if (process.platform === 'win32') {
    return join(process.env.ProgramData || 'C:\\ProgramData', 'ClaudeCode', 'managed-settings.json');
  }
  return '/etc/claude-code/managed-settings.json';
}

function defaultCachePath(opts?: ClaudeCatalogDiscoveryOptions): string {
  const env = opts?.env ?? process.env;
  const larkHome = env.LARK_CHANNEL_HOME?.trim() || join(env.HOME || homedir(), '.lark-channel');
  const configDir = resolveClaudeConfigDir(env);
  const hash = createHash('sha256').update(configDir).digest('hex').slice(0, 12);
  return join(larkHome, 'cache', `claude-models-${hash}.json`);
}

function resolveCachePath(opts?: ClaudeCatalogDiscoveryOptions): string {
  return opts?.cachePath ?? defaultCachePath(opts);
}

/**
 * Compute a lightweight fingerprint for `settings.json` so CC Switch provider
 * switches immediately invalidate stale dynamic catalogs.
 */
export function computeSettingsFingerprint(settingsPath: string): string {
  try {
    const st = statSync(settingsPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function extractClaudeInitializePayload(rawStdout: string): Record<string, unknown> | undefined {
  let fallback: Record<string, unknown> | undefined;

  for (const rawLine of rawStdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== 'control_response') continue;
    const response =
      parsed.response && typeof parsed.response === 'object'
        ? (parsed.response as Record<string, unknown>)
        : undefined;
    const inner =
      response?.response && typeof response.response === 'object'
        ? (response.response as Record<string, unknown>)
        : response;
    if (!inner || (!Array.isArray(inner.models) && !Array.isArray(inner.commands))) continue;
    const reqId = response?.request_id ?? parsed.request_id;
    if (reqId === 'bridge-models') return inner;
    fallback ??= inner;
  }

  return fallback;
}

/**
 * Parse `claude -p --input-format stream-json --output-format stream-json`
 * stdout and extract the `control_response` command list (skills + CLI built-ins).
 */
export function parseClaudeInitializeCommands(
  rawStdout: string,
): ClaudeDynamicCommandEntry[] | undefined {
  const inner = extractClaudeInitializePayload(rawStdout);
  if (!inner || !Array.isArray(inner.commands)) return undefined;

  const seen = new Set<string>();
  const commands: ClaudeDynamicCommandEntry[] = [];
  for (const item of inner.commands) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawName = typeof rec.name === 'string' ? rec.name.trim().replace(/^\//, '') : '';
    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const argumentHint =
      typeof rec.argumentHint === 'string' && rec.argumentHint.trim()
        ? rec.argumentHint.trim()
        : undefined;
    commands.push({
      name: rawName,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
    });
  }
  return commands;
}

/**
 * Parse `claude -p --input-format stream-json --output-format stream-json`
 * stdout and extract the `control_response` model list.
 * Deduplicates strictly by `value` (never `displayName`).
 */
export function parseClaudeInitializeResponse(
  rawStdout: string,
): { defaultModel?: string; models: ClaudeDynamicModelEntry[] } | undefined {
  const inner = extractClaudeInitializePayload(rawStdout);
  const rawModels = inner && Array.isArray(inner.models) ? inner.models : undefined;
  if (!rawModels) return undefined;

  let defaultModel: string | undefined;
  const seen = new Set<string>();
  const models: ClaudeDynamicModelEntry[] = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.disabled === true) continue;
    const value = isSafeModelId(rec.value) ? rec.value.trim() : undefined;
    if (!value) continue;
    const resolvedModel = isSafeModelId(rec.resolvedModel) ? rec.resolvedModel.trim() : undefined;

    if (value === 'default') {
      if (resolvedModel) defaultModel = resolvedModel;
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);

    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : undefined;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const supportedEffortLevels = normalizeEffortList(rec.supportedEffortLevels);

    models.push({
      value,
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(supportedEffortLevels ? { supportedEffortLevels } : {}),
    });
  }

  return { ...(defaultModel ? { defaultModel } : {}), models };
}

function normalizeEffortList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const present = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const level = item.trim().toLowerCase();
    if (level && (EFFORT_ORDER as readonly string[]).includes(level)) {
      present.add(level);
    }
  }
  const ordered = EFFORT_ORDER.filter((level) => present.has(level));
  return ordered.length > 0 ? [...ordered] : undefined;
}

/**
 * Format a human-friendly picker label for a dynamically probed Claude model.
 * Official versioned displayNames (e.g. `Sonnet 5.6`) are kept verbatim;
 * third-party alias mappings (e.g. `sonnet` -> `group/smart-split`) include
 * the alias prefix so users can distinguish rows sharing one displayName.
 */
export function formatClaudeDynamicModelLabel(entry: ClaudeDynamicModelEntry): string {
  const isAlias = ALIAS_PATTERN.test(entry.value);
  if (isAlias) {
    const aliasLabel = entry.value.charAt(0).toUpperCase() + entry.value.slice(1);
    if (entry.displayName && entry.displayName.toLowerCase().includes(entry.value.toLowerCase())) {
      return truncateLabel(entry.displayName);
    }
    const target = entry.displayName || entry.resolvedModel;
    return truncateLabel(target ? `${aliasLabel} · ${target}` : aliasLabel);
  }
  return truncateLabel(entry.displayName || entry.value);
}

/**
 * Read Claude Code 2.1.242+ `modelPicker` configuration from the highest
 * active settings tier (managed overrides user; project settings are ignored).
 */
export function readClaudeModelPicker(opts?: ClaudeCatalogDiscoveryOptions): ClaudeModelPickerConfig {
  const paths: string[] = [];
  if (opts?.managedSettingsPath) {
    paths.push(opts.managedSettingsPath);
  } else if (!opts?.settingsPath) {
    paths.push(defaultManagedSettingsPath());
  }
  paths.push(resolveSettingsPath(opts));

  for (const path of paths) {
    const parsed = readJsonFile(path) as RawClaudeSettingsWithPicker | undefined;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (!parsed.modelPicker || typeof parsed.modelPicker !== 'object' || Array.isArray(parsed.modelPicker)) {
      continue;
    }
    const rawOptions = Array.isArray(parsed.modelPicker.options) ? parsed.modelPicker.options : [];
    const seen = new Set<string>();
    const options: ClaudeModelPickerOption[] = [];
    for (const item of rawOptions) {
      let value: string | undefined;
      let label: string | undefined;
      let description: string | undefined;
      if (typeof item === 'string') {
        value = isSafeModelId(item) ? item.trim() : undefined;
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const rawVal = rec.value ?? rec.model ?? rec.id;
        value = isSafeModelId(rawVal) ? rawVal.trim() : undefined;
        if (typeof rec.label === 'string' && rec.label.trim()) {
          label = rec.label.trim();
        }
        if (typeof rec.description === 'string' && rec.description.trim()) {
          description = rec.description.trim();
        }
      }
      if (!value || value === 'default' || seen.has(value)) continue;
      seen.add(value);
      options.push({
        value,
        label: truncateLabel(label || value),
        ...(description ? { description } : {}),
      });
    }
    return {
      options,
      replaceBuiltInOptions: parsed.modelPicker.replaceBuiltInOptions === true,
    };
  }

  return { options: [], replaceBuiltInOptions: false };
}

/**
 * Probe `claude -p` via the `initialize` control handshake without sending a
 * prompt, persisting a session, loading MCP servers, or triggering hooks /
 * auth helper popups.
 */
function probeClaudeInitialize<T>(
  opts: ClaudeCatalogDiscoveryOptions | undefined,
  parse: (rawStdout: string) => T | undefined,
): Promise<T> {
  const binary = opts?.binaryPath ?? 'claude';
  const env: NodeJS.ProcessEnv = {
    ...(opts?.env ?? process.env),
    DISABLE_AUTOUPDATER: '1',
  };
  const timeoutMs = opts?.timeoutMs ?? CLAUDE_CATALOG_PROBE_TIMEOUT_MS;
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--settings',
    CLAUDE_PROBE_SETTINGS,
  ];

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawnProcess(binary, args, {
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const stopChild = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        return;
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }
      }, 500);
      killTimer.unref?.();
    };

    const finishOk = (result: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      stopChild();
      resolve(result);
    };

    const finishErr = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      stopChild();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timeoutTimer = setTimeout(() => {
      finishErr(new Error(`claude initialize probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (!settled && stdout.includes('"control_response"')) {
        const parsed = parse(stdout);
        if (parsed !== undefined) finishOk(parsed);
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 2048) stderr += String(chunk);
    });
    child.once('error', (err) => finishErr(err));
    child.once('close', (code) => {
      if (settled) return;
      const parsed = parse(stdout);
      if (parsed !== undefined) {
        finishOk(parsed);
        return;
      }
      finishErr(
        new Error(
          `claude initialize probe exited with code ${code ?? 'unknown'}${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`,
        ),
      );
    });

    try {
      const req = `${JSON.stringify({
        type: 'control_request',
        request_id: 'bridge-models',
        request: { subtype: 'initialize' },
      })}\n`;
      child.stdin?.end(req);
    } catch (err) {
      finishErr(err);
    }
  });
}

export function probeClaudeInitializeModels(
  opts?: ClaudeCatalogDiscoveryOptions,
): Promise<{ defaultModel?: string; models: ClaudeDynamicModelEntry[] }> {
  return probeClaudeInitialize(opts, parseClaudeInitializeResponse);
}

/** Probe Claude Code's available commands/skills (including `disable-model-invocation: true`). */
export function probeClaudeInitializeCommands(
  opts?: ClaudeCatalogDiscoveryOptions,
): Promise<ClaudeDynamicCommandEntry[]> {
  return probeClaudeInitialize(opts, parseClaudeInitializeCommands);
}

function readDiskCache(path: string): StoredClaudeCatalogCache | undefined {
  const mem = memoryCache.get(path);
  if (mem) return mem;
  const parsed = readJsonFile(path) as Partial<StoredClaudeCatalogCache> | undefined;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.models)) {
    return undefined;
  }
  if (typeof parsed.fetchedAt !== 'number' || typeof parsed.settingsFingerprint !== 'string') {
    return undefined;
  }
  const models = parsed.models.filter(
    (m): m is ClaudeDynamicModelEntry => Boolean(m) && isSafeModelId(m.value),
  );
  const normalized: StoredClaudeCatalogCache = {
    version: 1,
    fetchedAt: parsed.fetchedAt,
    settingsFingerprint: parsed.settingsFingerprint,
    ...(typeof parsed.defaultModel === 'string' && isSafeModelId(parsed.defaultModel)
      ? { defaultModel: parsed.defaultModel }
      : {}),
    models,
    ...(typeof parsed.failedAt === 'number' ? { failedAt: parsed.failedAt } : {}),
  };
  memoryCache.set(path, normalized);
  return normalized;
}

function writeDiskCache(path: string, payload: StoredClaudeCatalogCache): void {
  memoryCache.set(path, payload);
  const dir = dirname(path);
  const tmp = join(dir, `.${process.pid}-${Date.now()}-claude-models.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function inFailureBackoff(
  cached: StoredClaudeCatalogCache | undefined,
  fingerprint: string,
  now: number,
  backoffMs: number,
): boolean {
  return Boolean(
    cached?.failedAt !== undefined &&
      cached.settingsFingerprint === fingerprint &&
      now - cached.failedAt < backoffMs,
  );
}

/**
 * Refresh the dynamic Claude catalog cache asynchronously (deduplicated per
 * cache path, honoring failure backoff and settings fingerprint).
 */
export async function warmClaudeCatalog(
  opts?: ClaudeCatalogDiscoveryOptions,
): Promise<DiscoveredClaudeCatalog> {
  const cachePath = resolveCachePath(opts);
  const existing = inflightRefresh.get(cachePath);
  if (existing) return existing;

  const settingsPath = resolveSettingsPath(opts);
  const fingerprint = computeSettingsFingerprint(settingsPath);
  const now = opts?.now ?? Date.now();
  const backoffMs = opts?.failureBackoffMs ?? CLAUDE_CATALOG_FAILURE_BACKOFF_MS;
  const cached = readDiskCache(cachePath);

  if (inFailureBackoff(cached, fingerprint, now, backoffMs)) {
    if (cached && cached.models.length > 0 && cached.settingsFingerprint === fingerprint) {
      return {
        ...(cached.defaultModel ? { defaultModel: cached.defaultModel } : {}),
        models: cached.models,
        fromCache: true,
        fetchedAt: cached.fetchedAt,
      };
    }
    return { models: [], fromCache: false };
  }

  const promise = (async (): Promise<DiscoveredClaudeCatalog> => {
    try {
      const probed = await probeClaudeInitializeModels(opts);
      const fetchedAt = opts?.now ?? Date.now();
      writeDiskCache(cachePath, {
        version: 1,
        fetchedAt,
        settingsFingerprint: fingerprint,
        ...(probed.defaultModel ? { defaultModel: probed.defaultModel } : {}),
        models: probed.models,
      });
      return {
        ...(probed.defaultModel ? { defaultModel: probed.defaultModel } : {}),
        models: probed.models,
        fromCache: true,
        fetchedAt,
      };
    } catch {
      const failedAt = opts?.now ?? Date.now();
      const sameFingerprint = cached && cached.settingsFingerprint === fingerprint;
      writeDiskCache(cachePath, {
        version: 1,
        fetchedAt: sameFingerprint ? cached.fetchedAt : 0,
        settingsFingerprint: fingerprint,
        ...(sameFingerprint && cached.defaultModel ? { defaultModel: cached.defaultModel } : {}),
        models: sameFingerprint ? cached.models : [],
        failedAt,
      });
      if (sameFingerprint && cached.models.length > 0) {
        return {
          ...(cached.defaultModel ? { defaultModel: cached.defaultModel } : {}),
          models: cached.models,
          fromCache: true,
          fetchedAt: cached.fetchedAt,
        };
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
 * Synchronous stale-while-revalidate reader for the dynamic Claude catalog.
 * Returns empty immediately when `settings.json` changed (e.g. CC Switch) so
 * callers fall back to fresh static settings while a background probe runs.
 */
export function discoverClaudeCatalog(
  opts?: ClaudeCatalogDiscoveryOptions,
): DiscoveredClaudeCatalog {
  // Test isolation guard: legacy static callers passing env/settingsPath
  // without an explicit cachePath (or ambient Vitest runs) must not read host
  // cache or spawn the real claude binary.
  if (
    opts?.cachePath === undefined &&
    (opts?.env !== undefined ||
      opts?.settingsPath !== undefined ||
      (process.env.VITEST === 'true' && !opts?.binaryPath))
  ) {
    return { models: [], fromCache: false };
  }

  const cachePath = resolveCachePath(opts);
  const settingsPath = resolveSettingsPath(opts);
  const fingerprint = computeSettingsFingerprint(settingsPath);
  const ttlMs = opts?.ttlMs ?? CLAUDE_CATALOG_TTL_MS;
  const backoffMs = opts?.failureBackoffMs ?? CLAUDE_CATALOG_FAILURE_BACKOFF_MS;
  const now = opts?.now ?? Date.now();
  const cached = readDiskCache(cachePath);

  const fingerprintMatches = cached !== undefined && cached.settingsFingerprint === fingerprint;
  const hasModels = fingerprintMatches && cached.models.length > 0;
  const isFresh = hasModels && now - cached.fetchedAt <= ttlMs;

  if (
    !isFresh &&
    !inflightRefresh.has(cachePath) &&
    !inFailureBackoff(cached, fingerprint, now, backoffMs)
  ) {
    void warmClaudeCatalog(opts).catch(() => undefined);
  }

  if (hasModels) {
    return {
      ...(cached.defaultModel ? { defaultModel: cached.defaultModel } : {}),
      models: cached.models,
      fromCache: true,
      fetchedAt: cached.fetchedAt,
    };
  }
  return { models: [], fromCache: false };
}
