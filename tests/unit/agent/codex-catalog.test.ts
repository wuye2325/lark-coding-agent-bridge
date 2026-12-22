import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  discoverCodexCatalog,
  resolveCodexEffortForModel,
  resolveCodexModels,
  resolveCodexReasoningLevels,
} from '../../../src/agent/codex-catalog';
import { DEFAULT_MODEL } from '../../../src/agent/models';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeCodexHome(files: {
  models?: unknown;
  configToml?: string;
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'codex-models-'));
  dirs.push(dir);
  if (files.models !== undefined) {
    writeFileSync(join(dir, 'models_cache.json'), JSON.stringify(files.models));
  }
  if (files.configToml !== undefined) {
    writeFileSync(join(dir, 'config.toml'), files.configToml);
  }
  return dir;
}

const CACHE = {
  models: [
    {
      slug: 'gpt-6-luna',
      display_name: 'GPT-6-Luna',
      visibility: 'list',
      priority: 9,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'max' },
      ],
    },
    {
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3-Astra',
      visibility: 'list',
      priority: 1,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'max' },
        { effort: 'ultra' },
        { effort: 'persistent' },
      ],
    },
    {
      slug: 'gpt-reserve',
      display_name: 'GPT-Reserve',
      visibility: 'hide',
      priority: 2,
      supported_reasoning_levels: [{ effort: 'low' }],
    },
  ],
};

describe('discoverCodexCatalog', () => {
  it('keeps only TUI-visible models, ordered by priority', () => {
    const codexHome = writeCodexHome({
      models: CACHE,
      configToml: 'model = "gpt-6-luna"\n',
    });
    const catalog = discoverCodexCatalog({ codexHome });
    expect(catalog.fromCache).toBe(true);
    expect(catalog.models.map((m) => m.slug)).toEqual(['gpt-6.3-astra', 'gpt-6-luna']);
    expect(catalog.defaultModel).toBe('gpt-6-luna');
  });

  it('reports fromCache=false when the cache file is missing', () => {
    const codexHome = writeCodexHome({});
    expect(discoverCodexCatalog({ codexHome }).fromCache).toBe(false);
  });

  it('reads only the top-level model from config.toml', () => {
    const codexHome = writeCodexHome({
      models: CACHE,
      configToml: '[profiles.foo]\nmodel = "gpt-6-luna"\n',
    });
    expect(discoverCodexCatalog({ codexHome }).defaultModel).toBeUndefined();
  });
});

describe('resolveCodexModels', () => {
  it('annotates the default sentinel with the codex config model', () => {
    const codexHome = writeCodexHome({
      models: CACHE,
      configToml: 'model = "gpt-6-luna"\n',
    });
    const options = resolveCodexModels({ codexHome });
    expect(options[0]).toEqual({
      value: DEFAULT_MODEL,
      label: '跟随默认（gpt-6-luna）',
    });
    expect(options.map((m) => m.value)).toEqual([
      DEFAULT_MODEL,
      'gpt-6.3-astra',
      'gpt-6-luna',
    ]);
  });

  it('retains a selected model that is no longer listed', () => {
    const codexHome = writeCodexHome({ models: CACHE });
    const options = resolveCodexModels({ codexHome }, 'gpt-5.6-sol');
    expect(options.at(-1)).toEqual({
      value: 'gpt-5.6-sol',
      label: '当前选择 · gpt-5.6-sol',
    });
  });

  it('falls back to the static list when no cache exists', () => {
    const codexHome = writeCodexHome({});
    const options = resolveCodexModels({ codexHome });
    expect(options[0]?.label).toBe('跟随默认（不指定）');
    expect(options.map((m) => m.value)).toContain('gpt-6.1-sol');
  });
});

describe('resolveCodexReasoningLevels', () => {
  it('unions levels and annotates partial / single-model support', () => {
    const codexHome = writeCodexHome({ models: CACHE });
    const levels = resolveCodexReasoningLevels({ codexHome });
    expect(levels.map((l) => l.value)).toEqual([
      DEFAULT_MODEL,
      'low',
      'medium',
      'max',
      'ultra',
      'persistent',
    ]);
    expect(levels.find((l) => l.value === 'low')?.label).toBe('低（low）');
    expect(levels.find((l) => l.value === 'ultra')?.label).toBe(
      '超强（ultra） — 仅 GPT-6.3-Astra 支持',
    );
    expect(levels.find((l) => l.value === 'persistent')?.label).toBe(
      '持久（persistent） — 仅 GPT-6.3-Astra 支持',
    );
  });

  it('returns the static levels when no cache exists', () => {
    const codexHome = writeCodexHome({});
    const levels = resolveCodexReasoningLevels({ codexHome });
    expect(levels.map((l) => l.value)).not.toContain('ultra');
  });

  it('retains a selected effort the catalog no longer advertises', () => {
    // The fixture omits xhigh entirely; a stored xhigh must survive.
    const codexHome = writeCodexHome({ models: CACHE });
    const levels = resolveCodexReasoningLevels({ codexHome }, 'xhigh');
    expect(levels.at(-1)).toEqual({
      value: 'xhigh',
      label: '当前选择 · 超高（xhigh）',
    });
  });

  it('retains a selected effort when the cache is missing', () => {
    const codexHome = writeCodexHome({});
    const levels = resolveCodexReasoningLevels({ codexHome }, 'persistent');
    expect(levels.map((l) => l.value)).toContain('persistent');
  });
});

describe('resolveCodexEffortForModel', () => {
  it('drops an effort the selected model does not support', () => {
    const codexHome = writeCodexHome({ models: CACHE });
    expect(resolveCodexEffortForModel({ codexHome }, 'gpt-6.3-astra', 'persistent')).toBe('persistent');
    expect(resolveCodexEffortForModel({ codexHome }, 'gpt-6-luna', 'persistent')).toBeUndefined();
    expect(resolveCodexEffortForModel({ codexHome }, 'gpt-6-luna', 'max')).toBe('max');
  });

  it('leaves unknown models untouched', () => {
    const codexHome = writeCodexHome({ models: CACHE });
    expect(resolveCodexEffortForModel({ codexHome }, 'gpt-5.6-sol', 'ultra')).toBe('ultra');
    expect(resolveCodexEffortForModel({ codexHome }, undefined, 'ultra')).toBe('ultra');
  });

  it('validates against the config.toml model when no --model is passed', () => {
    const codexHome = writeCodexHome({
      models: CACHE,
      configToml: 'model = "gpt-6-luna"\n',
    });
    expect(resolveCodexEffortForModel({ codexHome }, undefined, 'persistent')).toBeUndefined();
    expect(resolveCodexEffortForModel({ codexHome }, undefined, 'max')).toBe('max');
  });
});
