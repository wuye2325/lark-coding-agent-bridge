import { describe, expect, it } from 'vitest';
import {
  configCancelledCard,
  configFailedCard,
  configFormCard,
  configSavedCard,
  groupMsgScopeGrantCard,
  groupMsgScopeGrantedCard,
  slashCommandScopeGrantCard,
  slashCommandScopeGrantedCard,
  type ConfigFormOpts,
} from '../../../src/card/config-card';

const base: ConfigFormOpts = {
  agentKind: 'claude',
  mode: 'personal',
  model: 'default',
  reasoningEffort: 'default',
  messageReply: 'markdown',
  showToolCalls: false,
  cotMessages: 'off',
  maxConcurrentRuns: 1,
  runIdleTimeoutMinutes: 0,
  requireMentionInGroup: false,
  larkCliIdentity: 'bot-only',
  allowedUsers: [],
  allowedChats: [],
  admins: [],
  knownChats: [],
};

describe('configFormCard console URL', () => {
  it('shows the web console URL when one is running', () => {
    const url = 'http://127.0.0.1:53219/?token=abc123';
    const card = configFormCard({ ...base, consoleUrl: url });
    expect(JSON.stringify(card)).toContain(url);
    expect(JSON.stringify(card)).toContain('Web 控制台');
  });

  it('omits the console section when no console is running', () => {
    const card = configFormCard(base);
    expect(JSON.stringify(card)).not.toContain('Web 控制台');
  });
});

describe('configFormCard reasoning effort picker', () => {
  it('shows the effort picker for both codex and claude profiles', () => {
    const codex = configFormCard({ ...base, agentKind: 'codex', reasoningEffort: 'xhigh' });
    expect(JSON.stringify(codex)).toContain('reasoning_effort');
    expect(JSON.stringify(codex)).toContain('超高（xhigh）');
    const claude = configFormCard({ ...base, agentKind: 'claude', reasoningEffort: 'max' });
    expect(JSON.stringify(claude)).toContain('reasoning_effort');
    expect(JSON.stringify(claude)).toContain('最高（max）');
    expect(JSON.stringify(configSavedCard({ ...base, agentKind: 'claude', reasoningEffort: 'max' }))).toContain(
      '**思考程度**:`最高（max）`',
    );
  });

  it('labels a saved Codex effort from the dynamic catalog', () => {
    const reasoningEfforts = [
      { value: 'default', label: '跟随默认（不指定）' },
      { value: 'persistent', label: '持久（persistent） — 仅 GPT-6.3-Astra 支持' },
    ];
    const saved = JSON.stringify(configSavedCard({
      ...base,
      agentKind: 'codex',
      reasoningEffort: 'persistent',
      reasoningEfforts,
    }));
    expect(saved).toContain('**思考程度**:`持久（persistent） — 仅 GPT-6.3-Astra 支持`');
  });
});

describe('configFormCard model picker', () => {
  it('shows GPT-6.1 Terra for Codex profiles and supports custom dynamic models for Claude', () => {
    const codex = JSON.stringify(configFormCard({ ...base, agentKind: 'codex' }));
    expect(codex).toContain('GPT-6.1 Terra');
    expect(codex).toContain('gpt-6.1-terra');

    const claude = JSON.stringify(configFormCard(base));
    expect(claude).not.toContain('gpt-6.1-terra');

    const customModels = [
      { value: 'default', label: '跟随默认（group/smart-split[1m]）' },
      { value: 'group/smart-split:max[1m]', label: 'Opus 映射 · group/smart-split:max[1m]' },
    ];
    const dynamicForm = JSON.stringify(
      configFormCard({ ...base, model: 'group/smart-split:max[1m]', models: customModels }),
    );
    expect(dynamicForm).toContain('Opus 映射 · group/smart-split:max[1m]');
    expect(
      JSON.stringify(configSavedCard({ ...base, model: 'group/smart-split:max[1m]', models: customModels })),
    ).toContain('Opus 映射 · group/smart-split:max[1m]');
  });
});

describe('configFormCard replyInThreadInGroup picker', () => {
  it('defaults to yes and reflects false when disabled', () => {
    const defaultForm = JSON.stringify(configFormCard(base));
    expect(defaultForm).toContain('"name":"reply_in_thread_in_group"');
    expect(defaultForm).toContain('"name":"reply_in_thread_in_group","initial_option":"yes"');

    const disabledForm = JSON.stringify(configFormCard({ ...base, replyInThreadInGroup: false }));
    expect(disabledForm).toContain('"name":"reply_in_thread_in_group","initial_option":"no"');

    expect(JSON.stringify(configSavedCard(base))).toContain('**群聊默认话题内回复**:`是`');
    expect(JSON.stringify(configSavedCard({ ...base, replyInThreadInGroup: false }))).toContain(
      '**群聊默认话题内回复**:`否`',
    );
  });
});

