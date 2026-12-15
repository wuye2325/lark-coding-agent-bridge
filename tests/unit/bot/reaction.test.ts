import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { addSteerReaction, addWorkingReaction } from '../../../src/bot/reaction.js';

describe('bot reactions', () => {
  it('adds Typing for working reaction and Get for steer reaction', async () => {
    const addReaction = vi.fn(async (_msgId: string, emoji: string) => `r_${emoji}`);
    const channel = { addReaction } as unknown as LarkChannel;

    expect(await addWorkingReaction(channel, 'om_1')).toBe('r_Typing');
    expect(await addSteerReaction(channel, 'om_2')).toBe('r_Get');
    expect(addReaction).toHaveBeenNthCalledWith(1, 'om_1', 'Typing');
    expect(addReaction).toHaveBeenNthCalledWith(2, 'om_2', 'Get');
  });

  it('swallows reaction API errors and returns undefined', async () => {
    const addReaction = vi.fn(async () => {
      throw new Error('rate limited');
    });
    const channel = { addReaction } as unknown as LarkChannel;

    expect(await addSteerReaction(channel, 'om_err')).toBeUndefined();
    expect(await addWorkingReaction(channel, 'om_err')).toBeUndefined();
  });
});
