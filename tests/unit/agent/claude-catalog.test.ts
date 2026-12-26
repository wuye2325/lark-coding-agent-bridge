import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_CATALOG_FAILURE_BACKOFF_MS,
  CLAUDE_CATALOG_TTL_MS,
  discoverClaudeCatalog,
  formatClaudeDynamicModelLabel,
  parseClaudeInitializeResponse,
  probeClaudeInitializeModels,
  readClaudeModelPicker,
  resetClaudeCatalogCache,
  warmClaudeCatalog,
} from '../../../src/agent/claude-catalog';
import { resolveAvailableModels, resolveEffortForModel, resolveReasoningLevels } from '../../../src/agent/claude-models';
import { DEFAULT_MODEL } from '../../../src/agent/models';

const dirs: string[] = [];

afterEach(() => {
  resetClaudeCatalogCache();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-catalog-'));
  dirs.push(dir);
  return dir;
}

function makeFakeClaude(
  dir: string,
  opts: {
    response?: unknown;
    exitCode?: number;
    delayMs?: number;
    recordPath?: string;
    stderr?: string;
  },
): string {
  const binPath = join(dir, 'fake-claude.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
${
  opts.recordPath
    ? `appendFileSync(${JSON.stringify(opts.recordPath)}, JSON.stringify({ argv: process.argv.slice(2), disableAutoUpdater: process.env.DISABLE_AUTOUPDATER, stdin }) + '\\n');`
    : ''
}
const delay = ${opts.delayMs ?? 0};
setTimeout(() => {
  ${opts.stderr ? `process.stderr.write(${JSON.stringify(opts.stderr)});` : ''}
  ${opts.response !== undefined ? `process.stdout.write(JSON.stringify(${JSON.stringify(opts.response)}) + '\\n');` : ''}
  process.exit(${opts.exitCode ?? 0});
}, delay);
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function controlResponse(models: unknown[], requestId = 'bridge-models') {
  return {
    type: 'control_response',
    response: {
      request_id: requestId,
      response: { models },
    },
  };
}

describe('parseClaudeInitializeResponse', () => {
  it('按 value 去重而不按 displayName 去重，提取 defaultModel 并过滤 disabled 与非法 id', () => {
    const stdout = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify(
        controlResponse([
          {
            value: 'default',
            resolvedModel: 'group/smart-split[1m]',
            displayName: 'Default (recommended)',
          },
          {
            value: 'opus',
            resolvedModel: 'group/smart-split[1m]',
            displayName: 'group/smart-split',
            supportedEffortLevels: ['max', 'low', 'high', 'invalid'],
          },
          {
            value: 'fable',
            resolvedModel: 'group/smart-split[1m]',
            displayName: 'group/smart-split',
            supportedEffortLevels: ['medium', 'high'],
          },
          {
            value: 'sonnet',
            resolvedModel: 'group/smart-split[1m]',
            displayName: 'group/smart-split',
          },
          {
            value: 'sonnet',
            resolvedModel: 'duplicate-ignored',
            displayName: 'Duplicate',
          },
          {
            value: 'haiku',
            resolvedModel: 'bailian/qwen3.7-plus',
            displayName: 'Sonnet 5.6',
            disabled: true,
          },
          {
            value: '--bad-flag',
            displayName: 'Bad Flag',
          },
          {
            value: 'bailian/qwen3.7-plus[1m]',
            resolvedModel: 'bailian/qwen3.7-plus[1m]',
            displayName: 'bailian/qwen3.7-plus[1m]',
          },
        ]),
      ),
    ].join('\n');

    const parsed = parseClaudeInitializeResponse(stdout);
    expect(parsed).toEqual({
      defaultModel: 'group/smart-split[1m]',
      models: [
        {
          value: 'opus',
          resolvedModel: 'group/smart-split[1m]',
          displayName: 'group/smart-split',
          supportedEffortLevels: ['low', 'high', 'max'],
        },
        {
          value: 'fable',
          resolvedModel: 'group/smart-split[1m]',
          displayName: 'group/smart-split',
          supportedEffortLevels: ['medium', 'high'],
        },
        {
          value: 'sonnet',
          resolvedModel: 'group/smart-split[1m]',
          displayName: 'group/smart-split',
        },
        {
          value: 'bailian/qwen3.7-plus[1m]',
          resolvedModel: 'bailian/qwen3.7-plus[1m]',
          displayName: 'bailian/qwen3.7-plus[1m]',
        },
      ],
    });
  });
});

describe('formatClaudeDynamicModelLabel', () => {
  it('官方版本名直接保留，第三方别名映射保留别名语义前缀', () => {
    expect(
      formatClaudeDynamicModelLabel({
        value: 'sonnet',
        displayName: 'Sonnet 5.6',
        resolvedModel: 'claude-sonnet-5-6',
      }),
    ).toBe('Sonnet 5.6');
    expect(
      formatClaudeDynamicModelLabel({
        value: 'sonnet',
        displayName: 'group/smart-split',
        resolvedModel: 'group/smart-split[1m]',
      }),
    ).toBe('Sonnet · group/smart-split');
    expect(
      formatClaudeDynamicModelLabel({
        value: 'opus',
        resolvedModel: 'group/smart-split[1m]',
      }),
    ).toBe('Opus · group/smart-split[1m]');
  });
});

describe('readClaudeModelPicker', () => {
  it('支持 modelPicker.options 去重、replaceBuiltInOptions 以及 managed 覆盖 user', () => {
    const dir = makeDir();
    const userSettings = join(dir, 'user-settings.json');
    const managedSettings = join(dir, 'managed-settings.json');

    writeFileSync(
      userSettings,
      JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [
            { value: 'custom/a', label: 'Model A', description: 'fast' },
            { value: 'custom/a', label: 'Duplicate A' },
            'custom/b',
          ],
        },
      }),
    );

    const fromUser = readClaudeModelPicker({ settingsPath: userSettings });
    expect(fromUser).toEqual({
      replaceBuiltInOptions: true,
      options: [
        { value: 'custom/a', label: 'Model A', description: 'fast' },
        { value: 'custom/b', label: 'custom/b' },
      ],
    });

    // managed 层覆盖 user 层
    writeFileSync(
      managedSettings,
      JSON.stringify({
        modelPicker: {
          replaceBuiltInOptions: false,
          options: [{ value: 'org/managed', label: 'Org Model' }],
        },
      }),
    );
    const fromManaged = readClaudeModelPicker({
      settingsPath: userSettings,
      managedSettingsPath: managedSettings,
    });
    expect(fromManaged).toEqual({
      replaceBuiltInOptions: false,
      options: [{ value: 'org/managed', label: 'Org Model' }],
    });
  });

  it('replaceBuiltInOptions=true 且有有效条目时只展示跟随默认与 picker 选项，同时保留已选偏好', () => {
    const dir = makeDir();
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: 'opus',
        modelPicker: {
          replaceBuiltInOptions: true,
          options: [{ value: 'custom/only-one', label: 'Only One' }],
        },
      }),
    );

    const options = resolveAvailableModels('claude', {
      settingsPath,
      env: {},
      selectedModel: 'legacy/kept',
    });
    expect(options.map((o) => o.value)).toEqual([DEFAULT_MODEL, 'custom/only-one', 'legacy/kept']);
  });

  it('replaceBuiltInOptions=true 但 options 为空时安全降级回内置与静态映射', () => {
    const dir = makeDir();
    const settingsPath = join(dir, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        modelPicker: { replaceBuiltInOptions: true, options: [] },
      }),
    );

    const options = resolveAvailableModels('claude', { settingsPath, env: {} });
    expect(options.map((o) => o.value)).toContain('claude-opus-4-8');
  });
});

