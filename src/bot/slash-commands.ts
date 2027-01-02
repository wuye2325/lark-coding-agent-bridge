import type { LarkChannel } from '@larksuite/channel';
import {
  defaultCommandCatalog,
  type CommandCatalogEntry,
  type CommandCatalogProvider,
  type CommandCatalogSource,
} from '../agent/command-catalog';
import type { SlashCommandSyncSummary } from '../card/config-card';
import type {
  AgentKind,
  ProfileConfig,
  SlashCommandsConfig,
  SlashCommandsSyncMode,
} from '../config/profile-schema';
import { log } from '../core/logger';
import { hasSlashCommandScopes, SLASH_COMMAND_TENANT_SCOPES } from './app-scope';
import {
  emptySlashLedgerAppEntry,
  SlashPanelLedgerStore,
  type SlashLedgerAppEntry,
} from './slash-panel-ledger';
import { checkBlockedCliCommand } from './slash-routing';

export { SLASH_COMMAND_TENANT_SCOPES };

export const DEFAULT_SLASH_COMMAND_ICON = 'ai-agent_outlined';
export const SKILL_SLASH_COMMAND_ICON = 'skill_outlined';
export const DEFAULT_SLASH_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_SLASH_COMMAND_ORDER_DELAY_MS = 1_100;

/**
 * Verified live against Feishu OpenAPI `POST /open-apis/application/v7/app_slash_commands`
 * on 2027-01-02:
 * - `command`: must match `^[a-z][a-z0-9_-]{0,31}$` (code 40000000 on violation; `-` and `_`
 *   allowed, `:`, uppercase, `.` and length >= 33 rejected).
 * - `description.default_value`: length must be <= 100 (code 40000000 at 128).
 * - Quota: 100 slash commands per app.
 */
export const FEISHU_SLASH_COMMAND_MAX_COUNT = 100;
export const FEISHU_SLASH_COMMAND_MAX_LEN = 32;
export const FEISHU_SLASH_DESCRIPTION_MAX_LEN = 100;
export const FEISHU_SLASH_DESCRIPTION_DISPLAY_MAX_LEN = Math.min(60, FEISHU_SLASH_DESCRIPTION_MAX_LEN);
export const FEISHU_SLASH_COMMAND_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Retired pre-#37 built-in slash commands and their exact legacy copy for safe one-time migration. */
export const LEGACY_RETIRED_BUILTIN_COMMANDS: Readonly<Record<string, { zhCn: string; enUs: string }>> =
  Object.freeze({
    config: { zhCn: '调整模型、回复方式与访问控制', enUs: 'Configure model, reply mode, and access' },
    cd: { zhCn: '切换当前工作目录', enUs: 'Switch working directory' },
    ws: { zhCn: '查看与管理命名工作目录', enUs: 'View and manage named workspaces' },
    meeting: { zhCn: '控制智能体入会与会议问答', enUs: 'Manage in-meeting agent' },
    timeout: { zhCn: '设置当前会话探活超时（分钟）', enUs: 'Set session idle timeout (minutes)' },
    doctor: { zhCn: '自助诊断近期日志与运行故障', enUs: 'Diagnose recent logs and runtime issues' },
    reconnect: { zhCn: '强制重连飞书长连接', enUs: 'Force reconnect Feishu WebSocket' },
    ps: { zhCn: '列出本机运行中的所有 bot', enUs: 'List all running bots on this host' },
    exit: { zhCn: '关闭指定运行中的 bot', enUs: 'Stop a running bot instance' },
    account: { zhCn: '查看或更换飞书应用凭据', enUs: 'Inspect or switch Feishu app credentials' },
    invite: { zhCn: '把用户、管理员或群加入白名单', enUs: 'Add users, admins, or chats to allowlist' },
    remove: { zhCn: '从白名单移除用户、管理员或群', enUs: 'Remove users, admins, or chats from allowlist' },
  });

function normalizeSlashName(name: string): string {
  return name.trim().replace(/^\/+/, '');
}

/** Return true when `name` satisfies Feishu's live slash command name contract. */
export function validateFeishuSlashCommandName(name: string): boolean {
  const clean = normalizeSlashName(name);
  if (!clean || clean.length > FEISHU_SLASH_COMMAND_MAX_LEN) return false;
  return FEISHU_SLASH_COMMAND_NAME_RE.test(clean);
}

/**
 * 0-Token single-sentence description formatter for synced skills. Splits at
 * newline first, then sentence boundaries without breaking version strings like
 * `v1.2` or `SKILL.md`, and trims by Unicode code points.
 */
export function formatSkillSlashDescription(
  name: string,
  rawDescription?: string,
  maxChars = FEISHU_SLASH_DESCRIPTION_DISPLAY_MAX_LEN,
): string {
  const cleanName = normalizeSlashName(name);
  const limit = Math.max(2, Math.min(FEISHU_SLASH_DESCRIPTION_MAX_LEN, Math.floor(maxChars)));
  const firstLine = (rawDescription ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!firstLine) return `运行 /${cleanName} 技能`;

  const sentenceMatch = /[。；;]|\.(?:\s|$)/.exec(firstLine);
  const firstSentence = (sentenceMatch ? firstLine.slice(0, sentenceMatch.index) : firstLine)
    .replace(/[。；;，,：:\s]+$/g, '')
    .trim();
  const base = firstSentence || firstLine;
  const codePoints = Array.from(base);
  if (codePoints.length <= limit) return base;
  return `${codePoints.slice(0, limit - 1).join('')}…`;
}

/** Format up to `limit` skipped entries as compact `name:reason` strings for logs. */
export function formatSkippedDetails(skipped: readonly SlashSkippedEntry[], limit = 10): string[] {
  return skipped.slice(0, limit).map((s) => `${s.command}:${s.reason}`);
}

/**
 * Fail-closed check for retired legacy Bridge built-ins: only matches when
 * both name and stored default/i18n copy match the historical Bridge text.
 */
