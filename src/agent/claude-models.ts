import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentKind, ProfileConfig } from '../config/profile-schema';
import { DEFAULT_MODEL, REASONING_EFFORT_LEVELS, supportedModels, type ModelOption } from './models';
import {
  resolveCodexEffortForModel,
  resolveCodexModels,
  resolveCodexReasoningLevels,
  type CodexDiscoveryOptions,
} from './codex-catalog';
import {
  resolveAntigravityEffortForModel,
  resolveAntigravityModels,
  resolveAntigravityReasoningLevels,
  type AntigravityDiscoveryOptions,
} from './antigravity-catalog';
import {
  discoverClaudeCatalog,
  formatClaudeDynamicModelLabel,
  readClaudeModelPicker,
  type ClaudeCatalogDiscoveryOptions,
} from './claude-catalog';

export interface ClaudeModelDiscoveryOptions {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Dynamic Claude catalog source (`claude -p initialize` + SWR cache). */
  claude?: ClaudeCatalogDiscoveryOptions;
  /** Codex catalog source; only consulted for codex profiles. */
  codex?: CodexDiscoveryOptions;
  /** Antigravity catalog source; only consulted for antigravity profiles. */
  antigravity?: AntigravityDiscoveryOptions;
  /** Currently stored model preference, retained if no longer listed. */
  selectedModel?: string;
  /** Currently stored reasoning effort, retained if the catalog drops it. */
  selectedEffort?: string;
}

/**
 * Build the model-catalog options for a profile: its codex home (explicit,
 * isolated profile home, `$CODEX_HOME`, or `~/.codex`), antigravity binary
 * and cache path, plus the stored model preference.
 */
