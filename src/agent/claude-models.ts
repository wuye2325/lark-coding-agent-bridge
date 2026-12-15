import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind } from '../config/profile-schema';
import { DEFAULT_MODEL, supportedModels, type ModelOption } from './models';

export interface ClaudeModelDiscoveryOptions {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DiscoveredClaudeModels {
  defaultModel?: string;
  models: ModelOption[];
}

interface RawClaudeSettings {
  model?: unknown;
  availableModels?: unknown;
  env?: Record<string, unknown>;
}

const MAX_MODEL_ID_LENGTH = 160;
const MAX_LABEL_LENGTH = 96;

function isSafeModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_ID_LENGTH) return false;
  if (trimmed.startsWith('-')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

function nonEmptyModel(value: unknown): string | undefined {
  if (!isSafeModelId(value)) return undefined;
  return value.trim();
}

function truncateLabel(label: string): string {
  return label.length > MAX_LABEL_LENGTH ? `${label.slice(0, MAX_LABEL_LENGTH - 1)}…` : label;
}

function resolveSettingsPath(opts?: ClaudeModelDiscoveryOptions): string {
  if (opts?.settingsPath) return opts.settingsPath;
  const env = opts?.env ?? process.env;
  const configDir = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : join(homedir(), '.claude');
  return join(configDir, 'settings.json');
}

function readClaudeSettings(path: string): RawClaudeSettings {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as RawClaudeSettings;
  } catch {
    return {};
  }
}

/**
 * Discover Claude Code's active mapped models from `~/.claude/settings.json`
 * and non-secret environment variables (e.g. written by CC Switch / Magpie).
 * Never reads or logs API keys, tokens, or secrets.
 */
export function discoverClaudeMappedModels(
  opts?: ClaudeModelDiscoveryOptions,
): DiscoveredClaudeModels {
  const env = opts?.env ?? process.env;
  const settings = readClaudeSettings(resolveSettingsPath(opts));
  const settingsEnv =
    settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
      ? settings.env
      : {};

  const pickEnv = (key: string): string | undefined =>
    nonEmptyModel(env[key]) ?? nonEmptyModel(settingsEnv[key]);

  const defaultModel = pickEnv('ANTHROPIC_MODEL') ?? nonEmptyModel(settings.model);

  const tierEntries: Array<{ tier: string; model: string | undefined }> = [
    { tier: 'Opus', model: pickEnv('ANTHROPIC_DEFAULT_OPUS_MODEL') },
    { tier: 'Sonnet', model: pickEnv('ANTHROPIC_DEFAULT_SONNET_MODEL') },
    { tier: 'Haiku', model: pickEnv('ANTHROPIC_DEFAULT_HAIKU_MODEL') },
    { tier: 'Fast', model: pickEnv('ANTHROPIC_SMALL_FAST_MODEL') },
  ];

  // Merge tier tags when multiple tiers map to the exact same target model.
  const tiersByModel = new Map<string, string[]>();
  for (const { tier, model } of tierEntries) {
    if (!model) continue;
    const list = tiersByModel.get(model);
    if (list) list.push(tier);
    else tiersByModel.set(model, [tier]);
  }

  const seen = new Set<string>([DEFAULT_MODEL]);
  const models: ModelOption[] = [];
  const addModel = (value: string, label: string): void => {
    if (seen.has(value)) return;
    seen.add(value);
    models.push({ value, label: truncateLabel(label) });
  };

  for (const [model, tiers] of tiersByModel.entries()) {
    addModel(model, `${tiers.join('/')} 映射 · ${model}`);
  }

  if (defaultModel) {
    addModel(defaultModel, `当前默认 · ${defaultModel}`);
  }

  const rawCaps =
    (typeof env.CLAUDE_CODE_MODEL_CAPABILITIES === 'string' && env.CLAUDE_CODE_MODEL_CAPABILITIES) ||
    (typeof settingsEnv.CLAUDE_CODE_MODEL_CAPABILITIES === 'string' && settingsEnv.CLAUDE_CODE_MODEL_CAPABILITIES) ||
    '';
  if (rawCaps) {
    for (const segment of rawCaps.split(';')) {
      const eq = segment.indexOf('=');
      const candidate = (eq >= 0 ? segment.slice(0, eq) : segment).trim();
      if (isSafeModelId(candidate)) {
        addModel(candidate, candidate);
      }
    }
  }

  if (Array.isArray(settings.availableModels)) {
    for (const item of settings.availableModels) {
      if (isSafeModelId(item)) {
        const id = item.trim();
        addModel(id, id);
      }
    }
  }

  return { defaultModel, models };
}

/**
 * Runtime model catalog for `/config`, Web UI, and run execution.
 * For Claude profiles, dynamically places mapped models from `~/.claude/settings.json`
 * / env at the top, followed by built-in options (deduplicated).
 */
export function resolveAvailableModels(
  agentKind: AgentKind,
  opts?: ClaudeModelDiscoveryOptions,
): ModelOption[] {
  if (agentKind !== 'claude') return supportedModels(agentKind);

  const builtIn = supportedModels('claude');
  const { defaultModel, models: discovered } = discoverClaudeMappedModels(opts);
  const defaultOption: ModelOption = {
    value: DEFAULT_MODEL,
    label: defaultModel ? truncateLabel(`跟随默认（${defaultModel}）`) : '跟随默认（不指定）',
  };

  const seen = new Set<string>([DEFAULT_MODEL]);
  const result: ModelOption[] = [defaultOption];
  for (const option of discovered) {
    if (seen.has(option.value)) continue;
    seen.add(option.value);
    result.push(option);
  }
  for (const option of builtIn) {
    if (seen.has(option.value)) continue;
    seen.add(option.value);
    result.push(option);
  }
  return result;
}
