import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection meaning "don't pass `--model`; let the agent CLI /
 * account decide". Kept as a real option value (rather than empty string)
 * because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag. `DEFAULT_MODEL` is special-cased to omit the flag entirely.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker. */
  label: string;
}

/**
 * Claude Code models. Pinned to concrete version ids (Claude Code's `--model`
 * accepts the full model-id string, not just the `opus`/`sonnet` aliases) so
 * the picker names an exact model. Add new ids here when a generation ships;
 * `opusplan` is kept as the one alias with no versioned equivalent (it runs
 * Opus for planning and Sonnet for execution).
 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8（最新）' },
  { value: 'claude-opus-4-7', label: 'Opus 4.7' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5（最新）' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-4-5', label: 'Haiku 4.5（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/** Codex CLI models. Forwarded to `codex exec --model`. */
const CODEX_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'gpt-6.1-sol', label: 'GPT-6.1-Sol（最新主力）' },
  { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { value: 'gpt-6-astra', label: 'GPT-6-Astra（最强前沿）' },
  { value: 'gpt-6-sol', label: 'GPT-6-Sol' },
  { value: 'gpt-6-luna', label: 'GPT-6-Luna（快速经济）' },
  { value: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
  { value: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' },
  { value: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
];

/** Fallback Antigravity CLI models when `agy models` cache is cold/offline. */
const ANTIGRAVITY_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（沿用本机 agy 配置）' },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { value: 'gemini-4-neon', label: 'Gemini Neon' },
  { value: 'gemini-4-carbon', label: 'Gemini Carbon' },
  { value: 'gemini-helium', label: 'Gemini Helium' },
  { value: 'gemini-4-hydrogen', label: 'Gemini Hydrogen' },
  { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
];

export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-pro-orchestrator-neon';

/** The model picker options for a profile's agent kind. */
export function supportedModels(agentKind: AgentKind): ModelOption[] {
  if (agentKind === 'codex') return CODEX_MODELS;
  if (agentKind === 'antigravity') return ANTIGRAVITY_MODELS;
  return CLAUDE_MODELS;
}

/** True when the selection means "use the agent default" (no `--model`). */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/**
 * Coerce a stored model preference into a value guaranteed to be one of the
 * current agent's picker options — Feishu's `select_static` requires
 * `initial_option` to match an option value exactly. Unknown / cross-agent
 * values (e.g. a Claude alias left over after switching a profile to Codex)
 * fall back to {@link DEFAULT_MODEL}.
 */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = supportedModels(agentKind),
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return catalog.some((m) => m.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string to hand the agent, or `undefined` to omit
 * the `--model` flag. Cross-agent / unknown values are treated as "default".
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = supportedModels(agentKind),
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value, catalog);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(
  agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = supportedModels(agentKind),
): string {
  const normalized = normalizeModelSelection(agentKind, value, catalog);
  return catalog.find((m) => m.value === normalized)?.label ?? normalized;
}

/**
 * Reasoning-effort levels for the `/config` picker, forwarded as:
 * - Claude Code: `--effort <level>`
 * - Codex: `-c model_reasoning_effort="<level>"`
 * `DEFAULT_MODEL` means "don't override" so the CLI / user config decides.
 */
export const REASONING_EFFORT_LEVELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'low', label: '低（low）' },
  { value: 'medium', label: '中（medium）' },
  { value: 'high', label: '高（high）' },
  { value: 'xhigh', label: '超高（xhigh）' },
  { value: 'max', label: '最高（max）' },
];

/** Backward-compatible alias for {@link REASONING_EFFORT_LEVELS}. */
export const CODEX_REASONING_LEVELS: ModelOption[] = REASONING_EFFORT_LEVELS;

/**
 * Coerce a stored reasoning effort into a value guaranteed to be one of the
 * picker options (same `select_static` exact-match constraint as models).
 * `catalog` defaults to the static levels; pass a runtime catalog (e.g. levels
 * discovered from the local Codex catalog) when the picker shows one.
 */
export function normalizeReasoningEffort(
  _agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = REASONING_EFFORT_LEVELS,
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return catalog.some((l) => l.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete effort level to hand the agent (`--effort` for Claude,
 * `-c model_reasoning_effort=...` for Codex), or `undefined` to omit it.
 */
export function resolveReasoningEffort(
  agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = REASONING_EFFORT_LEVELS,
): string | undefined {
  const normalized = normalizeReasoningEffort(agentKind, value, catalog);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored effort, for display in the saved-config card. */
export function reasoningLevelLabel(
  agentKind: AgentKind,
  value: string | undefined,
  catalog: readonly ModelOption[] = REASONING_EFFORT_LEVELS,
): string {
  const normalized = normalizeReasoningEffort(agentKind, value, catalog);
  return catalog.find((l) => l.value === normalized)?.label ?? normalized;
}