describe('configFormCard reply_style preset picker', () => {
  it('replaces legacy reply dropdowns with 4-way reply_style preset picker and hides custom when matched', () => {
    const conciseForm = JSON.stringify(
      configFormCard({
        ...base,
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'steer',
      }),
    );
    expect(conciseForm).toContain('"name":"reply_style","initial_option":"concise_card"');
    for (const preset of ['concise_card', 'transparent_process', 'cot_bubble', 'plain_text']) {
      expect(conciseForm).toContain(`"value":"${preset}"`);
    }
    expect(conciseForm).not.toContain('"value":"custom"');
    for (const legacyField of [
      'message_reply',
      'show_tool_calls',
      'cot_messages',
      'busy_message_mode',
    ]) {
      expect(conciseForm).not.toContain(`"name":"${legacyField}"`);
    }

    const transparentForm = JSON.stringify(
      configFormCard({
        ...base,
        messageReply: 'card',
        showToolCalls: true,
        cotMessages: 'off',
        busyMessageMode: 'steer',
      }),
    );
    expect(transparentForm).toContain('"name":"reply_style","initial_option":"transparent_process"');

    const cotForm = JSON.stringify(
      configFormCard({
        ...base,
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'brief',
        busyMessageMode: 'steer',
      }),
    );
    expect(cotForm).toContain('"name":"reply_style","initial_option":"cot_bubble"');

    const textForm = JSON.stringify(
      configFormCard({
        ...base,
        messageReply: 'text',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'queue',
      }),
    );
    expect(textForm).toContain('"name":"reply_style","initial_option":"plain_text"');
  });

  it('shows custom option and current underlying summary when config does not match any preset', () => {
    const customForm = JSON.stringify(
      configFormCard({
        ...base,
        messageReply: 'markdown',
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
      }),
    );
    expect(customForm).toContain('"name":"reply_style","initial_option":"custom"');
    expect(customForm).toContain('自定义（保留当前底层设置）');
    expect(customForm).toContain('流式 Markdown 卡片 / 显示工具 / CoT 过程消息：详细 / 排队等待');

    const savedCustom = JSON.stringify(
      configSavedCard({
        ...base,
        messageReply: 'markdown',
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
      }),
    );
    expect(savedCustom).toContain('**回复风格**:`自定义`');
    expect(savedCustom).toContain('**工具调用显示**:`显示`');

    const savedConcise = JSON.stringify(
      configSavedCard({
        ...base,
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'steer',
      }),
    );
    expect(savedConcise).toContain('**回复风格**:`简洁卡片`');
    expect(savedConcise).toContain('**消息回复方式**:CardKit 2.0 卡片');
    expect(savedConcise).toContain('**工具调用显示**:`隐藏`');
    expect(savedConcise).toContain('**运行中收到新消息**:`实时插话（steer）`');
  });
});

