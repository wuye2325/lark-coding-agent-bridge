import { describe, expect, it } from 'vitest';
import { configFormCard, configSavedCard, type ConfigFormOpts } from '../../../src/card/config-card';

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
  it('shows the effort picker for codex profiles only', () => {
    const codex = configFormCard({ ...base, agentKind: 'codex', reasoningEffort: 'xhigh' });
    expect(JSON.stringify(codex)).toContain('reasoning_effort');
    expect(JSON.stringify(codex)).toContain('超高（xhigh）');
    const claude = configFormCard({ ...base, agentKind: 'claude' });
    expect(JSON.stringify(claude)).not.toContain('reasoning_effort');
  });
});

describe('configFormCard model picker', () => {
  it('shows GPT-6.1 Terra for Codex profiles', () => {
    const codex = JSON.stringify(configFormCard({ ...base, agentKind: 'codex' }));
    expect(codex).toContain('GPT-6.1 Terra');
    expect(codex).toContain('gpt-6.1-terra');

    const claude = JSON.stringify(configFormCard(base));
    expect(claude).not.toContain('gpt-6.1-terra');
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