export function isLegacyBridgeBuiltin(item: SlashCommandItem): boolean {
  const name = typeof item.command === 'string' ? item.command.trim().replace(/^\//, '') : '';
  const expected = LEGACY_RETIRED_BUILTIN_COMMANDS[name];
  if (!expected || !item.description) return false;
  if (item.description.default_value !== expected.zhCn) return false;
  const zh = item.description.i18n?.zh_cn;
  if (zh !== undefined && zh !== expected.zhCn) return false;
  const en = item.description.i18n?.en_us;
  if (en !== undefined && en !== expected.enUs) return false;
  return true;
}

const SLASH_ENDPOINT = '/open-apis/application/v7/app_slash_commands';
const MISSING_PERMISSION_CODES = new Set(['99991640', '99991672']);
const MISSING_PERMISSION_RE = /(?:lacks permission|access denied|no permission)/i;
const ALREADY_EXISTS_RE = /already exists/i;
const NOT_FOUND_RE = /(?:not found|not exist|does not exist)/i;

/**
 * Structural slice of node-sdk `Client` used for the untyped slash command
 * OpenAPI endpoints (matches the pattern in `src/meeting/api.ts`).
 */
export interface SlashCommandRequestClient {
  request<T = unknown>(payload: {
    method: string;
    url: string;
    data?: unknown;
    signal?: AbortSignal;
  }): Promise<T>;
}

export interface SlashCommandSpec {
  readonly command: string;
  readonly icon: string;
  readonly zhCn: string;
  readonly enUs: string;
}

export interface SlashCommandItem {
  command?: string;
  command_id?: string;
  create_time?: string | number;
  update_time?: string | number;
  description?: {
    default_value?: string;
    i18n?: {
      zh_cn?: string;
      en_us?: string;
      [lang: string]: string | undefined;
    };
  };
  icon?: {
    icon_key?: string;
  };
  [key: string]: unknown;
}

export type SlashDeleteReason = 'removed-skill' | 'retired-builtin';

export interface SlashDeleteTarget {
  readonly command: string;
  readonly commandId: string;
  readonly reason: SlashDeleteReason;
}

export type SlashSkipReason =
  | 'excluded'
  | 'disabled'
  | 'blocked-cli'
  | 'invalid-name'
  | 'external-conflict'
  | 'quota-exceeded'
  | 'not-found-include';

export interface SlashSkippedEntry {
  readonly command: string;
  readonly reason: SlashSkipReason;
}

export interface SlashPanelSyncPlan {
  readonly manifest: readonly SlashCommandSpec[];
  readonly deleteTargets: readonly SlashDeleteTarget[];
  readonly skipped: readonly SlashSkippedEntry[];
  readonly builtinCount: number;
  readonly skillCount: number;
  readonly externalCount: number;
  readonly managedTargetNames: readonly string[];
}

export interface SlashCommandSyncResult {
  readonly created: Array<{ command: string; commandId: string | null }>;
  readonly updated: Array<{ command: string; commandId: string | null }>;
  readonly deleted: Array<{ command: string; commandId: string; reason: SlashDeleteReason }>;
  readonly existing: string[];
  readonly failed: Array<{ command: string; error: string; code?: string }>;
  readonly commandIds: Record<string, string>;
  readonly missingPermission: boolean;
  readonly aborted: boolean;
}

export interface ProfileSlashSyncResult extends SlashCommandSyncResult {
  readonly mode: SlashCommandsSyncMode;
  readonly builtinCount: number;
  readonly skillCount: number;
  readonly externalCount: number;
  readonly skipped: readonly SlashSkippedEntry[];
  readonly catalogUnavailable: boolean;
}

interface LarkEnvelope<T> {
  code?: number;
  msg?: string;
  data?: T;
}

class SlashApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly rawMsg?: string,
  ) {
    super(message);
    this.name = 'SlashApiError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCode(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return undefined;
}

function buildRequestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { requestSignal?: AbortSignal; timedOut: () => boolean } {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { requestSignal: signal, timedOut: () => false };
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return {
    requestSignal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    timedOut: () => timeoutSignal.aborted,
  };
}

/** Extract the generic OpenAPI request client from a channel when supported. */
export function asSlashCommandClient(channel: LarkChannel): SlashCommandRequestClient | null {
  const raw = (channel as { rawClient?: { request?: unknown } }).rawClient;
  return typeof raw?.request === 'function' ? (raw as SlashCommandRequestClient) : null;
}

function extractApiError(err: unknown): {
  message: string;
  code?: string;
  msg?: string;
  status?: number;
} {
  if (err instanceof SlashApiError) {
    return { message: err.message, code: err.code, msg: err.rawMsg };
  }
  const response = isRecord(err) ? err.response : undefined;
  const status =
    isRecord(response) && typeof response.status === 'number' ? response.status : undefined;
  const data = isRecord(response) ? response.data : undefined;
  if (isRecord(data) && 'code' in data) {
    const code = normalizeCode(data.code);
    const msg = typeof data.msg === 'string' && data.msg ? data.msg : undefined;
    const detail = msg ?? (code ? `code ${code}` : 'unknown error');
    return {
      message: `Slash command API failed: ${detail}`,
      code,
      msg,
      ...(status !== undefined ? { status } : {}),
    };
  }
  return {
    message: err instanceof Error ? err.message : String(err),
    ...(status !== undefined ? { status } : {}),
  };
}

function isMissingPermissionError(info: { code?: string; msg?: string }): boolean {
  if (info.code && MISSING_PERMISSION_CODES.has(info.code)) return true;
  if (info.msg && MISSING_PERMISSION_RE.test(info.msg)) return true;
  return false;
}

function isNotFoundError(info: { status?: number; msg?: string }): boolean {
  if (info.status === 404) return true;
  if (info.msg && NOT_FOUND_RE.test(info.msg)) return true;
  return false;
}

function parseUnixSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function buildSlashCommandDescription(entry: SlashCommandSpec): {
  default_value: string;
  i18n: { zh_cn: string; en_us: string };
} {
  return {
    default_value: entry.zhCn,
    i18n: { zh_cn: entry.zhCn, en_us: entry.enUs },
  };
}

function buildSlashCommandIcon(entry: SlashCommandSpec): { icon_key: string } {
  return { icon_key: entry.icon || DEFAULT_SLASH_COMMAND_ICON };
}

function metadataMatches(item: SlashCommandItem, spec: SlashCommandSpec): boolean {
  if (item.icon === undefined && item.description === undefined) return true;
  const expectedIcon = spec.icon || DEFAULT_SLASH_COMMAND_ICON;
  if (item.icon !== undefined && item.icon?.icon_key !== expectedIcon) return false;
  if (
    item.description !== undefined &&
    (item.description.default_value !== spec.zhCn ||
      item.description.i18n?.zh_cn !== spec.zhCn ||
      item.description.i18n?.en_us !== spec.enUs)
  ) {
    return false;
  }
  return true;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve(!signal?.aborted);
  }
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(!signal?.aborted);
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function unwrapEnvelope<T>(body: unknown, operation: string): T {
  if (!isRecord(body)) {
    throw new SlashApiError(`${operation} returned a non-JSON response`);
  }
  const envelope = body as LarkEnvelope<T>;
  if (envelope.code !== undefined && envelope.code !== 0) {
    const code = normalizeCode(envelope.code);
    const msg = typeof envelope.msg === 'string' && envelope.msg ? envelope.msg : undefined;
    throw new SlashApiError(`${operation} failed: ${msg ?? `code ${code ?? '?'}`}`, code, msg);
  }
  return (envelope.data ?? {}) as T;
}

/**
 * Build the streamlined built-in slash panel manifest (5-6 high-frequency
 * entries) in top-to-bottom display order. Lower-frequency built-ins stay
 * callable by typing them directly while freeing panel quota for skills.
 */
export function buildSlashCommandManifest(opts?: {
  agentKind?: AgentKind;
  meetingEnabled?: boolean;
}): readonly SlashCommandSpec[] {
  const entries: SlashCommandSpec[] = [
    {
      command: 'new',
      icon: 'ai-deepthink_outlined',
      zhCn: '开启全新会话（支持 /new chat 新建群）',
      enUs: 'Start a fresh session',
    },
    {
      command: 'stop',
      icon: 'clear_outlined',
      zhCn: '停止当前正在运行的任务',
      enUs: 'Stop the current running task',
    },
    {
      command: 'resume',
      icon: 'chat-ai_outlined',
      zhCn: '列出并恢复历史会话',
      enUs: 'List and resume recent sessions',
    },
    {
      command: 'status',
      icon: 'ai-functions_outlined',
      zhCn: '查看当前会话与运行状态',
      enUs: 'Show current session and runtime status',
    },
    ...(opts?.agentKind === 'antigravity'
      ? [
          {
            command: 'usage',
            icon: 'ai-agent_outlined',
            zhCn: '查看账号配额剩余与重置时间',
            enUs: 'Show account quota and reset time',
          },
        ]
      : []),
    {
      command: 'help',
      icon: 'promptword_outlined',
      zhCn: '查看使用帮助与命令清单',
      enUs: 'Show help and command list',
    },
  ];
  return Object.freeze(entries);
}

/** List every slash command currently registered for the app. */
export async function listSlashCommands(
  client: SlashCommandRequestClient,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_SLASH_COMMAND_TIMEOUT_MS,
): Promise<SlashCommandItem[]> {
  const { requestSignal } = buildRequestSignal(signal, timeoutMs);
  const body = await client.request<unknown>({
    method: 'GET',
    url: SLASH_ENDPOINT,
    ...(requestSignal ? { signal: requestSignal } : {}),
  });
  const data = unwrapEnvelope<{ items?: unknown }>(body, 'Feishu slash command list');
  return Array.isArray(data.items) ? (data.items as SlashCommandItem[]) : [];
}

const SKILL_SOURCE_ORDER: Readonly<Record<CommandCatalogSource, number>> = {
  repo: 0,
  user: 1,
  plugin: 2,
  system: 3,
  'cli-builtin': 4,
};

const SKIP_REASON_LABELS: Readonly<Record<SlashSkipReason, string>> = {
  excluded: '黑名单',
  disabled: '已禁用',
  'blocked-cli': 'CLI 冲突/保留指令',
  'invalid-name': '命名不符合飞书限制',
  'external-conflict': '与外部手工指令重名',
  'quota-exceeded': '超出 100 条配额',
  'not-found-include': '白名单未在目录中找到',
};

/**
 * Compute the desired slash panel manifest, safe deletion list, external
 * command quota deduction, and skipped diagnostics without performing I/O.
 */