describe('configFormCard CardKit 2.0 layout and status cards', () => {
  it('renders 2.0 header, collapsed advanced/access panels without nested column_set, and primary_filled submit button', () => {
    const card = configFormCard(base) as {
      schema?: string;
      header?: unknown;
      body?: { elements?: Array<{ tag?: string; elements?: Array<Record<string, unknown>> }> };
    };
    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'setting_outlined', color: 'blue' },
    });
    expect(card.body).toMatchObject({ vertical_spacing: '12px' });

    const form = card.body?.elements?.find((el) => el.tag === 'form');
    const formElements = form?.elements ?? [];
    const panels = formElements.filter((el) => el.tag === 'collapsible_panel') as Array<{
      expanded?: boolean;
      header?: { title?: { content?: string } };
      elements?: Array<Record<string, unknown>>;
    }>;
    const advancedPanel = panels.find((p) => p.header?.title?.content?.includes('高级设置'));
    const accessPanel = panels.find((p) => p.header?.title?.content?.includes('访问控制'));
    expect(advancedPanel).toBeDefined();
    expect(advancedPanel?.expanded).toBe(false);
    expect(accessPanel).toBeDefined();
    expect(accessPanel?.expanded).toBe(false);

    const advancedJson = JSON.stringify(advancedPanel);
    expect(advancedJson).not.toContain('"tag":"column_set"');
    for (const advField of [
      'lark_cli_identity',
      'terminal_actions',
      'max_concurrent_runs',
      'run_idle_timeout_minutes',
    ]) {
      expect(advancedJson).toContain(`"name":"${advField}"`);
    }

    const topLevelJson = JSON.stringify(
      formElements.filter((el) => el.tag !== 'collapsible_panel'),
    );
    for (const primaryField of [
      'deploy_mode',
      'reply_style',
      'model',
      'reasoning_effort',
      'require_mention_in_group',
      'reply_in_thread_in_group',
    ]) {
      expect(topLevelJson).toContain(`"name":"${primaryField}"`);
    }
    for (const advField of [
      'lark_cli_identity',
      'slash_commands_mode',
      'terminal_actions',
      'max_concurrent_runs',
      'run_idle_timeout_minutes',
    ]) {
      expect(topLevelJson).not.toContain(`"name":"${advField}"`);
    }

    const json = JSON.stringify(card);
    expect(json).toContain('"name":"slash_commands_mode"');
    expect(json).toContain('"flex_mode":"bisect"');
    expect(json).toContain('"background_color":"grey-50"');
    expect(json).toContain('"icon_position":"right"');
    expect(json).toContain('"type":"primary_filled"');
    expect(json).toContain('"token":"check_outlined"');
  });

  it('renders 2.0 headers on saved, cancelled, failed, and scope grant cards', () => {
    expect((configSavedCard(base) as { header?: unknown }).header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    });
    expect((configCancelledCard() as { header?: unknown }).header).toMatchObject({
      template: 'grey',
      icon: { tag: 'standard_icon', token: 'stop_outlined', color: 'grey' },
    });
    expect((configFailedCard('disk full') as { header?: unknown }).header).toMatchObject({
      template: 'red',
      icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' },
    });
    expect((groupMsgScopeGrantCard('https://example.com/auth', 10) as { header?: unknown }).header).toMatchObject({
      template: 'orange',
      icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'orange' },
    });
    expect((groupMsgScopeGrantedCard() as { header?: unknown }).header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    });
    const slashGrant = slashCommandScopeGrantCard('https://example.com/slash-auth', 15);
    expect((slashGrant as { header?: unknown }).header).toMatchObject({
      template: 'orange',
      icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'orange' },
    });
    expect(JSON.stringify(slashGrant)).toContain('https://example.com/slash-auth');
    expect(JSON.stringify(slashGrant)).toContain('application:app_slash_command:read');
    expect(JSON.stringify(slashGrant)).toContain('application:app_slash_command:write');

    const slashGrantedOk = slashCommandScopeGrantedCard({ created: 5, existing: 2, failed: 0 });
    expect((slashGrantedOk as { header?: unknown }).header).toMatchObject({
      template: 'green',
      icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
    });
    expect(JSON.stringify(slashGrantedOk)).toContain('新增 5 条');
    expect(JSON.stringify(slashGrantedOk)).toContain('已有 2 条');

    const slashGrantedRich = slashCommandScopeGrantedCard({
      builtins: 5,
      skills: 3,
      created: 2,
      updated: 1,
      deleted: 4,
      skipped: 2,
      skippedSamples: ['/clear（CLI 冲突/保留指令）'],
      existing: 6,
      failed: 0,
    });
    const richJson = JSON.stringify(slashGrantedRich);
    expect(richJson).toContain('内建 5 条 + 技能 3 条');
    expect(richJson).toContain('清理 4 条');
    expect(richJson).toContain('跳过 2 条');
    expect(richJson).toContain('/clear（CLI 冲突/保留指令）');

    const savedWithSlash = JSON.stringify(configSavedCard({ ...base, slashCommandsMode: 'all' }));
    expect(savedWithSlash).toContain('面板技能同步');
    expect(savedWithSlash).toContain('全量技能');

    const slashGrantedUpdated = slashCommandScopeGrantedCard({
      created: 1,
      updated: 3,
      existing: 2,
      failed: 0,
    });
    expect(JSON.stringify(slashGrantedUpdated)).toContain('重排/更新 3 条');

    const slashGrantedPartial = slashCommandScopeGrantedCard({
      created: 2,
      existing: 1,
      failed: 1,
      error: 'boom',
    });
    expect(JSON.stringify(slashGrantedPartial)).toContain('失败 1 条');
    expect(JSON.stringify(slashGrantedPartial)).toContain('boom');
  });
});
