import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverClaudeMappedModels, resolveAvailableModels } from '../../../src/agent/claude-models';
import { DEFAULT_MODEL } from '../../../src/agent/models';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSettings(data: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'claude-models-'));
  dirs.push(dir);
  const path = join(dir, 'settings.json');
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  return path;
}

describe('discoverClaudeMappedModels', () => {
  it('discovers CC Switch / Magpie mapped tiers, default model, capabilities, and availableModels in order', () => {
    const settingsPath = writeSettings({
      model: 'group/smart-split[1m]',
      availableModels: ['custom/model-a', 'volcengine/deepseek-v4.1-flash-1214'],
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'secret-should-never-appear',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'group/smart-split:max[1m]',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'group/smart-split:high[1m]',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'group/smart-split:low[1m]',
        ANTHROPIC_SMALL_FAST_MODEL: 'group/smart-split:low[1m]',
        CLAUDE_CODE_MODEL_CAPABILITIES:
          'group/smart-split=effort,max_effort;volcengine/deepseek-v4.1-flash-1214=effort',
      },
    });

    const discovered = discoverClaudeMappedModels({ settingsPath, env: {} });
    expect(discovered.defaultModel).toBe('group/smart-split[1m]');
    expect(discovered.models).toEqual([
      { value: 'group/smart-split:max[1m]', label: 'Opus 映射 · group/smart-split:max[1m]' },
      { value: 'group/smart-split:high[1m]', label: 'Sonnet 映射 · group/smart-split:high[1m]' },
      { value: 'group/smart-split:low[1m]', label: 'Haiku/Fast 映射 · group/smart-split:low[1m]' },
      { value: 'group/smart-split[1m]', label: '当前默认 · group/smart-split[1m]' },
      { value: 'group/smart-split', label: 'group/smart-split' },
      { value: 'volcengine/deepseek-v4.1-flash-1214', label: 'volcengine/deepseek-v4.1-flash-1214' },
      { value: 'custom/model-a', label: 'custom/model-a' },
    ]);
    expect(JSON.stringify(discovered)).not.toContain('secret-should-never-appear');
  });

  it('prefers process env overrides over settings.json and filters unsafe flag-like strings', () => {
    const settingsPath = writeSettings({
      model: 'settings/default',
      env: {
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'settings/opus',
        ANTHROPIC_DEFAULT_SONNET_MODEL: '--permission-mode bypassPermissions',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'bad model=effort;-flag=effort;good/model=effort',
      },
    });

    const discovered = discoverClaudeMappedModels({
      settingsPath,
      env: {
        ANTHROPIC_MODEL: 'env/override-default',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'env/opus',
      },
    });

    expect(discovered.defaultModel).toBe('env/override-default');
    expect(discovered.models.map((m) => m.value)).toEqual([
      'env/opus',
      'env/override-default',
      'good/model',
    ]);
  });

  it('fails open when settings.json is missing or invalid JSON', () => {
    const badPath = writeSettings('{not-json');
    expect(discoverClaudeMappedModels({ settingsPath: badPath, env: {} })).toEqual({
      defaultModel: undefined,
      models: [],
    });
    expect(discoverClaudeMappedModels({ settingsPath: '/nonexistent/settings.json', env: {} })).toEqual({
      defaultModel: undefined,
      models: [],
    });
  });
});

describe('resolveAvailableModels', () => {
  it('places discovered Claude mapped models ahead of built-in models and annotates the default option', () => {
    const settingsPath = writeSettings({
      model: 'group/smart-split[1m]',
      env: {
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'group/smart-split:max[1m]',
      },
    });

    const options = resolveAvailableModels('claude', { settingsPath, env: {} });
    expect(options[0]).toEqual({
      value: DEFAULT_MODEL,
      label: '跟随默认（group/smart-split[1m]）',
    });
    expect(options[1]?.value).toBe('group/smart-split:max[1m]');
    expect(options[2]?.value).toBe('group/smart-split[1m]');
    // Built-in options remain available after discovered mapped models.
    expect(options.map((m) => m.value)).toContain('claude-opus-4-8');
  });

  it('falls back to the static Codex catalog when no local cache exists', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'codex-home-'));
    dirs.push(codexHome);
    const options = resolveAvailableModels('codex', {
      settingsPath: '/nonexistent/settings.json',
      env: {},
      codex: { codexHome },
    });
    expect(options[0]?.value).toBe(DEFAULT_MODEL);
    expect(options.map((m) => m.value)).toContain('gpt-6.1-sol');
  });
});