export function modelCatalogOptions(
  profileConfig: Pick<ProfileConfig, 'agentKind' | 'codex' | 'antigravity' | 'preferences'>,
  profileDir?: string,
): ClaudeModelDiscoveryOptions {
  if (profileConfig.agentKind === 'antigravity') {
    return {
      antigravity: {
        ...(profileConfig.antigravity?.binaryPath
          ? { binaryPath: profileConfig.antigravity.binaryPath }
          : {}),
      },
      selectedModel: profileConfig.preferences.model,
      selectedEffort: profileConfig.preferences.reasoningEffort,
    };
  }
  if (profileConfig.agentKind !== 'codex') {
    return {
      claude: {},
      selectedModel: profileConfig.preferences.model,
      selectedEffort: profileConfig.preferences.reasoningEffort,
    };
  }
  const codex = profileConfig.codex;
  return {
    codex: {
      ...(codex?.codexHome ? { codexHome: codex.codexHome } : {}),
      inheritCodexHome: codex?.inheritCodexHome === true,
      ...(profileDir ? { profileStateDir: profileDir } : {}),
    },
    selectedModel: profileConfig.preferences.model,
    selectedEffort: profileConfig.preferences.reasoningEffort,
  };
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
 * Claude: `modelPicker` + dynamic `claude -p initialize` catalog (SWR cache,
 * invalidated on `settings.json` mtime changes for CC Switch), falling back to
 * static settings/env mapping and built-in options. Codex: local catalog.
 */
export function resolveAvailableModels(
  agentKind: AgentKind,
  opts?: ClaudeModelDiscoveryOptions,
): ModelOption[] {
  if (agentKind === 'codex') return resolveCodexModels(opts?.codex, opts?.selectedModel);
  if (agentKind === 'antigravity') {
    return resolveAntigravityModels(opts?.antigravity, opts?.selectedModel);
  }
  if (agentKind !== 'claude') return supportedModels(agentKind);

  const claudeOpts: ClaudeCatalogDiscoveryOptions | undefined =
    opts?.claude !== undefined
      ? {
          ...opts.claude,
          ...(opts.settingsPath && !opts.claude.settingsPath ? { settingsPath: opts.settingsPath } : {}),
          ...(opts.env && !opts.claude.env ? { env: opts.env } : {}),
        }
      : undefined;
  const pickerOpts: ClaudeCatalogDiscoveryOptions = claudeOpts ?? {
    ...(opts?.settingsPath ? { settingsPath: opts.settingsPath } : {}),
    ...(opts?.env ? { env: opts.env } : {}),
  };

  const picker = readClaudeModelPicker(pickerOpts);
  const dynamic = claudeOpts ? discoverClaudeCatalog(claudeOpts) : { models: [], fromCache: false };
  const builtIn = supportedModels('claude');
  const staticDiscovered = discoverClaudeMappedModels(opts);

  const defaultModel =
    dynamic.fromCache && dynamic.defaultModel ? dynamic.defaultModel : staticDiscovered.defaultModel;
  const defaultOption: ModelOption = {
    value: DEFAULT_MODEL,
    label: defaultModel ? truncateLabel(`跟随默认（${defaultModel}）`) : '跟随默认（不指定）',
  };

  const seen = new Set<string>([DEFAULT_MODEL]);
  const result: ModelOption[] = [defaultOption];
  const push = (value: string, label: string): void => {
    if (seen.has(value)) return;
    seen.add(value);
    result.push({ value, label: truncateLabel(label) });
  };

  for (const option of picker.options) {
    push(option.value, option.label);
  }

  const replaceAll = picker.replaceBuiltInOptions && picker.options.length > 0;
  if (!replaceAll) {
    if (dynamic.fromCache && dynamic.models.length > 0) {
      for (const entry of dynamic.models) {
        push(entry.value, formatClaudeDynamicModelLabel(entry));
      }
      // Keep any extra models from static settings/env not reported by initialize.
      for (const option of staticDiscovered.models) {
        push(option.value, option.label);
      }
    } else {
      for (const option of staticDiscovered.models) {
        push(option.value, option.label);
      }
      for (const option of builtIn) {
        push(option.value, option.label);
      }
    }
  }

  if (
    opts?.selectedModel &&
    opts.selectedModel !== DEFAULT_MODEL &&
    isSafeModelId(opts.selectedModel)
  ) {
    push(opts.selectedModel.trim(), opts.selectedModel.trim());
  }
  return result;
}

/**
 * Runtime reasoning-effort options for `/config`. Uses dynamically reported
 * effort levels for Codex, Antigravity, and Claude when available.
 */
export function resolveReasoningLevels(
  agentKind: AgentKind,
  opts?: ClaudeModelDiscoveryOptions,
): ModelOption[] {
  if (agentKind === 'codex') {
    return resolveCodexReasoningLevels(opts?.codex, opts?.selectedEffort);
  }
  if (agentKind === 'antigravity') {
    return resolveAntigravityReasoningLevels(opts?.antigravity, opts?.selectedEffort);
  }
  if (agentKind === 'claude' && opts?.claude !== undefined) {
    const claudeOpts: ClaudeCatalogDiscoveryOptions = {
      ...opts.claude,
      ...(opts.settingsPath && !opts.claude.settingsPath ? { settingsPath: opts.settingsPath } : {}),
      ...(opts.env && !opts.claude.env ? { env: opts.env } : {}),
    };
    const dynamic = discoverClaudeCatalog(claudeOpts);
    if (dynamic.fromCache && dynamic.models.length > 0) {
      const supported = new Set<string>();
      for (const entry of dynamic.models) {
        for (const lvl of entry.supportedEffortLevels ?? []) supported.add(lvl);
      }
      if (supported.size > 0) {
        const levels: ModelOption[] = [
          { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
          ...REASONING_EFFORT_LEVELS.filter((opt) => opt.value !== DEFAULT_MODEL && supported.has(opt.value)),
        ];
        if (
          opts.selectedEffort &&
          opts.selectedEffort !== DEFAULT_MODEL &&
          !levels.some((opt) => opt.value === opts.selectedEffort)
        ) {
          levels.push({ value: opts.selectedEffort, label: opts.selectedEffort });
        }
        return levels;
      }
    }
  }
  return REASONING_EFFORT_LEVELS;
}

/**
 * Drop an effort level the selected model does not support. Shared run/bot
 * code calls this facade so it never imports agent internals directly.
 */
export function resolveEffortForModel(
  agentKind: AgentKind,
  opts: ClaudeModelDiscoveryOptions | undefined,
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (agentKind === 'codex') {
    return resolveCodexEffortForModel(opts?.codex, model, effort);
  }
  if (agentKind === 'antigravity') {
    return resolveAntigravityEffortForModel(opts?.antigravity, model, effort);
  }
  if (agentKind === 'claude' && effort && model && opts?.claude !== undefined) {
    const claudeOpts: ClaudeCatalogDiscoveryOptions = {
      ...opts.claude,
      ...(opts.settingsPath && !opts.claude.settingsPath ? { settingsPath: opts.settingsPath } : {}),
      ...(opts.env && !opts.claude.env ? { env: opts.env } : {}),
    };
    const dynamic = discoverClaudeCatalog(claudeOpts);
    if (dynamic.fromCache && dynamic.models.length > 0) {
      const matched = dynamic.models.find((entry) => entry.value === model);
      if (
        matched?.supportedEffortLevels &&
        matched.supportedEffortLevels.length > 0 &&
        !matched.supportedEffortLevels.includes(effort)
      ) {
        return undefined;
      }
    }
  }
  return effort;
}
