import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CommandCatalogService,
  parseClaudeCommandEntries,
} from '../../../src/agent/command-catalog';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'cmd-catalog-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(dir: string, skillDirName: string, frontmatter: string, body = 'Skill body'): string {
  const target = join(dir, skillDirName);
  mkdirSync(target, { recursive: true });
  const filePath = join(target, 'SKILL.md');
  writeFileSync(filePath, `---\n${frontmatter}\n---\n${body}\n`, 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('command-catalog', () => {
  it('classifies Claude initialize commands into repo, user, plugin, and cli-builtin sources', () => {
    const entries = parseClaudeCommandEntries([
      { name: 'deploy-bridge', description: 'Deploy bridge (project)' },
      { name: 'retro', description: 'Weekly retro (user)' },
      { name: 'openviking-memory:ov', description: '(openviking-memory) Memory status' },
      { name: 'compact', description: 'Compact conversation history' },
    ]);

    expect(entries).toEqual([
      {
        name: 'deploy-bridge',
        description: 'Deploy bridge',
        source: 'repo',
        enabled: true,
      },
      {
        name: 'retro',
        description: 'Weekly retro',
        source: 'user',
        enabled: true,
      },
      {
        name: 'openviking-memory:ov',
        description: 'Memory status',
        source: 'plugin',
        enabled: true,
      },
      {
        name: 'compact',
        description: 'Compact conversation history',
        source: 'cli-builtin',
        enabled: true,
      },
    ]);
  });

  it('probes Claude initialize commands via mock binary and supports rescan on cache miss', async () => {
    const dir = makeTempDir('claude-cat-');
    const stateFile = join(dir, 'state.txt');
    writeFileSync(stateFile, 'v1', 'utf8');
    const bin = join(dir, 'mock-claude');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const state = fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
const commands = state === 'v1'
  ? [{ name: 'retro', description: 'Retro (user)' }]
  : [{ name: 'retro', description: 'Retro (user)' }, { name: 'new-skill', description: 'New (project)' }];
process.stdin.resume();
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({
    type: 'control_response',
    response: { request_id: 'bridge-models', response: { models: [], commands } }
  }) + '\\n');
});
`,
      'utf8',
    );
    chmodSync(bin, 0o755);

    const catalog = new CommandCatalogService({ claudeBinary: bin });
    const hit = await catalog.resolveCommand({
      agentKind: 'claude',
      cwd: dir,
      commandName: 'Retro',
    });
    expect(hit).toEqual({
      status: 'found',
      canonicalName: 'retro',
      entry: { name: 'retro', description: 'Retro', source: 'user', enabled: true },
    });

    // Newly added skill triggers one forceReload rescan on miss.
    writeFileSync(stateFile, 'v2', 'utf8');
    const rescanned = await catalog.resolveCommand({
      agentKind: 'claude',
      cwd: dir,
      commandName: 'new-skill',
    });
    expect(rescanned).toEqual({
      status: 'found',
      canonicalName: 'new-skill',
      entry: { name: 'new-skill', description: 'New', source: 'repo', enabled: true },
    });

    const missing = await catalog.resolveCommand({
      agentKind: 'claude',
      cwd: dir,
      commandName: 'does-not-exist',
    });
    expect(missing).toEqual({ status: 'unknown' });
  });

  it('scans Antigravity local skill directories with symlink + DMI support, deduplicates by priority, and overlays runtime updates', async () => {
    const cwd = makeTempDir('agy-cwd-');
    const home = makeTempDir('agy-home-');
    const dataDir = makeTempDir('agy-data-');
    const externalSkill = makeTempDir('agy-ext-');

    writeSkill(join(cwd, '.agents/skills'), 'shared-skill', 'name: shared-skill\ndescription: Repo version\ndisable-model-invocation: true');
    writeSkill(join(cwd, '.gemini/skills'), 'gemini-local', 'name: gemini-local\ndescription: Gemini local');
    writeSkill(join(home, '.gemini/config/skills'), 'shared-skill', 'name: shared-skill\ndescription: User version');
    writeSkill(externalSkill, 'linked-skill', 'name: linked-skill\ndescription: Linked skill');
    symlinkSync(join(externalSkill, 'linked-skill'), join(home, '.gemini/config/skills', 'linked-skill'));
    writeSkill(join(dataDir, 'builtin/skills'), 'agy-builtin', 'name: agy-builtin\ndescription: Builtin skill');
    writeSkill(join(home, '.gemini/config/plugins/hud/skills'), 'hud', 'name: hud\ndescription: HUD plugin');
    writeSkill(join(home, '.gemini/config/plugins/nested/sub/skills'), 'nested-hud', 'name: nested-hud\ndescription: Nested plugin');

    const catalog = new CommandCatalogService({
      homeDir: home,
      antigravityDataDirs: [dataDir],
    });
    const snap = await catalog.listCommands({ agentKind: 'antigravity', cwd });
    expect(snap.ok).toBe(true);
    const byName = new Map(snap.commands.map((c) => [c.name, c]));
    expect(byName.get('shared-skill')).toMatchObject({ source: 'repo', description: 'Repo version' });
    expect(byName.get('gemini-local')).toMatchObject({ source: 'repo', description: 'Gemini local' });
    expect(byName.get('linked-skill')).toMatchObject({ source: 'user', description: 'Linked skill' });
    expect(byName.get('hud')).toMatchObject({ source: 'plugin', description: 'HUD plugin' });
    expect(byName.get('nested-hud')).toMatchObject({ source: 'plugin', description: 'Nested plugin' });
    expect(byName.get('agy-builtin')).toMatchObject({ source: 'system', description: 'Builtin skill' });
    expect(byName.get('compact')).toMatchObject({ source: 'cli-builtin' });
    expect(byName.get('plan')).toMatchObject({ source: 'cli-builtin' });

    // Runtime available_commands_update calibrates cache for cwd.
    catalog.recordAntigravityRuntimeCommands(cwd, [
      { name: 'live-runtime-cmd', description: 'From ACP' },
      { name: 'goal', description: 'Goal builtin' },
    ]);
    const live = await catalog.resolveCommand({
      agentKind: 'antigravity',
      cwd,
      commandName: 'live-runtime-cmd',
    });
    expect(live).toEqual({
      status: 'found',
      canonicalName: 'live-runtime-cmd',
      entry: { name: 'live-runtime-cmd', description: 'From ACP', source: 'cli-builtin', enabled: true },
    });

    // Miss triggers forceReload merge without overwriting the cached ACP calibration set.
    writeSkill(join(cwd, '.agents/skills'), 'late-skill', 'name: late-skill\ndescription: Added later');
    expect(await catalog.resolveCommand({ agentKind: 'antigravity', cwd, commandName: 'late-skill' })).toMatchObject({
      status: 'found',
      canonicalName: 'late-skill',
    });
    const afterMiss = await catalog.listCommands({ agentKind: 'antigravity', cwd });
    expect(afterMiss.commands.map((c) => c.name)).toContain('live-runtime-cmd');
    expect(afterMiss.commands.map((c) => c.name)).not.toContain('late-skill');
  });

  it('serves stale cache immediately after TTL expiry while refreshing in background (SWR)', async () => {
    const dir = makeTempDir('claude-swr-');
    const stateFile = join(dir, 'state.txt');
    writeFileSync(stateFile, 'v1', 'utf8');
    const bin = join(dir, 'mock-claude');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const state = fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
const commands = state === 'v1'
  ? [{ name: 'old-cmd', description: 'Old (user)' }]
  : [{ name: 'fresh-cmd', description: 'Fresh (user)' }];
process.stdin.resume();
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({
    type: 'control_response',
    response: { request_id: 'bridge-models', response: { models: [], commands } }
  }) + '\\n');
});
`,
      'utf8',
    );
    chmodSync(bin, 0o755);

    let nowMs = 1_000;
    const catalog = new CommandCatalogService({ claudeBinary: bin, ttlMs: 100, now: () => nowMs });
    expect((await catalog.listCommands({ agentKind: 'claude', cwd: dir })).commands.map((c) => c.name)).toEqual(['old-cmd']);

    writeFileSync(stateFile, 'v2', 'utf8');
    nowMs = 2_000;
    // First read after TTL returns stale snapshot immediately.
    expect((await catalog.listCommands({ agentKind: 'claude', cwd: dir })).commands.map((c) => c.name)).toEqual(['old-cmd']);
    // Wait briefly for background refresh to complete.
    await new Promise((r) => setTimeout(r, 150));
    expect((await catalog.listCommands({ agentKind: 'claude', cwd: dir })).commands.map((c) => c.name)).toEqual(['fresh-cmd']);
  });

  it('probes Codex skills/list, preserves disabled status, and returns unavailable on probe error', async () => {
    const dir = makeTempDir('codex-cat-');
    const bin = join(dir, 'mock-codex');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    return;
  }
  if (msg.method === 'skills/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [{
          cwd: msg.params.cwds[0],
          skills: [
            { name: 'retro', description: 'Weekly retro', path: '/repo/.agents/skills/retro/SKILL.md', scope: 'repo', enabled: true },
            { name: 'muted', description: 'Disabled skill', path: '/repo/.agents/skills/muted/SKILL.md', scope: 'user', enabled: false },
          ],
          errors: [],
        }],
      },
    }) + '\\n');
  }
});
`,
      'utf8',
    );
    chmodSync(bin, 0o755);

    const catalog = new CommandCatalogService({ codexBinary: bin });
    const enabled = await catalog.resolveCommand({
      agentKind: 'codex',
      cwd: dir,
      commandName: 'Retro',
    });
    expect(enabled).toEqual({
      status: 'found',
      canonicalName: 'retro',
      entry: {
        name: 'retro',
        description: 'Weekly retro',
        source: 'repo',
        path: '/repo/.agents/skills/retro/SKILL.md',
        enabled: true,
      },
    });

    const disabled = await catalog.resolveCommand({
      agentKind: 'codex',
      cwd: dir,
      commandName: 'muted',
    });
    expect(disabled).toEqual({
      status: 'disabled',
      canonicalName: 'muted',
      entry: {
        name: 'muted',
        description: 'Disabled skill',
        source: 'user',
        path: '/repo/.agents/skills/muted/SKILL.md',
        enabled: false,
      },
    });

    const brokenCatalog = new CommandCatalogService({
      codexBinary: join(dir, 'nonexistent-codex'),
    });
    const degraded = await brokenCatalog.resolveCommand({
      agentKind: 'codex',
      cwd: dir,
      commandName: 'retro',
    });
    expect(degraded.status).toBe('unavailable');
  });
});
