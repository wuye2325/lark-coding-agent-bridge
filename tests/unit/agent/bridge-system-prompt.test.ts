import { describe, expect, it } from 'vitest';
import {
  BRIDGE_SYSTEM_PROMPT,
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';

describe('bridge system prompt bot collaboration rules', () => {
  it('states that bots only receive messages via a real structured mention', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('只有被真实 @');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('收不到');
  });

  it('scopes the mention requirement to bots, not human users', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('人类用户');
  });

  it('tells the agent not to mention other bots by default to avoid loops', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('默认不要 @ 其他 bot');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('死循环');
  });

  it('allows mentioning a bot when the user explicitly asks for a handoff', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('用户明确要求');
  });

  it('points self-identification at the bridge_context botOpenId field', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('botOpenId');
  });

  it('documents the senderType and mentions context fields', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('senderType');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('mentions');
  });

  it('documents agent-specific slash commands and Codex skill invocation', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('Claude、Antigravity 与 Codex 三端均支持在飞书侧输入 `/<skill>`');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('Codex 通过 `skills/list` 命中已启用技能后以结构化技能项注入');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('未命中 Bridge 内建命令与指令目录的 `/xxx`');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('飞书端命令见 `/help`');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('`/skills` 选择器仅在交互终端中使用');
  });

  it('does not embed a parseable skill invocation in the always-on system prompt', () => {
    expect(BRIDGE_SYSTEM_PROMPT).not.toMatch(/\$[A-Za-z][\w-]*/);
  });

  it('tells the agent not to mimic the batch sender annotation format', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('[名字 (user|bot)]');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('不要模仿');
  });

  it('说明仅展示明确登记的后续动作，普通问答无需登记', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('lark-channel-bridge action add');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('lark-channel-bridge action none');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('明确零动作');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('只显示本轮明确登记的动作');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('未登记动作或明确零动作时均不显示后续操作按钮');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('绝对路径');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('导出 Word');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('版本对比表');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('提取条款清单');
  });

  it('documents the optional run topic override and its per-run limit', () => {
    expect(BRIDGE_SYSTEM_PROMPT).toContain('lark-channel-bridge topic set --text');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('30 个码点');
    expect(BRIDGE_SYSTEM_PROMPT).toContain('运行结束时替换');
  });
});

describe('buildBridgeSystemPrompt', () => {
  it('returns the base prompt unchanged when no identity is available', () => {
    expect(buildBridgeSystemPrompt(undefined)).toBe(BRIDGE_SYSTEM_PROMPT);
  });

  it('appends a concrete identity line with open_id and name', () => {
    const prompt = buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: '助手' });
    expect(prompt.startsWith(BRIDGE_SYSTEM_PROMPT)).toBe(true);
    expect(prompt).toContain('ou_bot_self');
    expect(prompt).toContain('助手');
  });

  it('appends the identity line even when the bot name is missing', () => {
    const prompt = buildBridgeSystemPrompt({ openId: 'ou_bot_self' });
    expect(prompt).toContain('ou_bot_self');
  });
});

describe('prefixBridgeSystemPrompt', () => {
  it('prefixes the identity-aware system prompt before the user message', () => {
    const prompt = prefixBridgeSystemPrompt('hello world', { openId: 'ou_bot_self' });
    expect(prompt).toContain('ou_bot_self');
    expect(prompt.indexOf('ou_bot_self')).toBeLessThan(prompt.indexOf('## user_message'));
    expect(prompt.endsWith('hello world')).toBe(true);
  });

  it('keeps working without an identity', () => {
    const prompt = prefixBridgeSystemPrompt('hello world', undefined);
    expect(prompt.startsWith(BRIDGE_SYSTEM_PROMPT)).toBe(true);
    expect(prompt.endsWith('hello world')).toBe(true);
  });
});
