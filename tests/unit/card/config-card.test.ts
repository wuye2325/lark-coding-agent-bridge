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

describe('configFormCard busyMessageMode picker', () => {
  it('defaults to queue and reflects steer when enabled', () => {
    const defaultForm = JSON.stringify(configFormCard(base));
    expect(defaultForm).toContain('"name":"busy_message_mode","initial_option":"queue"');

    const steerForm = JSON.stringify(configFormCard({ ...base, busyMessageMode: 'steer' }));
    expect(steerForm).toContain('"name":"busy_message_mode","initial_option":"steer"');

    expect(JSON.stringify(configSavedCard(base))).toContain('**运行中收到新消息**:`排队等待`');
    expect(JSON.stringify(configSavedCard({ ...base, busyMessageMode: 'steer' }))).toContain(
      '**运行中收到新消息**:`实时插话（steer）`',
    );

    const codexForm = JSON.stringify(configFormCard({ ...base, agentKind: 'codex' }));
    expect(codexForm).toContain('排队等待(默认):等本轮结束再处理；实时插话:直接并入当前轮');
    expect(codexForm).not.toContain('当前仅 Claude 支持实时插话');
  });
});

describe('configFormCard messageReply picker', () => {
  it('shows all three reply modes (text, markdown, card) and preserves initial_option for markdown and card', () => {
    const markdownForm = JSON.stringify(configFormCard(base));
    expect(markdownForm).toContain('"value":"text"');
    expect(markdownForm).toContain('纯文本');
    expect(markdownForm).toContain('"value":"markdown"');
    expect(markdownForm).toContain('流式 Markdown 卡片(默认)');
    expect(markdownForm).toContain('"value":"card"');
    expect(markdownForm).toContain('CardKit 2.0 卡片');
    expect(markdownForm).toContain('"name":"message_reply","initial_option":"markdown"');

    const cardForm = JSON.stringify(configFormCard({ ...base, messageReply: 'card' }));
    expect(cardForm).toContain('"name":"message_reply","initial_option":"card"');

    expect(JSON.stringify(configSavedCard({ ...base, messageReply: 'text' }))).toContain('**消息回复方式**:纯文本');
    expect(JSON.stringify(configSavedCard({ ...base, messageReply: 'markdown' }))).toContain('**消息回复方式**:流式 Markdown 卡片');
    expect(JSON.stringify(configSavedCard({ ...base, messageReply: 'card' }))).toContain('**消息回复方式**:CardKit 2.0 卡片');
  });
});

describe('configFormCard CardKit 2.0 layout and status cards', () => {
  it('renders 2.0 header, bisect rows, grey-50 access panel, and primary_filled submit button', () => {
    const card = configFormCard(base) as Record<string, unknown>;
    expect(card.schema).toBe('2.0');
    expect(card.header).toMatchObject({
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'setting_outlined', color: 'blue' },
    });
    expect(card.body).toMatchObject({ vertical_spacing: '12px' });
    const json = JSON.stringify(card);
    expect(json).toContain('"flex_mode":"bisect"');
    expect(json).toContain('"background_color":"grey-50"');
    expect(json).toContain('"icon_position":"right"');
    expect(json).toContain('"type":"primary_filled"');
    expect(json).toContain('"token":"check_outlined"');
    for (const field of [
      'deploy_mode',
      'lark_cli_identity',
      'model',
      'message_reply',
      'cot_messages',
      'show_tool_calls',
      'terminal_actions',
      'max_concurrent_runs',
      'run_idle_timeout_minutes',
      'require_mention_in_group',
      'reply_in_thread_in_group',
      'busy_message_mode',
    ]) {
      expect(json).toContain(`"name":"${field}"`);
    }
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

    const slashGrantedPartial = slashCommandScopeGrantedCard({
      created: 2,
      existing: 1,
      failed: 1,
      error: 'boom',
    });
    expect(JSON.stringify(slashGrantedPartial)).toContain('失败 1 条');
    expect(JSON.stringify(slashGrantedPartial)).toContain('boom');
    expect(JSON.stringify(slashCommandScopeGrantedCard())).toContain('斜杠指令权限已生效');
  });
});
