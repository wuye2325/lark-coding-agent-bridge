import { describe, expect, it, vi } from 'vitest';
import {
  isFeishuCardExpiredError,
  isManaged,
  sendManagedCard,
  updateManagedCard,
} from '../../../src/card/managed.js';
import { log } from '../../../src/core/logger.js';

describe('managed card sending', () => {
  it('falls back to sending the raw card when the card_id message is rejected', async () => {
    const channel = {
      createCard: vi.fn(async () => ({ cardId: 'card_1' })),
      send: vi.fn()
        .mockRejectedValueOnce(new Error('cardid is invalid'))
        .mockResolvedValueOnce({ messageId: 'om_raw' }),
    };

    const result = await sendManagedCard(
      channel as never,
      'oc_chat',
      { type: 'template', data: { template_id: 'tpl' } },
      { replyTo: 'om_parent', replyInThread: true },
    );

    expect(result).toEqual({ messageId: 'om_raw', cardId: 'card_1' });
    expect(channel.send).toHaveBeenNthCalledWith(
      1,
      'oc_chat',
      { cardId: 'card_1' },
      { replyTo: 'om_parent', replyInThread: true },
    );
    expect(channel.send).toHaveBeenNthCalledWith(
      2,
      'oc_chat',
      { card: { type: 'template', data: { template_id: 'tpl' } } },
      { replyTo: 'om_parent', replyInThread: true },
    );
  });

  it('updates card-id managed messages by card id', async () => {
    const channel = {
      createCard: vi.fn(async () => ({ cardId: 'card_normal' })),
      send: vi.fn(async () => ({ messageId: 'om_normal' })),
      updateCardById: vi.fn(async () => {}),
      updateCard: vi.fn(async () => {}),
    };

    await sendManagedCard(channel as never, 'oc_chat', { body: 'form' });
    await updateManagedCard(channel as never, 'om_normal', { body: 'cancelled' });

    expect(channel.updateCardById).toHaveBeenCalledWith('card_normal', { body: 'cancelled' }, 1);
    expect(channel.updateCard).not.toHaveBeenCalled();
  });

  it('updates raw-card fallback messages by message id', async () => {
    const channel = {
      createCard: vi.fn(async () => ({ cardId: 'card_raw' })),
      send: vi.fn()
        .mockRejectedValueOnce(new Error('cardid is invalid'))
        .mockResolvedValueOnce({ messageId: 'om_raw_update' }),
      updateCardById: vi.fn(async () => {}),
      updateCard: vi.fn(async () => {}),
    };

    await sendManagedCard(channel as never, 'oc_chat', { body: 'form' });
    await updateManagedCard(channel as never, 'om_raw_update', { body: 'cancelled' });

    expect(channel.updateCard).toHaveBeenCalledWith('om_raw_update', { body: 'cancelled' });
    expect(channel.updateCardById).not.toHaveBeenCalled();
  });

  it('recognizes Feishu 14-day expired card update errors across codes and message texts', () => {
    expect(isFeishuCardExpiredError({ code: 230031 })).toBe(true);
    expect(isFeishuCardExpiredError({ response: { data: { code: '230031' } } })).toBe(true);
    expect(isFeishuCardExpiredError(new Error('API failed: code 230031'))).toBe(true);
    expect(isFeishuCardExpiredError(new Error('Message has expired when updating message'))).toBe(true);
    expect(isFeishuCardExpiredError(new Error('Message can only be updated within fourteen days'))).toBe(true);
    expect(isFeishuCardExpiredError(new Error('network timeout'))).toBe(false);
    expect(isFeishuCardExpiredError({ response: { data: { code: 400 } } })).toBe(false);
  });

  it('forgets the managed entry and logs a warning on 14-day expiry while rethrowing', async () => {
    const expiredErr = Object.assign(new Error('Message has expired when updating message'), { code: 230031 });
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const channel = {
      createCard: vi.fn(async () => ({ cardId: 'card_expired' })),
      send: vi.fn(async () => ({ messageId: 'om_expired' })),
      updateCardById: vi.fn(async () => {
        throw expiredErr;
      }),
      updateCard: vi.fn(async () => {}),
    };

    try {
      await sendManagedCard(channel as never, 'oc_chat', { body: 'old' });
      expect(isManaged('om_expired')).toBe(true);
      await expect(updateManagedCard(channel as never, 'om_expired', { body: 'new' })).rejects.toBe(expiredErr);
      expect(isManaged('om_expired')).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        'card',
        'managed-update-expired',
        expect.objectContaining({ messageId: 'om_expired', cardId: 'card_expired' }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
