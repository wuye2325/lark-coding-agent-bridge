import type { LarkChannel } from '@larksuite/channel';
import type { AgentKind } from '../config/profile-schema';
import { log } from '../core/logger';
import { hasSlashCommandScopes, SLASH_COMMAND_TENANT_SCOPES } from './app-scope';

export { SLASH_COMMAND_TENANT_SCOPES };

export const DEFAULT_SLASH_COMMAND_ICON = 'ai-agent_outlined';
export const DEFAULT_SLASH_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_SLASH_COMMAND_ORDER_DELAY_MS = 1_100;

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

export interface SlashCommandSyncResult {
  readonly created: Array<{ command: string; commandId: string | null }>;
  readonly updated: Array<{ command: string; commandId: string | null }>;
  readonly existing: string[];
  readonly failed: Array<{ command: string; error: string; code?: string }>;
  readonly missingPermission: boolean;
  readonly aborted: boolean;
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
 * Build the slash command manifest for a profile in top-to-bottom display order.
 * Omits duplicate alias `reset` and deprecated `doc` (both still work when typed).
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
      command: 'config',
      icon: 'skill_outlined',
      zhCn: '调整模型、回复方式与访问控制',
      enUs: 'Configure model, reply mode, and access',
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
    {
      command: 'cd',
      icon: 'folder_outlined',
      zhCn: '切换当前工作目录',
      enUs: 'Switch working directory',
    },
    {
      command: 'ws',
      icon: 'folder_outlined',
      zhCn: '查看与管理命名工作目录',
      enUs: 'View and manage named workspaces',
    },
    ...(opts?.meetingEnabled === true
      ? [
          {
            command: 'meeting',
            icon: 'chat-ai_outlined',
            zhCn: '控制智能体入会与会议问答',
            enUs: 'Manage in-meeting agent',
          },
        ]
      : []),
    {
      command: 'timeout',
      icon: 'flag_outlined',
      zhCn: '设置当前会话探活超时（分钟）',
      enUs: 'Set session idle timeout (minutes)',
    },
    {
      command: 'doctor',
      icon: 'ai-functions_outlined',
      zhCn: '自助诊断近期日志与运行故障',
      enUs: 'Diagnose recent logs and runtime issues',
    },
    {
      command: 'reconnect',
      icon: 'ai-functions_outlined',
      zhCn: '强制重连飞书长连接',
      enUs: 'Force reconnect Feishu WebSocket',
    },
    {
      command: 'ps',
      icon: 'ai-functions_outlined',
      zhCn: '列出本机运行中的所有 bot',
      enUs: 'List all running bots on this host',
    },
    {
      command: 'exit',
      icon: 'clear_outlined',
      zhCn: '关闭指定运行中的 bot',
      enUs: 'Stop a running bot instance',
    },
    {
      command: 'account',
      icon: 'ai-agent_outlined',
      zhCn: '查看或更换飞书应用凭据',
      enUs: 'Inspect or switch Feishu app credentials',
    },
    {
      command: 'invite',
      icon: 'flag_outlined',
      zhCn: '把用户、管理员或群加入白名单',
      enUs: 'Add users, admins, or chats to allowlist',
    },
    {
      command: 'remove',
      icon: 'clear_outlined',
      zhCn: '从白名单移除用户、管理员或群',
      enUs: 'Remove users, admins, or chats from allowlist',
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

/**
 * Idempotently sync managed slash commands to match `manifest` top-to-bottom order
 * and metadata. Feishu sorts commands by `create_time DESC`, so only the unaligned
 * prefix is written in reverse with spacing > 1s; aligned suffix items only PATCH
 * metadata if drifted. External commands not in `manifest` are never modified or deleted.
 */
export async function syncSlashCommands(opts: {
  client: SlashCommandRequestClient;
  manifest: readonly SlashCommandSpec[];
  signal?: AbortSignal;
  timeoutMs?: number;
  orderDelayMs?: number;
}): Promise<SlashCommandSyncResult> {
  const {
    client,
    manifest,
    signal,
    timeoutMs = DEFAULT_SLASH_COMMAND_TIMEOUT_MS,
    orderDelayMs = process.env.VITEST === 'true' ? 0 : DEFAULT_SLASH_COMMAND_ORDER_DELAY_MS,
  } = opts;
  const created: Array<{ command: string; commandId: string | null }> = [];
  const updated: Array<{ command: string; commandId: string | null }> = [];
  const existingSet = new Set<string>();
  const remoteByName = new Map<string, SlashCommandItem>();
  const failed: Array<{ command: string; error: string; code?: string }> = [];

  if (signal?.aborted) {
    return { created, updated, existing: [], failed, missingPermission: false, aborted: true };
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
    const items = await listSlashCommands(client, listReq.requestSignal, 0);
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
    if (signal?.aborted) {
      return { created, updated, existing: [], failed, missingPermission: false, aborted: true };
    }
    if (listReq.timedOut()) {
      failed.push({
        command: '*',
        error: `Feishu slash command request timed out (${timeoutMs}ms)`,
      });
      return { created, updated, existing: [], failed, missingPermission: false, aborted: false };
    }
    const info = extractApiError(err);
    const missingPermission = isMissingPermissionError(info);
    failed.push({
      command: '*',
      error: info.message,
      ...(info.code ? { code: info.code } : {}),
    });
    return { created, updated, existing: [], failed, missingPermission, aborted: false };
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

  let missingPermission = false;
  const abortedResult = (): SlashCommandSyncResult => ({
    created,
    updated,
    existing: [...existingSet],
    failed,
    missingPermission,
    aborted: true,
  });

  // Patch metadata drift on already-aligned suffix entries without disturbing create_time order.
  for (let k = 0; k < matchedSuffix; k++) {
    if (signal?.aborted) return abortedResult();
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
      if (signal?.aborted) return abortedResult();
      if (patchReq.timedOut()) {
        failed.push({
          command: spec.command,
          error: `Feishu slash command request timed out (${timeoutMs}ms)`,
        });
        return {
          created,
          updated,
          existing: [...existingSet],
          failed,
          missingPermission,
          aborted: false,
        };
      }
      const info = extractApiError(err);
      failed.push({
        command: spec.command,
        error: info.message,
        ...(info.code ? { code: info.code } : {}),
      });
      if (isMissingPermissionError(info)) {
        missingPermission = true;
        return {
          created,
          updated,
          existing: [...existingSet],
          failed,
          missingPermission,
          aborted: false,
        };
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
        if (!(await sleepWithSignal(orderDelayMs, signal))) return abortedResult();
      }
    }

    let didWriteOrderItem = false;
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (signal?.aborted) return abortedResult();
      if (didWriteOrderItem) {
        if (!(await sleepWithSignal(orderDelayMs, signal))) return abortedResult();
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
          if (signal?.aborted) return abortedResult();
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

      if (signal?.aborted) return abortedResult();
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
        if (signal?.aborted) return abortedResult();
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

  return {
    created,
    updated,
    existing: [...existingSet],
    failed,
    missingPermission,
    aborted: false,
  };
}

/** Best-effort startup sync for native slash commands; never throws or blocks channel connect. */
export async function startSlashCommandSync(opts: {
  channel: LarkChannel;
  appId: string;
  agentKind: AgentKind;
  meetingEnabled: boolean;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const { channel, appId, agentKind, meetingEnabled, signal, timeoutMs } = opts;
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
    const manifest = buildSlashCommandManifest({ agentKind, meetingEnabled });
    const result = await syncSlashCommands({
      client,
      manifest,
      signal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (result.aborted) return;
    if (result.missingPermission) {
      log.info('slash-commands', 'skip-missing-scope', { appId });
      return;
    }
    if (result.failed.length > 0) {
      log.warn('slash-commands', 'sync-partial', {
        appId,
        created: result.created.length,
        updated: result.updated.length,
        existing: result.existing.length,
        failed: result.failed.length,
        error: result.failed[0]?.error,
      });
      return;
    }
    if (result.created.length > 0 || result.updated.length > 0) {
      log.info('slash-commands', 'synced', {
        appId,
        created: result.created.length,
        updated: result.updated.length,
        existing: result.existing.length,
      });
    }
  } catch (err) {
    if (signal.aborted) return;
    log.warn('slash-commands', 'sync-failed', {
      appId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
