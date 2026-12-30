import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderCard } from '../../../src/card/run-renderer';
import { initialState, type RunState } from '../../../src/card/run-state';
import {
  captureGitWorkspaceSnapshot,
  diffGitWorkspaceSnapshot,
  mergeWrittenFiles,
} from '../../../src/workspace/git-change-tracker';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'git-change-tracker-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initGitRepo(withInitialCommit = true): string {
  const dir = makeTempDir();
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  if (withInitialCommit) {
    writeFileSync(join(dir, 'final.md'), 'before\n', 'utf8');
    writeFileSync(join(dir, 'old.txt'), 'v1\n', 'utf8');
    git(dir, ['add', 'final.md', 'old.txt']);
    git(dir, ['commit', '-m', 'init']);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('git-change-tracker', () => {
  it('returns undefined for non-git directories', async () => {
    const dir = makeTempDir('non-git-');
    expect(await captureGitWorkspaceSnapshot(dir)).toBeUndefined();
  });

  it('captures both patch file and git-applied file and renders them in card with showToolDetails on/off', async () => {
    const repo = initGitRepo(true);
    const before = await captureGitWorkspaceSnapshot(repo);
    expect(before).toBeDefined();

    // Create a valid unified diff patch and apply it via `git apply`.
    mkdirSync(join(repo, 'drafts'), { recursive: true });
    const patchPath = join(repo, 'drafts', 'change.patch');
    writeFileSync(join(repo, 'final.md'), 'after\n', 'utf8');
    const patch = git(repo, ['diff', 'final.md']);
    writeFileSync(join(repo, 'final.md'), 'before\n', 'utf8');
    writeFileSync(patchPath, patch, 'utf8');
    git(repo, ['apply', 'drafts/change.patch']);

    const gitFiles = await diffGitWorkspaceSnapshot(before!);
    expect(gitFiles).toEqual([
      join(repo, 'drafts', 'change.patch'),
      join(repo, 'final.md'),
    ]);

    const merged = mergeWrittenFiles(['drafts/change.patch'], gitFiles, repo);
    expect(merged).toEqual(['drafts/change.patch', 'final.md']);

    const doneState: RunState = {
      ...initialState,
      terminal: 'done',
      footer: null,
      blocks: [{ kind: 'text', content: '已更新正式文件 final.md。', streaming: false }],
    };

    for (const showToolDetails of [true, false]) {
      const cardJson = JSON.stringify(
        renderCard(doneState, {
          agentName: 'Codex',
          workspaceName: 'repo',
          cwd: repo,
          writtenFiles: merged,
          showToolDetails,
        }),
      );
      expect(cardJson).toContain('2 个文件');
      expect(cardJson).toContain('**写入文件清单**（2 个文件）');
      expect(cardJson).toContain('drafts/change.patch');
      expect(cardJson).toContain('final.md');
    }
  });

  it('excludes pre-existing dirty files unless modified again, and returns empty on read-only runs', async () => {
    const repo = initGitRepo(true);
    writeFileSync(join(repo, 'old.txt'), 'pre-dirty\n', 'utf8');
    writeFileSync(join(repo, 'untouched-untracked.md'), 'existing\n', 'utf8');

    const before = await captureGitWorkspaceSnapshot(repo);
    expect(before).toBeDefined();

    // Read-only run.
    expect(await diffGitWorkspaceSnapshot(before!)).toEqual([]);

    // Modify pre-dirty file again during the run.
    writeFileSync(join(repo, 'old.txt'), 'modified-during-run\n', 'utf8');
    expect(await diffGitWorkspaceSnapshot(before!)).toEqual([join(repo, 'old.txt')]);
  });

  it('captures files committed during the run for both existing repos and initial root commits', async () => {
    // Existing repo commit.
    const repo = initGitRepo(true);
    const before = await captureGitWorkspaceSnapshot(repo);
    expect(before).toBeDefined();

    writeFileSync(join(repo, 'committed.ts'), 'export const ok = true;\n', 'utf8');
    git(repo, ['add', 'committed.ts']);
    git(repo, ['commit', '-m', 'add committed.ts']);

    expect(await diffGitWorkspaceSnapshot(before!)).toEqual([join(repo, 'committed.ts')]);

    // Empty repo root commit.
    const emptyRepo = initGitRepo(false);
    const beforeEmpty = await captureGitWorkspaceSnapshot(emptyRepo);
    expect(beforeEmpty).toBeDefined();
    expect(beforeEmpty?.head).toBeUndefined();

    writeFileSync(join(emptyRepo, 'first.md'), '# hello\n', 'utf8');
    git(emptyRepo, ['add', 'first.md']);
    git(emptyRepo, ['commit', '-m', 'root commit']);

    expect(await diffGitWorkspaceSnapshot(beforeEmpty!)).toEqual([join(emptyRepo, 'first.md')]);
  });

  it('excludes deletions, tracks renames by new path, and preserves unicode/space paths', async () => {
    const repo = initGitRepo(true);
    writeFileSync(join(repo, 'delete-me.txt'), 'bye\n', 'utf8');
    writeFileSync(join(repo, 'rename-src.txt'), 'move\n', 'utf8');
    git(repo, ['add', 'delete-me.txt', 'rename-src.txt']);
    git(repo, ['commit', '-m', 'prepare']);

    const before = await captureGitWorkspaceSnapshot(repo);
    expect(before).toBeDefined();

    git(repo, ['rm', 'delete-me.txt']);
    git(repo, ['mv', 'rename-src.txt', 'rename-dst.txt']);
    mkdirSync(join(repo, '文档 目录'), { recursive: true });
    writeFileSync(join(repo, '文档 目录', '说明 文件.md'), '内容\n', 'utf8');

    const files = await diffGitWorkspaceSnapshot(before!);
    expect(files).toEqual([
      join(repo, 'rename-dst.txt'),
      join(repo, '文档 目录', '说明 文件.md'),
    ].sort((a, b) => a.localeCompare(b)));
  });

  it('deduplicates absolute tool paths against git diff paths', () => {
    const cwd = makeTempDir('dedup-');
    const absA = join(cwd, 'src', 'a.ts');
    const absB = join(cwd, 'src', 'b.ts');
    expect(mergeWrittenFiles([absA], [absA, absB], cwd)).toEqual([absA, 'src/b.ts']);
  });
});
