import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseAgyModelsOutput,
  resetAntigravityCatalogCache,
  resolveAntigravityEffortForModel,
  resolveAntigravityModelForRun,
  resolveAntigravityModels,
  resolveAntigravityReasoningLevels,
} from '../../../src/agent/antigravity-catalog';
import { DEFAULT_MODEL } from '../../../src/agent/models';
import { writeFileSync } from 'node:fs';

const tempDirs: string[] = [];

function makeCache(models: unknown[], fetchedAt = Date.now()): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-catalog-test-'));
  tempDirs.push(dir);
  const path = join(dir, 'cache.json');
  writeFileSync(path, JSON.stringify({ version: 1, fetchedAt, models }));
  return path;
}

afterEach(() => {
  resetAntigravityCatalogCache();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('parseAgyModelsOutput', () => {
  it('folds effort suffixes into model families and skips noise lines', () => {
    const sample = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini Neon (High)',
      'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
      'gemini-4-neon-medium\tGemini Neon (Medium)',
      'gemini-4-neon-low\tGemini Neon (Low)',
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
      'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    ].join('\n');

    expect(parseAgyModelsOutput(sample)).toEqual([
      { slug: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { slug: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
      { slug: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['low', 'high'] },
    ]);
  });
});

describe('antigravity catalog resolution', () => {
  const cachedModels = [
    { slug: 'gemini-4-neon', label: 'Gemini Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { slug: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [] },
  ];

  it('builds model and reasoning-effort options from cache and preserves selected values', () => {
    const cachePath = makeCache(cachedModels);
    const models = resolveAntigravityModels({ cachePath, env: {} }, 'legacy-model');
    expect(models.map((m) => m.value)).toEqual([
      DEFAULT_MODEL,
      'gemini-4-neon',
      'gemini-pro-orchestrator-neon',
      'legacy-model',
    ]);

    const efforts = resolveAntigravityReasoningLevels({ cachePath, env: {} });
    expect(efforts.map((e) => e.value)).toEqual([DEFAULT_MODEL, 'low', 'medium', 'high', 'xhigh']);
  });

  it('drops thought_level for Orchestrator models with no efforts', () => {
    const cachePath = makeCache(cachedModels);
    expect(
      resolveAntigravityEffortForModel({ cachePath, env: {} }, 'gemini-pro-orchestrator-neon', 'high'),
    ).toBeUndefined();
    expect(
      resolveAntigravityEffortForModel({ cachePath, env: {} }, 'gemini-4-neon', 'xhigh'),
    ).toBe('xhigh');
    expect(
      resolveAntigravityEffortForModel({ cachePath, env: {} }, 'gemini-4-neon', 'max'),
    ).toBeUndefined();
  });

  it('falls back to follow-default when default model is missing from account catalog', () => {
    const cachePath = makeCache([
      { slug: 'gemini-4-hydrogen', label: 'Gemini Hydrogen', efforts: ['low', 'high'] },
    ]);
    expect(
      resolveAntigravityModelForRun({ cachePath, env: {} }, 'gemini-pro-orchestrator-neon'),
    ).toEqual({ model: undefined, dropped: 'gemini-pro-orchestrator-neon' });
    expect(
      resolveAntigravityModelForRun({ cachePath, env: {} }, 'gemini-4-hydrogen'),
    ).toEqual({ model: 'gemini-4-hydrogen' });
  });
});
