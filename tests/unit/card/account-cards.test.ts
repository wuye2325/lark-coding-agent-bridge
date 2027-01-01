import { describe, expect, it } from 'vitest';
import {
  accountCancelledCard,
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
  accountValidatingCard,
} from '../../../src/card/account-cards';

describe('CardKit 2.0 account cards', () => {
  it('renders accountCurrentCard with masked App ID, 2.0 header, and small edit button', () => {
    const card = accountCurrentCard({
      appId: 'cli_a1b2c3d4e5f6g7h8',
      botName: 'Bridge Bot',
      tenant: 'feishu',
    }) as Record<string, unknown>;

    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'setting_outlined', color: 'blue' },
    });
    const json = JSON.stringify(card);
    expect(json).toContain('cli_a1b2c3d4e****h8');
    expect(json).not.toContain('cli_a1b2c3d4e5f6g7h8');
    expect(json).toContain('"size":"small"');
    expect(json).toContain('"token":"edit_outlined"');
  });

  it('renders accountFormCard with optional red error callout and shared formActionRow', () => {
    const clean = accountFormCard({ initialTenant: 'lark', prefillAppId: 'cli_123' }) as Record<string, unknown>;
    expect(clean.schema).toBe('2.0');
    expect(clean.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'edit_outlined', color: 'blue' },
    });
    expect(JSON.stringify(clean)).toContain('"type":"primary_filled"');
    expect(JSON.stringify(clean)).toContain('"cmd":"account.submit"');
    expect(JSON.stringify(clean)).not.toContain('red-50');

    const withError = accountFormCard({ errorMessage: 'invalid secret' });
    const errJson = JSON.stringify(withError);
    expect(errJson).toContain('"background_style":"red-50"');
    expect(errJson).toContain('invalid secret');
  });

  it('masks app_secret with password input_type and never prefills it while keeping app_id plain', () => {
    const card = accountFormCard({ prefillAppId: 'cli_123' }) as {
      body?: { elements?: Array<{ tag?: string; elements?: Array<Record<string, unknown>> }> };
    };
    const form = card.body?.elements?.find((el) => el.tag === 'form');
    const appIdInput = form?.elements?.find((el) => el.name === 'app_id');
    const secretInput = form?.elements?.find((el) => el.name === 'app_secret');
    expect(appIdInput?.input_type).toBeUndefined();
    expect(secretInput?.input_type).toBe('password');
    expect(secretInput?.default_value).toBeUndefined();
  });

  it('renders validating, success, failure, and cancelled cards with semantic 2.0 headers', () => {
    expect((accountValidatingCard() as { header?: unknown }).header).toMatchObject({
      template: 'wathet',
      icon: { tag: 'standard_icon', token: 'refresh_outlined', color: 'blue' },
    });
    const ok = accountSuccessCard({ appId: 'cli_a1b2c3d4e5f6g7h8', botName: 'NewBot', tenant: 'feishu' }) as {
      header?: unknown;
    };
    expect(ok.header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    });
    expect(JSON.stringify(ok)).toContain('NewBot');
    expect((accountFailureCard('bad credentials') as { header?: unknown }).header).toMatchObject({
      template: 'red',
      icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' },
    });
    expect((accountCancelledCard() as { header?: unknown }).header).toMatchObject({
      template: 'grey',
      icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
    });
  });
});
