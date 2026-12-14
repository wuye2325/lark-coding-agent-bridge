import { describe, expect, it } from 'vitest';
import {
  helpCard,
  psCard,
  resumeAppliedCard,
  resumeCard,
  statusCard,
  workspacesCard,
} from '../../../src/card/templates';

describe('CardKit 2.0 command card templates', () => {
  it('renders statusCard in CardKit 2.0 with header ud_icon, bisect summary, and small icon buttons', () => {
    const card = statusCard({
      profileName: 'zhigao',
      cwd: '/Users/dev/project',
      sessionId: 'sess-1234567890',
      sessionStale: true,
      agentName: 'Claude Code',
      runtimeAccess: { label: 'permission', value: 'plan' },
      larkCliStatus: 'user-ready',
      activeRun: true,
      activeScopes: ['oc_1'],
      queue: { active: 1, waiting: 0, cap: 10 },
      ownerState: 'ok owner=present',
      scope: 'oc_1',
      chatMode: 'group',
    }) as Record<string, unknown>;

    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'list-check_outlined', color: 'blue' },
    });
    expect(card.body).toMatchObject({ vertical_spacing: '12px' });
    const json = JSON.stringify(card);
    expect(json).toContain('"background_style":"grey-50"');
    expect(json).toContain('旧 cwd');
    expect(json).toContain('user-ready');
    expect(json).toContain('"size":"small"');
  });

  it('renders workspacesCard in CardKit 2.0 with disabled current button and confirm on delete', () => {
    const card = workspacesCard('/repo/a', {
      alpha: '/repo/a',
      beta: '/repo/b',
    }) as Record<string, unknown>;

    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'folder_outlined', color: 'blue' },
    });
    const json = JSON.stringify(card);
    expect(json).toContain('"disabled":true');
    expect(json).toContain('已是当前工作目录');
    expect(json).toContain('"confirm"');
    expect(json).toContain('确认删除工作目录别名');
    expect(json).toContain('delete_outlined');
  });

  it('renders resumeCard and resumeAppliedCard in CardKit 2.0', () => {
    const card = resumeCard('/repo/a', [
      { sessionId: 'nonce-1', displayId: 'sess-11112222', preview: 'First', relTime: '1m 前', current: true },
      { sessionId: 'nonce-2', displayId: 'sess-33334444', preview: 'Second', relTime: '5m 前' },
    ]) as Record<string, unknown>;

    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      icon: { tag: 'standard_icon', token: 'chat-history_outlined', color: 'blue' },
    });
    const json = JSON.stringify(card);
    expect(json).toContain('"disabled":true');
    expect(json).toContain('已是当前会话');
    expect(json).toContain('"cmd":"resume.use"');

    const applied = resumeAppliedCard('/repo/a') as Record<string, unknown>;
    expect(applied.schema).toBe('2.0');
    expect(applied.header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    });
  });

  it('renders helpCard with collapsed admin commands panel', () => {
    const card = helpCard('Claude Code', 'claude') as {
      schema?: string;
      body?: { elements?: Array<{ tag?: string; expanded?: boolean }> };
    };

    expect(card.schema).toBe('2.0');
    const panel = card.body?.elements?.find((el) => el.tag === 'collapsible_panel');
    expect(panel).toBeDefined();
    expect(panel?.expanded).toBe(false);
    expect(JSON.stringify(card)).toContain('lark-cli 身份策略');
  });

  it('renders psCard in CardKit 2.0 with width_mode fill and native table', () => {
    const card = psCard(
      [
        { index: 1, id: 'bot-a', bot: 'Bot A (cli_a)', startedAgo: '5m 前', current: true },
        { index: 2, id: 'bot-b', bot: 'Bot B (cli_b)', startedAgo: '1h 前', current: false },
      ],
      'bot-a',
    ) as {
      schema?: string;
      config?: { width_mode?: string };
      body?: {
        elements?: Array<{
          tag?: string;
          columns?: Array<{ name?: string; data_type?: string }>;
          rows?: Array<Record<string, unknown>>;
        }>;
      };
    };

    expect(card.schema).toBe('2.0');
    expect(card.config?.width_mode).toBe('fill');
    const table = card.body?.elements?.find((el) => el.tag === 'table');
    expect(table).toBeDefined();
    expect(table?.columns?.find((c) => c.name === 'id')?.data_type).toBe('lark_md');
    expect(table?.columns?.find((c) => c.name === 'bot')?.data_type).toBe('text');
    expect(table?.rows).toHaveLength(2);
    expect(String(table?.rows?.[0]?.id)).toBe('**bot-a**（当前）');
    expect(String(table?.rows?.[0]?.id)).not.toContain('<text_tag');
  });
});
