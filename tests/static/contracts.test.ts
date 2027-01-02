import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const DEFAULT_MAX_LINES = 500;

/**
 * Ratchet limits for legacy files that exceeded DEFAULT_MAX_LINES when the
 * guardrail was added (#39). Limits may only move down; delete an entry once
 * the file drops to <= DEFAULT_MAX_LINES.
 */
const LEGACY_LINE_LIMITS: Readonly<Record<string, number>> = {
  'src/bot/channel.ts': 3420,
  'src/commands/index.ts': 3006,
  'src/bot/slash-commands.ts': 1350,
  'src/card/run-renderer.ts': 1118,
  'src/agent/antigravity/acp-run.ts': 1106,
  'src/ui/api.ts': 820,
  'src/bot/comments.ts': 798,
  'src/core/logger.ts': 789,
  'src/agent/codex/app-server.ts': 767,
  'src/cli/preflight.ts': 763,
  'src/runtime/profile-runtime.ts': 741,
  'src/bot/cot.ts': 717,
  'src/agent/claude-catalog.ts': 691,
  'src/card/dispatcher.ts': 691,
  'src/runtime/run-executor.ts': 668,
  'src/agent/command-catalog.ts': 659,
  'src/card/config-card.ts': 652,
  'src/cli/commands/service.ts': 611,
  'src/config/profile-schema.ts': 592,
  'src/card/templates.ts': 546,
  'src/agent/antigravity/acp-protocol.ts': 532,
};

const collectTsFiles = (path: string): string[] => {
  const fullPath = join(root, path);
  if (!existsSync(fullPath)) return [];

  if (statSync(fullPath).isFile()) {
    return path.endsWith('.ts') || path.endsWith('.tsx') ? [path] : [];
  }

  return readdirSync(fullPath)
    .flatMap((entry) => collectTsFiles(join(path, entry)))
    .sort();
};

const countLines = (file: string): number => {
  const content = read(file);
  if (!content) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
};

describe('static architecture contracts', () => {
  it('does not route production runs by importing Codex internals in shared bot/card code', () => {
    const sharedFiles = [
      ...collectTsFiles('src/bot'),
      ...collectTsFiles('src/card'),
      'src/commands/index.ts',
    ];
    for (const file of sharedFiles) {
      expect(read(file), file).not.toMatch(/agent\/codex/);
    }
  });

  it('does not keep legacy open access semantics in config helpers', () => {
    const schema = read('src/config/schema.ts');
    expect(schema).not.toMatch(/legacy-open|access\.semantics/);

    const legacyOpenAccessPatterns = [
      /Empty\/undefined = allow everyone/,
      /Empty\/undefined =\s*\n\s*\* respond in all chats it's invited to\./,
      /Empty \/\s*\n\s*\* undefined = no admin restriction/,
      /Empty list = allow all/,
      /if \(!list \|\| list\.length === 0\) return true;/,
    ];
    for (const pattern of legacyOpenAccessPatterns) {
      expect(schema).not.toMatch(pattern);
    }
  });

  it('persists profile runtime state through atomic 0600 writes', () => {
    for (const file of ['src/session/store.ts', 'src/workspace/store.ts', 'src/card/callback-store.ts']) {
      const source = read(file);
      expect(source, file).toContain('writeFileAtomic');
      expect(source, file).toContain('mode: 0o600');
      expect(source, file).not.toMatch(/\bwriteFile\(/);
    }
  });

  it('enforces a ratchet limit on source file line counts (new files <= 500 lines)', () => {
    const srcFiles = collectTsFiles('src').map((file) => file.replace(/\\/g, '/'));
    const violations: string[] = [];

    for (const file of srcFiles) {
      const lines = countLines(file);
      const limit = LEGACY_LINE_LIMITS[file] ?? DEFAULT_MAX_LINES;
      if (lines > limit) {
        violations.push(`${file}: ${lines} lines exceeds limit ${limit}`);
      }
    }

    for (const [file, limit] of Object.entries(LEGACY_LINE_LIMITS)) {
      if (!existsSync(join(root, file))) {
        violations.push(`${file}: missing from disk; remove stale LEGACY_LINE_LIMITS entry`);
        continue;
      }
      const lines = countLines(file);
      if (lines <= DEFAULT_MAX_LINES) {
        violations.push(
          `${file}: ${lines} lines is now <= ${DEFAULT_MAX_LINES}; remove LEGACY_LINE_LIMITS entry (was ${limit})`,
        );
      }
    }

    expect(violations).toEqual([]);
  });
});
