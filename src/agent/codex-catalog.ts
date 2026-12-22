import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_MODEL,
  REASONING_EFFORT_LEVELS,
  supportedModels,
  type ModelOption,
} from './models';

/**
 * Where Codex keeps its state. Mirrors the resolution used when spawning codex
 * processes: explicit `codexHome` → isolated profile home → `$CODEX_HOME` →
 * `~/.codex`.
 */
export interface CodexDiscoveryOptions {
  codexHome?: string;
  inheritCodexHome?: boolean;
  profileStateDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CodexCatalogModel {
  slug: string;
  label: string;
  priority: number;
  defaultEffort?: string;
  efforts: string[];
}

export interface DiscoveredCodexCatalog {
  /** Models Codex lists in its TUI (`visibility: "list"`), priority-ordered. */
  models: CodexCatalogModel[];
  /** `model` from the codex `config.toml`, when readable. */
  defaultModel?: string;
  /** False means the local catalog was missing/unreadable; callers fall back to the static list. */
  fromCache: boolean;
}

const MAX_MODEL_ID_LENGTH = 160;

/** Canonical picker order; unknown efforts are appended in catalog order. */
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/** Base labels reuse the static picker; Codex-only levels extend it. */
const EFFORT_LABELS: Record<string, string> = {
  ...Object.fromEntries(
    REASONING_EFFORT_LEVELS
      .filter((level) => level.value !== DEFAULT_MODEL)
      .map((level) => [level.value, level.label]),
  ),
  ultra: '超强（ultra）',
  persistent: '持久（persistent）',
};

function isSafeModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_ID_LENGTH) return false;
  if (trimmed.startsWith('-')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

export function resolveCodexHome(opts?: CodexDiscoveryOptions): string {
  if (opts?.codexHome) return opts.codexHome;
  if (opts?.inheritCodexHome === false && opts.profileStateDir) {
    return join(opts.profileStateDir, 'codex-home');
  }
  const env = opts?.env ?? process.env;
  const fromEnv = env.CODEX_HOME?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.codex');
}

function readDefaultModel(home: string): string | undefined {
  try {
    const text = readFileSync(join(home, 'config.toml'), 'utf8');
    for (const line of text.split('\n')) {
      // Top-level keys only: stop at the first table header.
      if (/^\s*\[/.test(line)) break;
      const match = /^\s*model\s*=\s*"([^"]+)"/.exec(line);
      if (!match) continue;
      const value = match[1]?.trim();
      return value && isSafeModelId(value) ? value : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeModels(raw: unknown): CodexCatalogModel[] {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { models?: unknown }).models)
    ? ((raw as { models: unknown[] }).models)
    : [];
  const models: CodexCatalogModel[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (record.visibility !== 'list') continue;
    if (!isSafeModelId(record.slug)) continue;
    const slug = (record.slug as string).trim();
    const rawEfforts = Array.isArray(record.supported_reasoning_levels)
      ? record.supported_reasoning_levels
      : [];
    const efforts: string[] = [];
    for (const level of rawEfforts) {
      const effort = level && typeof level === 'object'
        ? (level as { effort?: unknown }).effort
        : undefined;
      if (typeof effort === 'string' && effort.trim() && !efforts.includes(effort.trim())) {
        efforts.push(effort.trim());
      }
    }
    const defaultEffort = typeof record.default_reasoning_level === 'string'
      ? record.default_reasoning_level.trim()
      : undefined;
    const label = typeof record.display_name === 'string' && record.display_name.trim()
      ? record.display_name.trim()
      : slug;
    const priority = typeof record.priority === 'number' && Number.isFinite(record.priority)
      ? record.priority
      : Number.MAX_SAFE_INTEGER;
    models.push({
      slug,
      label,
      priority,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  models.sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));
  return models;
}

/**
 * Read the Codex model catalog from `<codex-home>/models_cache.json` — the same
 * file the TUI reads, refreshed by Codex itself. Missing/unreadable cache
 * returns `fromCache: false` so callers can fall back to the static list.
 * No age gate: a stale cache still beats a hard-coded list.
 */
export function discoverCodexCatalog(opts?: CodexDiscoveryOptions): DiscoveredCodexCatalog {
  const home = resolveCodexHome(opts);
  const defaultModel = readDefaultModel(home);
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8'));
    const models = normalizeModels(parsed);
    if (models.length === 0) return { models, fromCache: false, ...(defaultModel ? { defaultModel } : {}) };
    return { models, fromCache: true, ...(defaultModel ? { defaultModel } : {}) };
  } catch {
    return { models: [], fromCache: false, ...(defaultModel ? { defaultModel } : {}) };
  }
}

function defaultSentinelLabel(defaultModel: string | undefined): string {
  return defaultModel ? `跟随默认（${defaultModel}）` : '跟随默认（不指定）';
}

/**
 * Picker options for Codex: the TUI's `visibility: "list"` catalog in priority
 * order, led by the "follow default" sentinel. `selected` is retained as an
 * extra option when it is no longer listed (e.g. a hidden legacy model), so an
 * existing preference is never silently reset.
 */
export function resolveCodexModels(
  opts?: CodexDiscoveryOptions,
  selected?: string,
): ModelOption[] {
  const catalog = discoverCodexCatalog(opts);
  const options: ModelOption[] = [
    { value: DEFAULT_MODEL, label: defaultSentinelLabel(catalog.defaultModel) },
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
    for (const model of supportedModels('codex')) {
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
 * Picker options for reasoning effort, unioned across the TUI-visible models.
 * Levels not supported by every model are annotated in the label; unsupported
 * combinations are dropped at run time (see {@link resolveCodexEffortForModel}).
 * `selected` is retained when no longer advertised (stale/missing cache), so a
 * stored preference is never silently normalized back to "follow default".
 */
export function resolveCodexReasoningLevels(
  opts?: CodexDiscoveryOptions,
  selected?: string,
): ModelOption[] {
  const catalog = discoverCodexCatalog(opts);
  if (!catalog.fromCache) return withSelectedEffort(REASONING_EFFORT_LEVELS, selected);
  const union: string[] = [];
  for (const model of catalog.models) {
    for (const effort of model.efforts) {
      if (!union.includes(effort)) union.push(effort);
    }
  }
  union.sort((a, b) => {
    const ai = EFFORT_ORDER.indexOf(a);
    const bi = EFFORT_ORDER.indexOf(b);
    return (ai < 0 ? EFFORT_ORDER.length : ai) - (bi < 0 ? EFFORT_ORDER.length : bi);
  });
  const options: ModelOption[] = [{ value: DEFAULT_MODEL, label: defaultSentinelLabel(undefined) }];
  for (const effort of union) {
    const supporting = catalog.models.filter((model) => model.efforts.includes(effort));
    const base = EFFORT_LABELS[effort] ?? effort;
    const label = supporting.length === catalog.models.length
      ? base
      : supporting.length === 1
        ? `${base} — 仅 ${supporting[0]!.label} 支持`
        : `${base} — 部分模型支持`;
    options.push({ value: effort, label });
  }
  return withSelectedEffort(options, selected);
}

/** Append a stored level that the current catalog no longer advertises. */
function withSelectedEffort(
  options: readonly ModelOption[],
  selected: string | undefined,
): ModelOption[] {
  if (!selected || selected === DEFAULT_MODEL) return [...options];
  if (options.some((option) => option.value === selected)) return [...options];
  const label = `当前选择 · ${EFFORT_LABELS[selected] ?? selected}`;
  return [...options, { value: selected, label }];
}

/**
 * Drop an effort the selected model does not support (Codex would reject it).
 * Unknown models / missing catalog leave the choice untouched.
 */
export function resolveCodexEffortForModel(
  opts: CodexDiscoveryOptions | undefined,
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (!effort) return undefined;
  const catalog = discoverCodexCatalog(opts);
  if (!catalog.fromCache) return effort;
  // With no explicit --model, Codex falls back to config.toml's model.
  const effectiveModel = model ?? catalog.defaultModel;
  const target = effectiveModel
    ? catalog.models.find((entry) => entry.slug === effectiveModel)
    : undefined;
  if (!target) return effort;
  return target.efforts.includes(effort) ? effort : undefined;
}
