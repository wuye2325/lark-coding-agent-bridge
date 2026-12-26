import { constants, existsSync, readFileSync, statSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, extname, isAbsolute, join } from 'node:path';

export const AGY_PROBE_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
};

const IDE_SHIM_PATTERN = /ELECTRON_RUN_AS_NODE|\bcli\.js\b/;
const EXEC_WRAPPER_PATTERN = /^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\/\S+))/m;
const MAX_WRAPPER_DEPTH = 4;
const MAX_INSPECT_BYTES = 8 * 1024;

export interface ExecutableInspection {
  ok: boolean;
  reason?: 'missing' | 'not-file' | 'not-executable' | 'ide-shim' | 'unrecognized-script' | 'read-failed';
  resolvedPath?: string;
}

/**
 * Verify that `filePath` is a native `agy` CLI binary or a simple `exec <abs>`
 * wrapper (e.g. Homebrew cask wrapper) pointing to one. Explicitly rejects the
 * Antigravity IDE bash shim (`ELECTRON_RUN_AS_NODE` / `cli.js`).
 */
export function inspectAntigravityExecutable(filePath: string, depth = 0): ExecutableInspection {
  if (depth > MAX_WRAPPER_DEPTH) {
    return { ok: false, reason: 'unrecognized-script' };
  }
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!stat.isFile()) {
    return { ok: false, reason: 'not-file' };
  }
  let header: Buffer;
  try {
    const raw = readFileSync(filePath);
    header = raw.length > MAX_INSPECT_BYTES ? raw.subarray(0, MAX_INSPECT_BYTES) : raw;
  } catch {
    return { ok: false, reason: 'read-failed' };
  }

  if (isNativeExecutableHeader(header)) {
    return { ok: true, resolvedPath: filePath };
  }

  const text = header.toString('utf8');
  if (IDE_SHIM_PATTERN.test(text)) {
    return { ok: false, reason: 'ide-shim' };
  }

  if (text.startsWith('#!')) {
    const match = EXEC_WRAPPER_PATTERN.exec(text);
    const target = match?.[1] ?? match?.[2] ?? match?.[3];
    if (target && isAbsolute(target)) {
      return inspectAntigravityExecutable(target, depth + 1);
    }
    return { ok: false, reason: 'unrecognized-script' };
  }

  return { ok: false, reason: 'unrecognized-script' };
}

function isNativeExecutableHeader(buf: Buffer): boolean {
  if (buf.length >= 4) {
    // ELF (\x7fELF)
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    // Mach-O 32/64 (BE & LE) and universal fat binary
    const magicBE = buf.readUInt32BE(0);
    if (
      magicBE === 0xfeedface ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xcffaedfe ||
      magicBE === 0xcafebabe
    ) {
      return true;
    }
  }
  // Windows PE (MZ)
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true;
  return false;
}

function officialDefaultCandidates(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || homedir();
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [
      join(localAppData, 'Programs', 'agy', 'agy.exe'),
      join(localAppData, 'agy', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
    ];
  }
  return [
    join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
}

function pathCandidates(env: NodeJS.ProcessEnv): string[] {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts = (env.PATHEXT ?? '')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(join(dir, 'agy'));
    if (!extname('agy')) {
      for (const ext of exts) out.push(join(dir, `agy${ext}`));
    }
  }
  return out;
}

/**
 * Resolve the real Antigravity CLI (`agy`) binary path with strict IDE-shim
 * filtering. Priority:
 *   1. `LARK_CHANNEL_ANTIGRAVITY_BIN`
 *   2. `AGY_BIN`
 *   3. `savedPath` (from profile config)
 *   4. Official default installation paths
 *   5. `PATH` scan (skipping rejected shims)
 */
export interface ResolveAntigravityBinaryOptions {
  /** Include standard user/system install paths (default true). Disable for strict PATH-only probes. */
  includeOfficialDefaults?: boolean;
}

export async function resolveAntigravityBinary(
  savedPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveAntigravityBinaryOptions = {},
): Promise<string> {
  const explicit: string[] = [];
  const envOverride = env.LARK_CHANNEL_ANTIGRAVITY_BIN?.trim() || env.AGY_BIN?.trim();
  if (envOverride) explicit.push(envOverride);
  if (savedPath?.trim()) explicit.push(savedPath.trim());

  const includeDefaults = opts.includeOfficialDefaults !== false;
  const allCandidates = [
    ...explicit,
    ...(includeDefaults ? officialDefaultCandidates(env) : []),
    ...pathCandidates(env),
  ];

  const seen = new Set<string>();
  let rejectedShim: string | undefined;

  for (const candidate of allCandidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);

    if (!isAbsolute(candidate)) {
      // Allow env/saved bare command names by scanning PATH.
      const resolved = await findInPathSkippingShims(candidate, env);
      if (resolved) return resolved;
      continue;
    }

    try {
      await access(candidate, constants.X_OK);
    } catch {
      continue;
    }

    const inspection = inspectAntigravityExecutable(candidate);
    if (inspection.ok) return candidate;
    if (inspection.reason === 'ide-shim') rejectedShim = candidate;
  }

  if (rejectedShim) {
    throw new Error(
      `found only Antigravity IDE shim at ${rejectedShim}; install the standalone agy CLI or set LARK_CHANNEL_ANTIGRAVITY_BIN`,
    );
  }
  throw new Error('executable not found: agy');
}

async function findInPathSkippingShims(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts = (env.PATHEXT ?? '')
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
  for (const dir of dirs) {
    const names = [command, ...(!extname(command) ? exts.map((ext) => `${command}${ext}`) : [])];
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
      } catch {
        continue;
      }
      if (inspectAntigravityExecutable(candidate).ok) return candidate;
    }
  }
  return undefined;
}

/**
 * Candidate Antigravity CLI application data directories, ordered from most
 * specific override to default.
 */
export function resolveAntigravityDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const geminiBase = env.ANTIGRAVITY_GEMINI_DIR?.trim() || join(env.HOME || homedir(), '.gemini');
  const raw = [
    env.ANTIGRAVITY_APP_DATA_DIR?.trim(),
    env.JETSKI_APP_DATA_DIR?.trim(),
    join(geminiBase, 'antigravity-cli'),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of raw) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

/**
 * Validate an Antigravity conversation/session identifier against path
 * traversal (`..`, `.`, slashes, etc.).
 */
export function isSafeAntigravityId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('..')) return false;
  return SAFE_SESSION_ID.test(trimmed);
}

/**
 * Check whether `conversations/<sessionId>.db` exists in any configured
 * Antigravity data directory. Rejects path traversal inputs.
 */
export function antigravitySessionExists(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const trimmed = sessionId.trim();
  if (!isSafeAntigravityId(trimmed)) return false;
  for (const dir of resolveAntigravityDataDirs(env)) {
    if (existsSync(join(dir, 'conversations', `${trimmed}.db`))) {
      return true;
    }
  }
  return false;
}