export function planSlashPanelSync(input: {
  builtins: readonly SlashCommandSpec[];
  catalogEntries: readonly CommandCatalogEntry[];
  catalogAvailable: boolean;
  config: SlashCommandsConfig;
  remoteItems: readonly SlashCommandItem[];
  ledger?: SlashLedgerAppEntry;
}): SlashPanelSyncPlan {
  const { builtins, catalogEntries, catalogAvailable, config, remoteItems, ledger } = input;
  const builtinNames = new Set(builtins.map((b) => b.command.trim().replace(/^\//, '')));

  const remoteByName = new Map<string, SlashCommandItem>();
  for (const item of remoteItems) {
    if (typeof item?.command === 'string' && item.command) {
      const name = item.command.trim().replace(/^\//, '');
      if (name && !remoteByName.has(name)) {
        remoteByName.set(name, item);
      }
    }
  }

  const deleteTargets: SlashDeleteTarget[] = [];
  const retiredNames = new Set<string>();
  if (!ledger?.legacyBuiltinsMigrated) {
    for (const [name, item] of remoteByName) {
      if (builtinNames.has(name)) continue;
      if (!isLegacyBridgeBuiltin(item)) continue;
      const commandId = typeof item.command_id === 'string' && item.command_id ? item.command_id : '';
      if (!commandId) continue;
      deleteTargets.push({ command: name, commandId, reason: 'retired-builtin' });
      retiredNames.add(name);
    }
  }

  // Treat current streamlined built-ins as Bridge-owned so pre-ledger upgrades
  // can update/reorder them instead of stalling on false external conflicts.
  const previouslyManaged = new Set<string>([
    ...(ledger?.managedCommands ?? []).map(normalizeSlashName).filter(Boolean),
    ...builtinNames,
  ]);
  const externalSet = new Set<string>();
  for (const name of remoteByName.keys()) {
    if (!previouslyManaged.has(name) && !retiredNames.has(name)) {
      externalSet.add(name);
    }
  }

  const externalCount = externalSet.size;
  const availableBudget = Math.max(0, FEISHU_SLASH_COMMAND_MAX_COUNT - externalCount);
  const skipped: SlashSkippedEntry[] = [];
  const manifest: SlashCommandSpec[] = [];
  const chosenNames = new Set<string>();

  for (const builtin of builtins) {
    const command = builtin.command.trim().replace(/^\//, '');
    if (!command || chosenNames.has(command)) continue;
    if (manifest.length >= availableBudget) {
      skipped.push({ command, reason: 'quota-exceeded' });
      continue;
    }
    manifest.push({ ...builtin, command });
    chosenNames.add(command);
  }
  const builtinCount = manifest.length;
  let skillCount = 0;

  if (config.mode !== 'off' && catalogAvailable) {
    const excludeLowerSet = new Set(
      (config.exclude ?? []).map((n) => normalizeSlashName(n).toLowerCase()).filter(Boolean),
    );
    // Prioritize repo > user > plugin > system before building lookup maps so
    // `include` resolves duplicate names to the highest-priority enabled source.
    const sortedCatalog = [...catalogEntries].sort((a, b) => {
      const diff = SKILL_SOURCE_ORDER[a.source] - SKILL_SOURCE_ORDER[b.source];
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, 'en');
    });
    const entryByName = new Map<string, CommandCatalogEntry>();
    const entryByLower = new Map<string, CommandCatalogEntry>();
    for (const entry of sortedCatalog) {
      const name = normalizeSlashName(entry.name);
      if (!name) continue;
      if (!entryByName.has(name)) entryByName.set(name, { ...entry, name });
      const lower = name.toLowerCase();
      if (!entryByLower.has(lower)) entryByLower.set(lower, { ...entry, name });
    }

    const tryAddSkill = (entry: CommandCatalogEntry): void => {
      const name = normalizeSlashName(entry.name);
      if (!name || chosenNames.has(name) || builtinNames.has(name)) return;
      if (excludeLowerSet.has(name.toLowerCase())) {
        skipped.push({ command: name, reason: 'excluded' });
        return;
      }
      if (!entry.enabled) {
        skipped.push({ command: name, reason: 'disabled' });
        return;
      }
      if (checkBlockedCliCommand(name)) {
        skipped.push({ command: name, reason: 'blocked-cli' });
        return;
      }
      if (!validateFeishuSlashCommandName(name)) {
        skipped.push({ command: name, reason: 'invalid-name' });
        return;
      }
      if (externalSet.has(name)) {
        skipped.push({ command: name, reason: 'external-conflict' });
        return;
      }
      if (manifest.length >= availableBudget) {
        skipped.push({ command: name, reason: 'quota-exceeded' });
        return;
      }
      const desc = formatSkillSlashDescription(name, entry.description);
      manifest.push({
        command: name,
        icon: SKILL_SLASH_COMMAND_ICON,
        zhCn: desc,
        enUs: desc,
      });
      chosenNames.add(name);
      skillCount += 1;
    };

    const handledInInclude = new Set<string>();
    for (const rawName of config.include ?? []) {
      const clean = normalizeSlashName(rawName);
      if (!clean || builtinNames.has(clean)) continue;
      const entry = entryByName.get(clean) ?? entryByLower.get(clean.toLowerCase());
      if (!entry) {
        if (excludeLowerSet.has(clean.toLowerCase())) {
          skipped.push({ command: clean, reason: 'excluded' });
        } else {
          skipped.push({ command: clean, reason: 'not-found-include' });
        }
        continue;
      }
      handledInInclude.add(entry.name);
      tryAddSkill(entry);
    }

    const autoCandidates = sortedCatalog.filter((entry) => {
      if (entry.source === 'cli-builtin') return false;
      if (config.mode === 'repo') return entry.source === 'repo';
      return true;
    });

    for (const entry of autoCandidates) {
      const name = normalizeSlashName(entry.name);
      if (!name || handledInInclude.has(name)) continue;
      tryAddSkill({ ...entry, name });
    }
  }

  // Only prune previously managed skills when we have authoritative knowledge of
  // the desired set; during a catalog outage keep existing skills intact.
  const canPruneOldSkills = config.mode === 'off' || catalogAvailable;
  if (canPruneOldSkills) {
    for (const rawManaged of ledger?.managedCommands ?? []) {
      const name = rawManaged.trim().replace(/^\//, '');
      if (!name || chosenNames.has(name) || retiredNames.has(name)) continue;
      const remote = remoteByName.get(name);
      const commandId = typeof remote?.command_id === 'string' && remote.command_id ? remote.command_id : '';
      if (!commandId) continue;
      deleteTargets.push({ command: name, commandId, reason: 'removed-skill' });
    }
  }

  return {
    manifest: Object.freeze(manifest),
    deleteTargets,
    skipped,
    builtinCount,
    skillCount,
    externalCount,
    managedTargetNames: [...chosenNames],
  };
}

/**
 * Idempotently sync managed slash commands to match `manifest` top-to-bottom order
 * and metadata. Runs explicit `deleteTargets` first to free quota slots, then
 * patches aligned suffix drift and rewrites only the unaligned prefix in reverse
 * with spacing > 1s. External commands not in `manifest` or `deleteTargets` are
 * never modified or deleted.
 */
export async function syncSlashCommands(opts: {
  client: SlashCommandRequestClient;
  manifest: readonly SlashCommandSpec[];
  deleteTargets?: readonly SlashDeleteTarget[];
  prefetchedItems?: readonly SlashCommandItem[];
  signal?: AbortSignal;
  timeoutMs?: number;
  orderDelayMs?: number;
}): Promise<SlashCommandSyncResult> {
  const {
    client,
    manifest,
    deleteTargets = [],
    prefetchedItems,
    signal,
    timeoutMs = DEFAULT_SLASH_COMMAND_TIMEOUT_MS,
    orderDelayMs = process.env.VITEST === 'true' ? 0 : DEFAULT_SLASH_COMMAND_ORDER_DELAY_MS,
  } = opts;
  const created: Array<{ command: string; commandId: string | null }> = [];
  const updated: Array<{ command: string; commandId: string | null }> = [];
  const deleted: Array<{ command: string; commandId: string; reason: SlashDeleteReason }> = [];
  const existingSet = new Set<string>();
  const remoteByName = new Map<string, SlashCommandItem>();
  const failed: Array<{ command: string; error: string; code?: string }> = [];

  const collectCommandIds = (): Record<string, string> => {
    const ids: Record<string, string> = {};
    for (const [name, item] of remoteByName) {
      if (typeof item.command_id === 'string' && item.command_id) {
        ids[name] = item.command_id;
      }
    }
    return ids;
  };
  let missingPermission = false;
  const makeResult = (aborted: boolean): SlashCommandSyncResult => ({
    created,
    updated,
    deleted,
    existing: [...existingSet],
    failed,
    commandIds: collectCommandIds(),
    missingPermission,
    aborted,
  });

  if (signal?.aborted) {
    return makeResult(true);
  }

  const normalizedManifest: SlashCommandSpec[] = [];
  const manifestNames = new Set<string>();
  for (const entry of manifest) {
    const command = entry.command.trim().replace(/^\//, '');
    if (!command || manifestNames.has(command)) continue;
    manifestNames.add(command);
    normalizedManifest.push({ ...entry, command });
  }

  const currentManaged: Array<{ name: string; item: SlashCommandItem }> = [];
  const listReq = buildRequestSignal(signal, timeoutMs);
  try {
    const items = prefetchedItems ?? (await listSlashCommands(client, listReq.requestSignal, 0));
    for (const item of items) {
      if (typeof item?.command === 'string' && item.command) {
        const name = item.command.replace(/^\//, '');
        existingSet.add(name);
        if (!remoteByName.has(name)) {
          remoteByName.set(name, item);
          if (manifestNames.has(name)) {
            currentManaged.push({ name, item });
          }
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) return makeResult(true);
    if (listReq.timedOut()) {
      failed.push({
        command: '*',
        error: `Feishu slash command request timed out (${timeoutMs}ms)`,
      });
      return makeResult(false);
    }
    const info = extractApiError(err);
    missingPermission = isMissingPermissionError(info);
    failed.push({
      command: '*',
      error: info.message,
      ...(info.code ? { code: info.code } : {}),
    });
    return makeResult(false);
  }

  // Step 1: Delete retired built-ins and removed managed skills before any POSTs
  // so quota slots are freed immediately.
  for (const target of deleteTargets) {
    if (signal?.aborted) return makeResult(true);
    const deleteReq = buildRequestSignal(signal, timeoutMs);
    try {
      const body = await client.request<unknown>({
        method: 'DELETE',
        url: `${SLASH_ENDPOINT}/${encodeURIComponent(target.commandId)}`,
        ...(deleteReq.requestSignal ? { signal: deleteReq.requestSignal } : {}),
      });
      unwrapEnvelope<unknown>(body, `Feishu slash command delete (/${target.command})`);
      deleted.push({ command: target.command, commandId: target.commandId, reason: target.reason });
      remoteByName.delete(target.command);
      existingSet.delete(target.command);
      const managedIdx = currentManaged.findIndex((c) => c.name === target.command);
      if (managedIdx >= 0) currentManaged.splice(managedIdx, 1);
    } catch (err) {
      if (signal?.aborted) return makeResult(true);
      if (deleteReq.timedOut()) {
        failed.push({
          command: target.command,
          error: `Feishu slash command request timed out (${timeoutMs}ms)`,
        });
        return makeResult(false);
      }
      const info = extractApiError(err);
      if (isNotFoundError(info)) {
        deleted.push({ command: target.command, commandId: target.commandId, reason: target.reason });
        remoteByName.delete(target.command);
        existingSet.delete(target.command);
        const managedIdx = currentManaged.findIndex((c) => c.name === target.command);
        if (managedIdx >= 0) currentManaged.splice(managedIdx, 1);
        continue;
      }
      failed.push({
        command: target.command,
        error: info.message,
        ...(info.code ? { code: info.code } : {}),
      });
      if (isMissingPermissionError(info)) {
        missingPermission = true;
        return makeResult(false);
      }
    }
  }

  // Find the longest bottom suffix already aligned with manifest order and strictly
  // descending `create_time` (avoiding same-second collisions).
  let matchedSuffix = 0;
  let mi = normalizedManifest.length - 1;
  let ci = currentManaged.length - 1;
  while (mi >= 0 && ci >= 0) {
    const spec = normalizedManifest[mi]!;
    const current = currentManaged[ci]!;
    if (current.name !== spec.command) break;
    if (ci < currentManaged.length - 1) {
      const currTs = parseUnixSeconds(current.item.create_time);
      const belowTs = parseUnixSeconds(currentManaged[ci + 1]!.item.create_time);
      if (currTs !== null && belowTs !== null && currTs <= belowTs) break;
    }
    matchedSuffix += 1;
    mi -= 1;
    ci -= 1;
  }

  // Patch metadata drift on already-aligned suffix entries without disturbing create_time order.
  for (let k = 0; k < matchedSuffix; k++) {
    if (signal?.aborted) return makeResult(true);
    const spec = normalizedManifest[normalizedManifest.length - matchedSuffix + k]!;
    const remote = currentManaged[currentManaged.length - matchedSuffix + k]!.item;
    if (metadataMatches(remote, spec)) continue;
    const commandId = typeof remote.command_id === 'string' && remote.command_id ? remote.command_id : null;
    if (!commandId) {
      failed.push({ command: spec.command, error: 'Missing command_id for existing slash command' });
      continue;
    }
    const patchReq = buildRequestSignal(signal, timeoutMs);
    try {
      const body = await client.request<unknown>({
        method: 'PATCH',
        url: `${SLASH_ENDPOINT}/${encodeURIComponent(commandId)}`,
        data: {
          description: buildSlashCommandDescription(spec),
          icon: buildSlashCommandIcon(spec),
        },
        ...(patchReq.requestSignal ? { signal: patchReq.requestSignal } : {}),
      });
      unwrapEnvelope<unknown>(body, `Feishu slash command update (/${spec.command})`);
      updated.push({ command: spec.command, commandId });
    } catch (err) {
      if (signal?.aborted) return makeResult(true);
      if (patchReq.timedOut()) {
        failed.push({
          command: spec.command,
          error: `Feishu slash command request timed out (${timeoutMs}ms)`,
        });
        return makeResult(false);
      }
      const info = extractApiError(err);
      failed.push({
        command: spec.command,
        error: info.message,
        ...(info.code ? { code: info.code } : {}),
      });
      if (isMissingPermissionError(info)) {
        missingPermission = true;
        return makeResult(false);
      }
    }
  }

  const prefix = normalizedManifest.slice(0, normalizedManifest.length - matchedSuffix);
  if (prefix.length > 0) {
    if (matchedSuffix > 0) {
      const suffixTopTs = parseUnixSeconds(
        currentManaged[currentManaged.length - matchedSuffix]!.item.create_time,
      );
      if (suffixTopTs !== null && suffixTopTs >= Math.floor(Date.now() / 1000)) {
        if (!(await sleepWithSignal(orderDelayMs, signal))) return makeResult(true);
      }
    }

    let didWriteOrderItem = false;
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (signal?.aborted) return makeResult(true);
      if (didWriteOrderItem) {
        if (!(await sleepWithSignal(orderDelayMs, signal))) return makeResult(true);
      }

      const entry = prefix[i]!;
      const command = entry.command;
      const existingItem = remoteByName.get(command);
      const isRecreate = existingItem !== undefined;

      if (isRecreate) {
        const commandId =
          typeof existingItem.command_id === 'string' && existingItem.command_id
            ? existingItem.command_id
            : null;
        if (!commandId) {
          failed.push({ command, error: 'Missing command_id for existing slash command' });
          continue;
        }
        const deleteReq = buildRequestSignal(signal, timeoutMs);
        try {
          const body = await client.request<unknown>({
            method: 'DELETE',
            url: `${SLASH_ENDPOINT}/${encodeURIComponent(commandId)}`,
            ...(deleteReq.requestSignal ? { signal: deleteReq.requestSignal } : {}),
          });
          unwrapEnvelope<unknown>(body, `Feishu slash command delete (/${command})`);
          remoteByName.delete(command);
        } catch (err) {
          if (signal?.aborted) return makeResult(true);
          if (deleteReq.timedOut()) {
            failed.push({
              command,
              error: `Feishu slash command request timed out (${timeoutMs}ms)`,
            });
            break;
          }
          const info = extractApiError(err);
          if (isNotFoundError(info)) {
            remoteByName.delete(command);
          } else {
            failed.push({
              command,
              error: info.message,
              ...(info.code ? { code: info.code } : {}),
            });
            if (isMissingPermissionError(info)) {
              missingPermission = true;
              break;
            }
            continue;
          }
        }
      }

      if (signal?.aborted) return makeResult(true);
      const postReq = buildRequestSignal(signal, timeoutMs);
      try {
        const body = await client.request<unknown>({
          method: 'POST',
          url: SLASH_ENDPOINT,
          data: {
            command,
            description: buildSlashCommandDescription(entry),
            icon: buildSlashCommandIcon(entry),
          },
          ...(postReq.requestSignal ? { signal: postReq.requestSignal } : {}),
        });
        const data = unwrapEnvelope<{ command_id?: string }>(
          body,
          `Feishu slash command create (/${command})`,
        );
        const commandId = typeof data.command_id === 'string' ? data.command_id : null;
        if (isRecreate) {
          updated.push({ command, commandId });
        } else {
          created.push({ command, commandId });
        }
        remoteByName.set(command, {
          command,
          ...(commandId ? { command_id: commandId } : {}),
          description: buildSlashCommandDescription(entry),
          icon: buildSlashCommandIcon(entry),
        });
        didWriteOrderItem = true;
      } catch (err) {
        if (signal?.aborted) return makeResult(true);
        if (postReq.timedOut()) {
          failed.push({
            command,
            error: `Feishu slash command request timed out (${timeoutMs}ms)`,
          });
          break;
        }
        const info = extractApiError(err);
        if (info.code === '40000000' && info.msg && ALREADY_EXISTS_RE.test(info.msg)) {
          existingSet.add(command);
          continue;
        }
        if (isRecreate) {
          log.warn('slash-commands', 'recreate-post-failed', {
            command,
            ...(info.code ? { code: info.code } : {}),
            err: info.message,
          });
        }
        failed.push({
          command,
          error: info.message,
          ...(info.code ? { code: info.code } : {}),
        });
        if (isMissingPermissionError(info)) {
          missingPermission = true;
          break;
        }
      }
    }
  }

  return makeResult(false);
}

const inflightProfileSyncs = new Map<string, { controller: AbortController; promise: Promise<unknown> }>();

function combineSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
  return b ? AbortSignal.any([a, b]) : a;
}

/**
 * Format a compact single-paragraph summary of a profile slash sync result for
 * Feishu replies and Web console toasts.
 */
export function formatSlashSyncSummaryText(result: ProfileSlashSyncResult): string {
  const details: string[] = [];
  if (result.created.length > 0) details.push(`新增 ${result.created.length} 条`);
  if (result.updated.length > 0) details.push(`重排/更新 ${result.updated.length} 条`);
  if (result.deleted.length > 0) details.push(`清理 ${result.deleted.length} 条`);
  if (result.skipped.length > 0) details.push(`跳过 ${result.skipped.length} 条`);
  if (details.length === 0) details.push('无变更');

  const prefix = result.failed.length > 0 ? '⚠️' : '✅';
  const lines = [
    `${prefix} 飞书 \`/\` 指令面板已同步（内建 ${result.builtinCount} 条 + 技能 ${result.skillCount} 条；${details.join('，')}）。`,
  ];
  if (result.catalogUnavailable) {
    lines.push('指令目录探测失败，本轮保留已有托管技能未清理。');
  }
  if (result.skipped.length > 0) {
    const samples = result.skipped
      .slice(0, 3)
      .map((s) => `/${s.command}（${SKIP_REASON_LABELS[s.reason]}）`)
      .join('、');
    lines.push(`跳过示例：${samples}${result.skipped.length > 3 ? ` 等 ${result.skipped.length} 项` : ''}`);
  }
  if (result.failed.length > 0) {
    lines.push(`失败 ${result.failed.length} 条：${result.failed[0]?.error ?? '未知错误'}`);
  }
  lines.push('飞书客户端缓存刷新后，在输入框打 `/` 即可看到指令面板。');
  return lines.join('\n');
}

export function toSlashCommandSyncSummary(result: ProfileSlashSyncResult): SlashCommandSyncSummary {
  return {
    mode: result.mode,
    builtins: result.builtinCount,
    skills: result.skillCount,
    created: result.created.length,
    updated: result.updated.length,
    deleted: result.deleted.length,
    skipped: result.skipped.length,
    ...(result.skipped.length > 0
      ? {
          skippedSamples: result.skipped
            .slice(0, 3)
            .map((s) => `/${s.command}（${SKIP_REASON_LABELS[s.reason]}）`),
        }
      : {}),
    ...(result.catalogUnavailable ? { catalogUnavailable: true } : {}),
    existing: result.existing.length,
    failed: result.failed.length,
    ...(result.failed[0]?.error ? { error: result.failed[0].error } : {}),
  };
}

/**
 * Shared profile-level orchestrator reused by startup sync, `/config slash`,
 * `/config` card saves, scope-grant completion, and the Web console. Cancels
 * any in-flight sync for the same `appId` before running.
 */
export async function syncProfileSlashCommands(opts: {
  channel: LarkChannel;
  appId: string;
  profileConfig: ProfileConfig;
  profileDir: string;
  stateFile: string;
  commandCatalog?: CommandCatalogProvider;
  forceReload?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  orderDelayMs?: number;
}): Promise<ProfileSlashSyncResult> {
  const {
    channel,
    appId,
    profileConfig,
    profileDir,
    stateFile,
    commandCatalog = defaultCommandCatalog,
    forceReload = false,
    signal,
    timeoutMs,
    orderDelayMs,
  } = opts;
  const mode = profileConfig.slashCommands.mode;
  const emptyResult = (
    overrides: Partial<ProfileSlashSyncResult> = {},
  ): ProfileSlashSyncResult => ({
    mode,
    builtinCount: 0,
    skillCount: 0,
    externalCount: 0,
    skipped: [],
    catalogUnavailable: false,
    created: [],
    updated: [],
    deleted: [],
    existing: [],
    failed: [],
    commandIds: {},
    missingPermission: false,
    aborted: false,
    ...overrides,
  });

  if (signal?.aborted) return emptyResult({ aborted: true });

  const client = asSlashCommandClient(channel);
  if (!client) {
    return emptyResult({
      failed: [{ command: '*', error: '当前通道不支持直接调用斜杠指令接口' }],
    });
  }

  // Cancel any prior sync for the same appId and wait for it to settle so two
  // syncs never interleave DELETE/POST calls or ledger writes.
  const previous = inflightProfileSyncs.get(appId);
  const controller = new AbortController();
  const runSignal = combineSignals(controller.signal, signal);

  const runPromise = (async (): Promise<ProfileSlashSyncResult> => {
    if (previous) {
      previous.controller.abort();
      await previous.promise.catch(() => undefined);
    }
    if (runSignal.aborted) return emptyResult({ aborted: true });

    const ledgerStore = new SlashPanelLedgerStore(stateFile);
    const ledger = ledgerStore.read(appId);
    const builtins = buildSlashCommandManifest({
      agentKind: profileConfig.agentKind,
      meetingEnabled: Boolean(profileConfig.meeting?.enabled),
    });

    const baseCwd = profileConfig.workspaces.default?.trim() || process.cwd();
    let catalogEntries: readonly CommandCatalogEntry[] = [];
    let catalogAvailable = true;
    if (mode !== 'off') {
      const snapshot = await commandCatalog.listCommands({
        agentKind: profileConfig.agentKind,
        cwd: baseCwd,
        forceReload,
        ...(profileConfig.agentKind === 'codex' && profileConfig.codex?.binaryPath
          ? { binaryPath: profileConfig.codex.binaryPath }
          : profileConfig.agentKind === 'antigravity' && profileConfig.antigravity?.binaryPath
            ? { binaryPath: profileConfig.antigravity.binaryPath }
            : {}),
        ...(profileConfig.agentKind === 'codex'
          ? {
              ...(profileConfig.codex?.codexHome ? { codexHome: profileConfig.codex.codexHome } : {}),
              inheritCodexHome: profileConfig.codex?.inheritCodexHome !== false,
              profileStateDir: profileDir,
            }
          : {}),
      });
      if (snapshot.ok) {
        catalogEntries = snapshot.commands;
      } else {
        catalogAvailable = false;
      }
    }

    if (runSignal.aborted) return emptyResult({ aborted: true });

    const listReq = buildRequestSignal(runSignal, timeoutMs ?? DEFAULT_SLASH_COMMAND_TIMEOUT_MS);
    let remoteItems: SlashCommandItem[];
    try {
      remoteItems = await listSlashCommands(client, listReq.requestSignal, 0);
    } catch (err) {
      if (runSignal.aborted) return emptyResult({ aborted: true });
      if (listReq.timedOut()) {
        return emptyResult({
          catalogUnavailable: !catalogAvailable,
          failed: [{
            command: '*',
            error: `Feishu slash command request timed out (${timeoutMs ?? DEFAULT_SLASH_COMMAND_TIMEOUT_MS}ms)`,
          }],
        });
      }
      const info = extractApiError(err);
      return emptyResult({
        catalogUnavailable: !catalogAvailable,
        missingPermission: isMissingPermissionError(info),
        failed: [{
          command: '*',
          error: info.message,
          ...(info.code ? { code: info.code } : {}),
        }],
      });
    }

    const plan = planSlashPanelSync({
      builtins,
      catalogEntries,
      catalogAvailable,
      config: profileConfig.slashCommands,
      remoteItems,
      ledger,
    });

    const syncRes = await syncSlashCommands({
      client,
      manifest: plan.manifest,
      deleteTargets: plan.deleteTargets,
      prefetchedItems: remoteItems,
      signal: runSignal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(orderDelayMs !== undefined ? { orderDelayMs } : {}),
    });

    if (!syncRes.missingPermission) {
      const deletedSet = new Set(syncRes.deleted.map((d) => d.command));
      const retiredPlanned = plan.deleteTargets.filter((d) => d.reason === 'retired-builtin');
      const retiredAllCleared = retiredPlanned.every((d) => deletedSet.has(d.command));
      const nextManagedSet = new Set<string>();
      for (const name of plan.managedTargetNames) {
        if (syncRes.commandIds[name]) nextManagedSet.add(name);
      }
      for (const prev of ledger.managedCommands) {
        if (deletedSet.has(prev)) continue;
        if (syncRes.commandIds[prev]) nextManagedSet.add(prev);
      }
      const nextCommandIds: Record<string, string> = {};
      for (const name of nextManagedSet) {
        const id = syncRes.commandIds[name];
        if (id) nextCommandIds[name] = id;
      }
      const migrated = ledger.legacyBuiltinsMigrated || (!syncRes.aborted && retiredAllCleared);
      try {
        ledgerStore.write(appId, {
          managedCommands: [...nextManagedSet],
          commandIds: nextCommandIds,
          legacyBuiltinsMigrated: migrated,
          updatedAt: new Date().toISOString(),
        });
      } catch (err) {
        log.warn('slash-commands', 'ledger-write-failed', {
          appId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      ...syncRes,
      mode,
      builtinCount: plan.builtinCount,
      skillCount: plan.skillCount,
      externalCount: plan.externalCount,
      skipped: plan.skipped,
      catalogUnavailable: !catalogAvailable,
    };
  })();

  const tracker = { controller, promise: runPromise };
  inflightProfileSyncs.set(appId, tracker);
  try {
    return await runPromise;
  } finally {
    if (inflightProfileSyncs.get(appId) === tracker) {
      inflightProfileSyncs.delete(appId);
    }
  }
}

/** Best-effort startup sync for native slash commands; never throws or blocks channel connect. */
export async function startSlashCommandSync(opts: {
  channel: LarkChannel;
  appId: string;
  profileConfig: ProfileConfig;
  profileDir: string;
  stateFile: string;
  commandCatalog?: CommandCatalogProvider;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const { channel, appId, profileConfig, profileDir, stateFile, commandCatalog, signal, timeoutMs } = opts;
  try {
    const raw = (channel as {
      rawClient?: {
        application?: { application?: { get?: unknown } };
      };
    }).rawClient;
    const client = asSlashCommandClient(channel);
    // Skip channels that do not expose the full OpenAPI surface (e.g. minimal test mocks).
    if (typeof raw?.application?.application?.get !== 'function' || !client) {
      return;
    }
    const hasScopes = await hasSlashCommandScopes(channel, appId);
    if (signal.aborted) return;
    if (hasScopes === false) {
      log.info('slash-commands', 'skip-missing-scope', { appId });
      return;
    }
    const result = await syncProfileSlashCommands({
      channel,
      appId,
      profileConfig,
      profileDir,
      stateFile,
      ...(commandCatalog ? { commandCatalog } : {}),
      signal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (result.aborted) return;
    if (result.missingPermission) {
      log.info('slash-commands', 'skip-missing-scope', { appId });
      return;
    }
    const summary = {
      appId,
      mode: result.mode,
      builtins: result.builtinCount,
      skills: result.skillCount,
      external: result.externalCount,
      created: result.created.length,
      updated: result.updated.length,
      deleted: result.deleted.length,
      skipped: result.skipped.length,
      ...(result.skipped.length > 0 ? { skippedDetails: formatSkippedDetails(result.skipped) } : {}),
      failed: result.failed.length,
      catalogUnavailable: result.catalogUnavailable,
    };
    if (result.failed.length > 0 || result.catalogUnavailable) {
      log.warn('slash-commands', 'sync-partial', {
        ...summary,
        ...(result.failed[0]?.error ? { error: result.failed[0].error } : {}),
      });
      return;
    }
    if (
      result.created.length > 0 ||
      result.updated.length > 0 ||
      result.deleted.length > 0 ||
      result.skipped.length > 0
    ) {
      log.info('slash-commands', 'synced', summary);
    }
  } catch (err) {
    if (signal.aborted) return;
    log.warn('slash-commands', 'sync-failed', {
      appId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
