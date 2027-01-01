import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

/**
 * Scope that lets the app receive group messages that DON'T @ the bot.
 * Without it, Feishu's event gateway only pushes @-bot group messages, so
 * `requireMentionInGroup: false` silently has no effect. Kept as a named
 * constant so it's easy to adjust if the platform renames the scope id.
 */
export const GROUP_MSG_SCOPE = 'im:message.group_msg';

/**
 * Feishu tenant scopes required to read and register native "/" slash commands
 * for an app via `/open-apis/application/v7/app_slash_commands`.
 */
export const SLASH_COMMAND_TENANT_SCOPES = [
  'application:app_slash_command:read',
  'application:app_slash_command:write',
] as const;

/**
 * Fetch the set of scopes currently granted to this app via
 * `application.v6.application.get`. The channel's `getAppInfo()` only
 * surfaces owner/name, so we read the `scopes` array off the raw node-sdk
 * client instead.
 *
 * Returns `null` on API failure, non-zero `code`, or missing `scopes` array —
 * the caller treats "unknown" as "don't nag the user" rather than guessing the
 * scope is missing.
 */
export async function fetchGrantedScopes(
  channel: LarkChannel,
  appId: string,
): Promise<Set<string> | null> {
  try {
    const res = await channel.rawClient.application.application.get({
      params: { lang: 'zh_cn', user_id_type: 'open_id' },
      path: { app_id: appId },
    });
    if (res?.code !== undefined && res.code !== 0) {
      log.warn('app-scope', 'fetch-failed', {
        appId,
        code: res.code,
        msg: res.msg,
      });
      return null;
    }
    const scopes = res?.data?.app?.scopes;
    if (!Array.isArray(scopes)) {
      log.warn('app-scope', 'fetch-missing-scopes', { appId });
      return null;
    }
    return new Set(scopes.map((s) => s.scope));
  } catch (err) {
    log.warn('app-scope', 'fetch-failed', {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Whether the app has the group-message scope.
 * `null` means the lookup failed (treat as "don't know" — see above).
 */
export async function hasGroupMsgScope(
  channel: LarkChannel,
  appId: string,
): Promise<boolean | null> {
  const scopes = await fetchGrantedScopes(channel, appId);
  if (scopes === null) return null;
  return scopes.has(GROUP_MSG_SCOPE);
}

/**
 * Whether the app holds both scopes required to read and register Feishu
 * native slash commands. Returns `null` when the scope lookup fails.
 */
export async function hasSlashCommandScopes(
  channel: LarkChannel,
  appId: string,
): Promise<boolean | null> {
  const scopes = await fetchGrantedScopes(channel, appId);
  if (scopes === null) return null;
  return SLASH_COMMAND_TENANT_SCOPES.every((scope) => scopes.has(scope));
}
