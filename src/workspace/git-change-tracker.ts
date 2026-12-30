import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 3_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_TRACKED_DIRTY_ENTRIES = 5_000;
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;

export interface GitWorkspaceSnapshotEntry {
  status: string;
  fingerprint: string;
}

export interface GitWorkspaceSnapshot {
  repoRoot: string;
  head?: string;
  entries: Map<string, GitWorkspaceSnapshotEntry>;
}

async function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: 'utf8',
    });
    return stdout;
  } catch {
    return undefined;
  }
}

async function computeFingerprint(absPath: string): Promise<string> {
  let info;
  try {
    info = await lstat(absPath);
  } catch {
    return 'deleted';
  }
  if (info.isSymbolicLink()) {
    try {
      const target = await readlink(absPath);
      return `link:${target}`;
    } catch {
      return 'link:unknown';
    }
  }
  if (info.isDirectory()) return 'dir';
  if (info.isFile() && info.size <= MAX_HASH_FILE_BYTES) {
    try {
      const content = await readFile(absPath);
      return `sha256:${createHash('sha256').update(content).digest('hex')}`;
    } catch {
      return `stat:${info.size}:${info.mtimeMs}`;
    }
  }
  return `stat:${info.size}:${info.mtimeMs}`;
}

function parsePorcelainStatusZ(raw: string): Array<{ status: string; path: string }> | undefined {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const entries: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.length < 4 || token[2] !== ' ') continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    entries.push({ status, path: filePath });
    if (entries.length > MAX_TRACKED_DIRTY_ENTRIES) return undefined;
    // In porcelain v1 -z, R/C entries emit "XY new_path\0orig_path\0".
    if (status[0] === 'R' || status[0] === 'C') {
      i += 1;
    }
  }
  return entries;
}

function parseNameStatusZ(raw: string): string[] {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const newPath = tokens[i + 2];
      if (newPath) paths.push(newPath);
      i += 3;
      continue;
    }
    const filePath = tokens[i + 1];
    if (filePath && kind !== 'D') {
      paths.push(filePath);
    }
    i += 2;
  }
  return paths;
}

function isPureDeletionStatus(status: string): boolean {
  return status === 'D ' || status === ' D' || status === 'DD';
}

async function hasGitMarkerInAncestors(cwd: string): Promise<boolean> {
  if (process.env.GIT_DIR) return true;
  let current = resolve(cwd);
  for (;;) {
    try {
      await access(join(current, '.git'));
      return true;
    } catch {
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

export async function captureGitWorkspaceSnapshot(
  cwd: string,
): Promise<GitWorkspaceSnapshot | undefined> {
  if (!cwd) return undefined;
  if (!(await hasGitMarkerInAncestors(cwd))) return undefined;
  const rawRoot = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  const trimmedRoot = rawRoot?.trim();
  if (!trimmedRoot) return undefined;

  let repoRoot = resolve(trimmedRoot);
  try {
    repoRoot = await realpath(repoRoot);
  } catch {
    // Keep resolved path when realpath is unavailable.
  }

  const rawHead = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  const head = rawHead?.trim() || undefined;

  const rawStatus = await runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (rawStatus === undefined) return undefined;

  const parsed = parsePorcelainStatusZ(rawStatus);
  if (!parsed) return undefined;

  const entries = new Map<string, GitWorkspaceSnapshotEntry>();
  for (const item of parsed) {
    const absPath = resolve(repoRoot, item.path);
    const fingerprint = await computeFingerprint(absPath);
    entries.set(item.path, { status: item.status, fingerprint });
  }

  return {
    repoRoot,
    ...(head ? { head } : {}),
    entries,
  };
}

export async function diffGitWorkspaceSnapshot(
  before: GitWorkspaceSnapshot,
): Promise<string[]> {
  const after = await captureGitWorkspaceSnapshot(before.repoRoot);
  if (!after) return [];

  const changedRelPaths = new Set<string>();

  if (before.head && after.head && before.head !== after.head) {
    const rawDiff = await runGit(before.repoRoot, [
      'diff',
      '--name-status',
      '-z',
      before.head,
      after.head,
    ]);
    if (rawDiff) {
      for (const relPath of parseNameStatusZ(rawDiff)) {
        changedRelPaths.add(relPath);
      }
    }
  } else if (!before.head && after.head) {
    const rawDiff = await runGit(before.repoRoot, [
      'diff-tree',
      '--no-commit-id',
      '--name-status',
      '-r',
      '--root',
      '-z',
      after.head,
    ]);
    if (rawDiff) {
      for (const relPath of parseNameStatusZ(rawDiff)) {
        changedRelPaths.add(relPath);
      }
    }
  }

  for (const [relPath, afterEntry] of after.entries) {
    if (isPureDeletionStatus(afterEntry.status) || afterEntry.fingerprint === 'deleted') {
      continue;
    }
    const prev = before.entries.get(relPath);
    if (!prev || prev.fingerprint !== afterEntry.fingerprint) {
      changedRelPaths.add(relPath);
    }
  }

  return [...changedRelPaths]
    .map((relPath) => resolve(before.repoRoot, relPath))
    .sort((a, b) => a.localeCompare(b));
}

function normalizeCompareKey(filePath: string, cwd?: string): string {
  const resolved = isAbsolute(filePath)
    ? resolve(filePath)
    : cwd
      ? resolve(cwd, filePath)
      : resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toDisplayPath(absPath: string, cwd?: string): string {
  if (!cwd) return absPath;
  const rel = relative(cwd, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return absPath;
  }
  return rel.split(sep).join(posix.sep);
}

export function mergeWrittenFiles(
  toolFiles: readonly string[],
  gitAbsFiles: readonly string[],
  cwd?: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const file of toolFiles) {
    if (!file) continue;
    const key = normalizeCompareKey(file, cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  for (const absFile of gitAbsFiles) {
    if (!absFile) continue;
    const key = normalizeCompareKey(absFile, cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(toDisplayPath(absFile, cwd));
  }
  return out;
}
