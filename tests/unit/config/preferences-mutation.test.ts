import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MODEL } from '../../../src/agent/models';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import {
  createRootConfig,
  loadRootConfig,
  runtimeProfileConfig,
  saveRootConfig,
} from '../../../src/config/profile-store';
import type { MutableProfileState } from '../../../src/config/config-ops';

const identityPolicyMocks = vi.hoisted(() => ({
  applyLarkCliIdentityPolicy: vi.fn(async () => true),
}));

vi.mock('../../../src/lark-cli/identity-policy', async () => {
  const actual = await vi.importActual<typeof import('../../../src/lark-cli/identity-policy')>(
    '../../../src/lark-cli/identity-policy',
  );
  return {
    ...actual,
    applyLarkCliIdentityPolicy: identityPolicyMocks.applyLarkCliIdentityPolicy,
  };
});

import {
  applyPreferencesMutation,
  configCardFormToPatch,
  parsePreferencesPatch,
} from '../../../src/config/preferences-mutation';

const roots: string[] = [];

const testCatalog = {
  models: [
    { value: DEFAULT_MODEL, label: '跟随默认' },
    { value: 'claude-opus-4-8', label: 'Opus' },
  ],
  reasoningEfforts: [
    { value: DEFAULT_MODEL, label: '跟随默认' },
    { value: 'high', label: 'High' },
    { value: 'max', label: 'Max' },
  ],
};

beforeEach(() => {
  identityPolicyMocks.applyLarkCliIdentityPolicy.mockReset();
  identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValue(true);
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createState(overrides?: {
  mode?: 'personal' | 'team';
  larkCliIdentity?: 'bot-only' | 'user-default';
  preferences?: MutableProfileState['cfg']['preferences'];
  slashCommands?: { mode: 'off' | 'repo' | 'all'; include?: string[]; exclude?: string[] };
}): Promise<{ rootDir: string; configPath: string; state: MutableProfileState }> {
  const rootDir = await mkdtemp(join(tmpdir(), 'bridge-prefs-mutation-'));
  roots.push(rootDir);
  const configPath = join(rootDir, 'config.json');
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
  });
  if (overrides?.mode) profileConfig.mode = overrides.mode;
  if (overrides?.larkCliIdentity) {
    profileConfig.larkCli = { identityPreset: overrides.larkCliIdentity };
  }
  if (overrides?.slashCommands) profileConfig.slashCommands = overrides.slashCommands;
  if (overrides?.preferences) {
    profileConfig.preferences = { ...profileConfig.preferences, ...overrides.preferences };
  }
  const root = createRootConfig('claude', profileConfig);
  await saveRootConfig(root, configPath);
  const state: MutableProfileState = {
    configPath,
    profile: 'claude',
    cfg: runtimeProfileConfig(root, 'claude'),
    profileConfig: root.profiles.claude!,
  };
  return { rootDir, configPath, state };
}