describe('probeClaudeInitializeModels 与 SWR 缓存', () => {
  it('使用安全隔离参数与 DISABLE_AUTOUPDATER=1 探测 initialize 握手', async () => {
    const dir = makeDir();
    const recordPath = join(dir, 'calls.jsonl');
    const fakeClaude = makeFakeClaude(dir, {
      recordPath,
      response: controlResponse([
        { value: 'default', resolvedModel: 'group/smart-split[1m]' },
        { value: 'opus', displayName: 'group/smart-split', resolvedModel: 'group/smart-split[1m]' },
      ]),
    });

    const result = await probeClaudeInitializeModels({ binaryPath: fakeClaude, env: {} });
    expect(result.defaultModel).toBe('group/smart-split[1m]');
    expect(result.models).toHaveLength(1);

    const recorded = JSON.parse(readFileSync(recordPath, 'utf8').trim()) as {
      argv: string[];
      disableAutoUpdater: string;
      stdin: string;
    };
    expect(recorded.disableAutoUpdater).toBe('1');
    expect(recorded.argv).toContain('--no-session-persistence');
    expect(recorded.argv).toContain('--strict-mcp-config');
    const settingsIdx = recorded.argv.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const settingsJson = JSON.parse(recorded.argv[settingsIdx + 1]!);
    expect(settingsJson).toEqual({
      disableAllHooks: true,
      apiKeyHelper: '',
      awsAuthRefresh: '',
      awsCredentialExport: '',
      gcpAuthRefresh: '',
      otelHeadersHelper: '',
    });
    expect(JSON.parse(recorded.stdin.trim())).toEqual({
      type: 'control_request',
      request_id: 'bridge-models',
      request: { subtype: 'initialize' },
    });
  });

  it('命中磁盘缓存、CC Switch 改 settings.json mtime 后立即失效，并支持动态努力度', async () => {
    const dir = makeDir();
    const settingsPath = join(dir, 'settings.json');
    const cachePath = join(dir, 'cache', 'claude-models.json');
    mkdirSync(join(dir, 'cache'), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ model: 'opus', env: { ANTHROPIC_MODEL: 'wrong/static' } }));

    const fakeClaude = makeFakeClaude(dir, {
      response: controlResponse([
        { value: 'default', resolvedModel: 'group/smart-split[1m]' },
        {
          value: 'opus',
          displayName: 'group/smart-split',
          resolvedModel: 'group/smart-split[1m]',
          supportedEffortLevels: ['low', 'high'],
        },
        {
          value: 'fable',
          displayName: 'group/smart-split',
          resolvedModel: 'group/smart-split[1m]',
        },
      ]),
    });

    const t0 = 1_700_000_000_000;
    const opts = { binaryPath: fakeClaude, settingsPath, cachePath, env: {}, now: t0 };
    const warmed = await warmClaudeCatalog(opts);
    expect(warmed.fromCache).toBe(true);
    expect(warmed.defaultModel).toBe('group/smart-split[1m]');

    // 同步读取直接命中，且 resolveAvailableModels 优先动态 defaultModel 和动态模型
    const models = resolveAvailableModels('claude', {
      claude: { ...opts, now: t0 + 1000 },
      settingsPath,
      env: {},
    });
    expect(models[0]).toEqual({ value: DEFAULT_MODEL, label: '跟随默认（group/smart-split[1m]）' });
    expect(models.map((m) => m.value)).toEqual([DEFAULT_MODEL, 'opus', 'fable', 'wrong/static']);
    expect(models[1]?.label).toBe('Opus · group/smart-split');
    expect(models[2]?.label).toBe('Fable · group/smart-split');

    // 动态努力度过滤 & 保留已选偏好
    expect(resolveReasoningLevels('claude', { claude: { ...opts, now: t0 + 1000 }, settingsPath, env: {} }).map((l) => l.value))
      .toEqual([DEFAULT_MODEL, 'low', 'high']);
    expect(resolveEffortForModel('claude', { claude: { ...opts, now: t0 + 1000 }, settingsPath, env: {} }, 'opus', 'max'))
      .toBeUndefined();
    expect(resolveEffortForModel('claude', { claude: { ...opts, now: t0 + 1000 }, settingsPath, env: {} }, 'opus', 'high'))
      .toBe('high');

    // 过期后 SWR 仍先返回旧目录（不闪空）
    const stale = discoverClaudeCatalog({ ...opts, now: t0 + CLAUDE_CATALOG_TTL_MS + 1000 });
    expect(stale.fromCache).toBe(true);
    expect(stale.models).toHaveLength(2);

    // 模拟 CC Switch 切换供应商修改 settings.json 的 mtime/内容 -> 旧缓存立即失效
    writeFileSync(settingsPath, JSON.stringify({ model: 'other/provider-model', env: { ANTHROPIC_MODEL: 'other/provider-model' } }));
    const futureDate = new Date(Date.now() + 10_000);
    utimesSync(settingsPath, futureDate, futureDate);
    const afterSwitch = discoverClaudeCatalog({ ...opts, now: t0 + 2000 });
    expect(afterSwitch.fromCache).toBe(false);
    expect(afterSwitch.models).toEqual([]);
  });

  it('探测超时或失败时写入 5 分钟退避且不重复拉起进程，静态回退正常生效', async () => {
    const dir = makeDir();
    const settingsPath = join(dir, 'settings.json');
    const cachePath = join(dir, 'claude-models.json');
    const recordPath = join(dir, 'fail-calls.jsonl');
    writeFileSync(settingsPath, JSON.stringify({ model: 'fallback/model' }));

    const slowClaude = makeFakeClaude(dir, {
      recordPath,
      delayMs: 500,
      exitCode: 1,
      stderr: 'unsupported flag',
    });

    const t0 = 1_700_000_000_000;
    const first = await warmClaudeCatalog({
      binaryPath: slowClaude,
      settingsPath,
      cachePath,
      env: {},
      timeoutMs: 120,
      now: t0,
    });
    expect(first.fromCache).toBe(false);

    // 退避窗口内不再 spawn
    const second = await warmClaudeCatalog({
      binaryPath: slowClaude,
      settingsPath,
      cachePath,
      env: {},
      timeoutMs: 120,
      now: t0 + CLAUDE_CATALOG_FAILURE_BACKOFF_MS - 1_000,
    });
    expect(second.fromCache).toBe(false);
    expect(readFileSync(recordPath, 'utf8').trim().split('\n')).toHaveLength(1);

    // 静态回退仍能给出 fallback/model
    const options = resolveAvailableModels('claude', {
      claude: { binaryPath: slowClaude, settingsPath, cachePath, env: {}, now: t0 + 1_000 },
      settingsPath,
      env: {},
    });
    expect(options[0]).toEqual({ value: DEFAULT_MODEL, label: '跟随默认（fallback/model）' });
  });
});
