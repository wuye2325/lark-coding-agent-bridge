import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

/**
 * Add a "Typing" reaction (敲键盘) to a message while the bridge prepares a
 * reply. Mounted immediately when there are attachments/quotes/topic-context
 * fetches or for non-eager reply modes; eager card fast paths defer it by
 * 500ms so cards that open promptly never flicker a reaction. Cleared as soon
 * as the progress stream opens or the run ends. CoT mode skips this because
 * the CoT bubble already signals activity.
 *
 * Returns the reaction id on success, undefined on any failure. Failures
 * are logged but never thrown — losing a decoration must not break the
 * actual reply flow.
 */
export async function addWorkingReaction(
  channel: LarkChannel,
  messageId: string,
): Promise<string | undefined> {
  return addReaction(channel, messageId, 'Typing');
}

/**
 * Mark a message that was merged into an already-running turn via native
 * steering, so the user can see at a glance that it didn't start a new turn.
 * Uses the "Get" emoji (绿色 GET 标签) as a "received / picked up" cue.
 *
 * Best effort, like addWorkingReaction: failures are logged, never thrown.
 */
export async function addSteerReaction(
  channel: LarkChannel,
  messageId: string,
): Promise<string | undefined> {
  return addReaction(channel, messageId, 'Get');
}

async function addReaction(
  channel: LarkChannel,
  messageId: string,
  emojiType: string,
): Promise<string | undefined> {
  try {
    const id = await channel.addReaction(messageId, emojiType);
    if (id) log.info('reaction', 'added', { messageId, emojiType, reactionId: id });
    return id;
  } catch (err) {
    log.warn('reaction', 'add-failed', {
      messageId,
      emojiType,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Remove a previously-added reaction. Tolerates errors silently — best
 * effort cleanup; a leftover reaction is harmless. */
export async function removeReaction(
  channel: LarkChannel,
  messageId: string,
  reactionId: string,
): Promise<void> {
  try {
    await channel.removeReaction(messageId, reactionId);
    log.info('reaction', 'removed', { messageId, reactionId });
  } catch (err) {
    log.warn('reaction', 'remove-failed', {
      messageId,
      reactionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