describe('preferences-mutation', () => {
  it('回复方式预设一次同步 4 项联动偏好，并支持显式单项覆盖与 custom/未知预设保护', async () => {
    const { state } = await createState({
      preferences: {
        messageReply: 'markdown',
        messageReplyMigrated: true,
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
      },
    });

    const preset = parsePreferencesPatch(state, { replyStyle: 'cot_bubble' }, { catalog: testCatalog });
    expect(preset.nextPreferences).toMatchObject({
      messageReply: 'card',
      messageReplyMigrated: true,
      showToolCalls: false,
      cotMessages: 'brief',
      busyMessageMode: 'steer',
    });

    const overridden = parsePreferencesPatch(
      state,
      { replyStyle: 'plain_text', busyMessageMode: 'steer' },
      { catalog: testCatalog },
    );
    expect(overridden.nextPreferences).toMatchObject({
      messageReply: 'text',
      showToolCalls: false,
      cotMessages: 'off',
      busyMessageMode: 'steer',
    });

    const customKept = parsePreferencesPatch(
      state,
      { replyStyle: 'custom', model: 'claude-opus-4-8' },
      { catalog: testCatalog },
    );
    expect(customKept.nextPreferences).toMatchObject({
      model: 'claude-opus-4-8',
      messageReply: 'markdown',
      showToolCalls: true,
      cotMessages: 'detailed',
      busyMessageMode: 'queue',
    });

    for (const invalidReplyStyle of ['unknown_preset', 123, true, {}]) {
      const unknownFailClosed = parsePreferencesPatch(
        state,
        {
          replyStyle: invalidReplyStyle,
          messageReply: 'text',
          showToolCalls: false,
          cotMessages: 'off',
          busyMessageMode: 'steer',
        },
        { catalog: testCatalog },
      );
      expect(unknownFailClosed.nextPreferences).toMatchObject({
        messageReply: 'markdown',
        showToolCalls: true,
        cotMessages: 'detailed',
        busyMessageMode: 'queue',
      });
    }
  });

  it('无预设时支持细粒度字段及 cotMessages 旧值 on 归一化，并映射飞书表单字段', async () => {
    const { state } = await createState({
      preferences: {
        messageReply: 'card',
        showToolCalls: false,
        cotMessages: 'off',
        busyMessageMode: 'queue',
        terminalActions: 'auto',
      },
    });

    const patch = configCardFormToPatch({
      message_reply: 'text',
      show_tool_calls: 'show',
      cot_messages: 'on',
      busy_message_mode: 'steer',
      terminal_actions: 'off',
      require_mention_in_group: 'no',
      reply_in_thread_in_group: 'no',
      deploy_mode: 'team',
      lark_cli_identity: 'user-default',
      slash_commands_mode: 'all',
      max_concurrent_runs: '7',
      run_idle_timeout_minutes: '15',
      model: 'claude-opus-4-8',
      reasoning_effort: 'max',
    });
    const parsed = parsePreferencesPatch(state, patch, { catalog: testCatalog });
    expect(parsed.mode).toBe('team');
    expect(parsed.larkCliIdentity).toBe('user-default');
    expect(parsed.nextEffectiveIdentity).toBe('bot-only');
    expect(parsed.requireMentionInGroup).toBe(false);
    expect(parsed.nextPreferences).toMatchObject({
      messageReply: 'text',
      messageReplyMigrated: true,
      showToolCalls: true,
      cotMessages: 'detailed',
      busyMessageMode: 'steer',
      terminalActions: 'off',
      requireMentionInGroup: false,
      replyInThreadInGroup: false,
      maxConcurrentRuns: 7,
      runIdleTimeoutMinutes: 15,
      model: 'claude-opus-4-8',
      reasoningEffort: 'max',
    });
    expect(parsed.slashCommandsChanged).toBe(true);
    expect(parsed.slashCommandsModeChanged).toBe(true);

    const simpleCot = parsePreferencesPatch(state, { cotMessages: 'simple' }, { catalog: testCatalog });
    expect(simpleCot.nextPreferences.cotMessages).toBe('brief');
  });

  it('数值边界钳制一致处理空值、0、负数、小数与超限，并清理跟随默认哨兵', async () => {
    const { state } = await createState({
      preferences: {
        model: 'claude-opus-4-8',
        reasoningEffort: 'high',
        maxConcurrentRuns: 9,
        runIdleTimeoutMinutes: 25,
        terminalActions: 'off',
      },
    });

    // 空字符串、0、负数、NaN、布尔、数组均保留当前并发上限与超时设置；非法 terminalActions 保留当前值。
    for (const invalid of ['', undefined, null, false, true, [], 0, -3, 'abc', 0.9]) {
      const p = parsePreferencesPatch(state, { maxConcurrentRuns: invalid }, { catalog: testCatalog });
      expect(p.nextPreferences.maxConcurrentRuns).toBe(9);
    }
    expect(parsePreferencesPatch(state, { maxConcurrentRuns: 99 }, { catalog: testCatalog }).nextPreferences.maxConcurrentRuns).toBe(50);
    expect(parsePreferencesPatch(state, { maxConcurrentRuns: 7.8 }, { catalog: testCatalog }).nextPreferences.maxConcurrentRuns).toBe(7);

    for (const invalid of ['', '   ', undefined, null, false, true, [], -1, 'abc']) {
      const p = parsePreferencesPatch(state, { runIdleTimeoutMinutes: invalid }, { catalog: testCatalog });
      expect(p.nextPreferences.runIdleTimeoutMinutes).toBe(25);
    }
    expect(parsePreferencesPatch(state, { runIdleTimeoutMinutes: 0 }, { catalog: testCatalog }).nextPreferences.runIdleTimeoutMinutes).toBe(0);
    expect(parsePreferencesPatch(state, { runIdleTimeoutMinutes: 0.5 }, { catalog: testCatalog }).nextPreferences.runIdleTimeoutMinutes).toBe(1);
    expect(parsePreferencesPatch(state, { runIdleTimeoutMinutes: 999 }, { catalog: testCatalog }).nextPreferences.runIdleTimeoutMinutes).toBe(120);

    const cleared = parsePreferencesPatch(
      state,
      { model: DEFAULT_MODEL, reasoningEffort: DEFAULT_MODEL, terminalActions: 'bogus' },
      { catalog: testCatalog },
    );
    expect(cleared.nextPreferences.model).toBeUndefined();
    expect(cleared.nextPreferences.reasoningEffort).toBeUndefined();
    expect(cleared.modelSelection).toBe(DEFAULT_MODEL);
    expect(cleared.reasoningEffortSelection).toBe(DEFAULT_MODEL);
    expect(cleared.nextPreferences.terminalActions).toBe('off');

    const keptInvalid = parsePreferencesPatch(
      state,
      { model: 'not-in-catalog', reasoningEffort: 'ultra-invalid' },
      { catalog: testCatalog },
    );
    expect(keptInvalid.nextPreferences.model).toBe('claude-opus-4-8');
    expect(keptInvalid.nextPreferences.reasoningEffort).toBe('high');
  });

  it('team 模式强制有效身份为 bot-only 但保留选择，斜杠指令保留既有黑白名单，会议配置按边界钳制', async () => {
    const { state } = await createState({
      mode: 'personal',
      larkCliIdentity: 'user-default',
      slashCommands: { mode: 'repo', include: ['keep-a'], exclude: ['drop-b'] },
    });

    const teamFlip = parsePreferencesPatch(
      state,
      { mode: 'team', slashCommandsMode: 'all' },
      { catalog: testCatalog },
    );
    expect(teamFlip.larkCliIdentity).toBe('user-default');
    expect(teamFlip.previousEffectiveIdentity).toBe('user-default');
    expect(teamFlip.nextEffectiveIdentity).toBe('bot-only');
    expect(teamFlip.identityChanged).toBe(true);
    expect(teamFlip.slashCommands).toEqual({
      mode: 'all',
      include: ['keep-a'],
      exclude: ['drop-b'],
    });
    expect(teamFlip.slashCommandsChanged).toBe(true);
    expect(teamFlip.slashCommandsModeChanged).toBe(true);

    const fullSlash = parsePreferencesPatch(
      state,
      { slashCommands: { mode: 'repo', include: [' /x ', 'x'], exclude: ['y'] } },
      { catalog: testCatalog },
    );
    expect(fullSlash.slashCommands).toEqual({ mode: 'repo', include: ['x'], exclude: ['y'] });
    expect(fullSlash.slashCommandsChanged).toBe(true);
    expect(fullSlash.slashCommandsModeChanged).toBe(false);

    for (const invalidSlash of [null, 'bad', []]) {
      const keptSlash = parsePreferencesPatch(
        state,
        { slashCommands: invalidSlash },
        { catalog: testCatalog },
      );
      expect(keptSlash.slashCommands).toEqual({
        mode: 'repo',
        include: ['keep-a'],
        exclude: ['drop-b'],
      });
      expect(keptSlash.slashCommandsChanged).toBe(false);
    }

    const withMeeting = parsePreferencesPatch(
      state,
      {
        meeting: {
          enabled: true,
          autoJoinOnInvite: true,
          transcript: { keep: 5000, stabilizeMs: -10 },
          respondIn: 'both',
          trigger: '  @小吴  ',
          pollIntervalMs: 500,
          summaryOnEnd: true,
          summaryTarget: 'owner',
        },
      },
      { catalog: testCatalog },
    );
    expect(withMeeting.meeting).toEqual({
      enabled: true,
      autoJoinOnInvite: true,
      transcript: { keep: 2000, stabilizeMs: 0 },
      respondIn: 'both',
      trigger: '@小吴',
      pollIntervalMs: 1000,
      summaryOnEnd: true,
      summaryTarget: 'owner',
    });

    const keptMeetingKeep = parsePreferencesPatch(
      state,
      { meeting: { transcript: { keep: '' } } },
      { catalog: testCatalog },
    );
    expect(keptMeetingKeep.meeting?.transcript.keep).toBe(state.profileConfig.meeting.transcript.keep);
  });

  it('策略未生效时触发防御性回滚并阻止写盘', async () => {
    const s = await createState({ mode: 'personal', larkCliIdentity: 'bot-only' });
    identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const res = await applyPreferencesMutation(
      s.state,
      { larkCliIdentity: 'user-default', messageReply: 'text' },
      { catalog: testCatalog },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.step).toBe('config.lark-cli-policy');
      expect(res.larkCliPolicyApplied).toBe(false);
      expect(res.rollbackFailed).toBe(false);
      expect(res.previousEffectiveIdentity).toBe('bot-only');
      expect(res.message).toContain('未生效');
    }
    const calls = identityPolicyMocks.applyLarkCliIdentityPolicy.mock.calls as unknown as Array<[unknown, unknown]>;
    expect(calls.map((c) => c[1])).toEqual(['user-default', 'bot-only']);
    const disk = await loadRootConfig(s.configPath);
    expect(disk?.profiles.claude?.larkCli.identityPreset).toBe('bot-only');
  });

  it('策略阶段回滚也失败时明确标注未生效且回滚失败', async () => {
    const s = await createState({ mode: 'personal', larkCliIdentity: 'bot-only' });
    identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    const res = await applyPreferencesMutation(
      s.state,
      { larkCliIdentity: 'user-default' },
      { catalog: testCatalog },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.step).toBe('config.lark-cli-policy');
      expect(res.rollbackFailed).toBe(true);
      expect(res.message).toContain('未生效');
      expect(res.message).toContain('回滚失败');
    }
  });

  it('策略生效后写盘失败会回滚至原有效身份（含 team -> personal 切换）', async () => {
    const s = await createState({ mode: 'team', larkCliIdentity: 'user-default' });
    identityPolicyMocks.applyLarkCliIdentityPolicy
      .mockImplementationOnce(async () => {
        await writeFile(s.configPath, '{broken json', 'utf8');
        return true;
      })
      .mockResolvedValueOnce(true);
    const res = await applyPreferencesMutation(
      s.state,
      { mode: 'personal' },
      { catalog: testCatalog },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.step).toBe('config.save');
      expect(res.larkCliPolicyApplied).toBe(true);
      expect(res.rollbackFailed).toBe(false);
      expect(res.previousEffectiveIdentity).toBe('bot-only');
      expect(res.message).toContain('已回滚');
    }
    const calls = identityPolicyMocks.applyLarkCliIdentityPolicy.mock.calls as unknown as Array<[unknown, unknown]>;
    expect(calls.map((c) => c[1])).toEqual(['user-default', 'bot-only']);
    expect(await readFile(s.configPath, 'utf8')).toBe('{broken json');
  });

  it('写盘失败且回滚失败时返回回滚失败提示', async () => {
    const s = await createState({ mode: 'personal', larkCliIdentity: 'bot-only' });
    identityPolicyMocks.applyLarkCliIdentityPolicy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await writeFile(s.configPath, '{broken json', 'utf8');
    const res = await applyPreferencesMutation(
      s.state,
      { larkCliIdentity: 'user-default' },
      { catalog: testCatalog },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.step).toBe('config.save');
      expect(res.rollbackFailed).toBe(true);
      expect(res.message).toContain('回滚失败');
    }
    const calls = identityPolicyMocks.applyLarkCliIdentityPolicy.mock.calls as unknown as Array<[unknown, unknown]>;
    expect(calls.map((c) => c[1])).toEqual(['user-default', 'bot-only']);
  });

  it('身份未变化或离线写盘时不触发 lark-cli 策略调用', async () => {
    const s1 = await createState({ mode: 'personal', larkCliIdentity: 'bot-only' });
    const r1 = await applyPreferencesMutation(
      s1.state,
      { maxConcurrentRuns: 11 },
      { catalog: testCatalog },
    );
    expect(r1.ok).toBe(true);
    expect(identityPolicyMocks.applyLarkCliIdentityPolicy).not.toHaveBeenCalled();

    const s2 = await createState({ mode: 'personal', larkCliIdentity: 'bot-only' });
    const r2 = await applyPreferencesMutation(
      s2.state,
      { larkCliIdentity: 'user-default', maxConcurrentRuns: 12 },
      { catalog: testCatalog, applyIdentityPolicy: false },
    );
    expect(r2.ok).toBe(true);
    expect(identityPolicyMocks.applyLarkCliIdentityPolicy).not.toHaveBeenCalled();
    const disk2 = await loadRootConfig(s2.configPath);
    expect(disk2?.profiles.claude?.larkCli.identityPreset).toBe('user-default');
    expect(disk2?.profiles.claude?.preferences.maxConcurrentRuns).toBe(12);
  });
});
