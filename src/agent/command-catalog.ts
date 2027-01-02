import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AgentKind } from '../config/profile-schema';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';
import { resolveAntigravityDataDirs } from './antigravity/binary';
import {
  probeClaudeInitializeCommands,
  type ClaudeDynamicCommandEntry,
} from './claude-catalog';
import { resolveCodexHome } from './codex-catalog';

export type CommandCatalogSource = 'repo' | 'user' | 'plugin' | 'system' | 'cli-builtin';

export interface CommandCatalogEntry {
  readonly name: string;
  readonly description?: string;
  readonly source: CommandCatalogSource;
  readonly path?: string;
  readonly enabled: boolean;
}

export interface CommandCatalogSnapshot {
  readonly ok: boolean;
  readonly commands: readonly CommandCatalogEntry[];
  readonly error?: string;
  readonly fetchedAt?: number;
}

export type CommandLookupResult =
  | { status: 'found'; canonicalName: string; entry: CommandCatalogEntry }
  | { status: 'disabled'; canonicalName: string; entry: CommandCatalogEntry }
  | { status: 'unknown' }
  | { status: 'unavailable'; error?: string };

export interface CommandCatalogQuery {
  readonly agentKind: AgentKind;
  readonly cwd: string;
  readonly forceReload?: boolean;
  readonly binaryPath?: string;
  readonly codexHome?: string;
  readonly inheritCodexHome?: boolean;
  readonly profileStateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface AntigravityRuntimeCommand {
  readonly name: string;
  readonly description?: string;
}

export interface CommandCatalogProvider {
  listCommands(query: CommandCatalogQuery): Promise<CommandCatalogSnapshot>;
  resolveCommand(
    query: CommandCatalogQuery & { readonly commandName: string },
  ): Promise<CommandLookupResult>;
  recordAntigravityRuntimeCommands?(
    cwd: string,
    commands: readonly AntigravityRuntimeCommand[],
  ): void;
}

export interface CommandCatalogServiceOptions {
  claudeBinary?: string;
  codexBinary?: string;
  homeDir?: string;
  antigravityDataDirs?: readonly string[];
  ttlMs?: number;
  probeTimeoutMs?: number;
  now?: () => number;
  allowProbeInVitest?: boolean;
}

interface CacheBucket {
  fetchedAt: number;
  snapshot: CommandCatalogSnapshot;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

const SOURCE_PRIORITY: Readonly<Record<CommandCatalogSource, number>> = {
  repo: 5,
  user: 4,
  plugin: 3,
  system: 2,
  'cli-builtin': 1,
};

const ANTIGRAVITY_BUILTIN_COMMANDS: readonly CommandCatalogEntry[] = Object.freeze([
  { name: 'goal', description: 'Run until the specified goal is completely finished.', source: 'cli-builtin', enabled: true },
  { name: 'compact', description: 'Compact the conversation now.', source: 'cli-builtin', enabled: true },
  { name: 'schedule', description: 'Run an instruction on a recurring schedule or timer.', source: 'cli-builtin', enabled: true },
  { name: 'browser', description: 'Invoke a browser agent for web tasks.', source: 'cli-builtin', enabled: true },
  { name: 'plan', description: 'Plan carefully before executing a task.', source: 'cli-builtin', enabled: true },
  { name: 'grill-me', description: 'Interview to align on a plan.', source: 'cli-builtin', enabled: true },
  { name: 'teamwork', description: 'Invoke a team of agents for large projects.', source: 'cli-builtin', enabled: true },
  { name: 'learn', description: 'Capture reusable lessons from recent work.', source: 'cli-builtin', enabled: true },
  { name: 'boost', description: 'Invoke the Boost multi-agent orchestrator.', source: 'cli-builtin', enabled: true },
  { name: 'swarm', description: 'Coordinate a native swarm of agents.', source: 'cli-builtin', enabled: true },
]);

/** Map Claude `initialize.commands` entries into normalized catalog entries. */
export function parseClaudeCommandEntries(
  raw: readonly ClaudeDynamicCommandEntry[],
): CommandCatalogEntry[] {
  const out: CommandCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = item.name.trim().replace(/^\//, '');
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const desc = (item.description ?? '').trim();
    let source: CommandCatalogSource = 'cli-builtin';
    let cleanDesc = desc;

    const suffixMatch = /\((project|user|plugin[^)]*)\)\s*$/.exec(desc);
    if (suffixMatch) {
      const tag = suffixMatch[1]!.toLowerCase();
      source = tag === 'project' ? 'repo' : tag === 'user' ? 'user' : 'plugin';
      cleanDesc = desc.slice(0, suffixMatch.index).trim();
    } else if (name.includes(':')) {
      source = 'plugin';
      cleanDesc = desc.replace(/^\([^)]+\)\s*/, '').trim();
    }

    out.push({
      name,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      source,
      enabled: true,
    });
  }
  return out;
}

function canonicalCwdKey(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  if (!raw.startsWith('---')) return {};
  const endIdx = raw.indexOf('\n---', 3);
  if (endIdx < 0) return {};
  const lines = raw.slice(3, endIdx).split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (value === '>-' || value === '>' || value === '|-' || value === '|') {
      const folded: string[] = [];
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
        folded.push(lines[++i]!.trim());
      }
      value = folded.filter(Boolean).join(' ');
    } else if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (key === 'name' && value) name = value;
    if (key === 'description' && value) description = value;
  }

  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

function scanSkillsDirectory(dir: string, source: CommandCatalogSource): CommandCatalogEntry[] {
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: CommandCatalogEntry[] = [];
  for (const entryName of entries) {
    if (entryName.startsWith('.')) continue;
    const skillDir = join(dir, entryName);
    let isDir = false;
    try {
      isDir = statSync(skillDir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const skillFile = join(skillDir, 'SKILL.md');
    let content: string;
    try {
      content = readFileSync(skillFile, 'utf8');
    } catch {
      continue;
    }
    const meta = parseSkillFrontmatter(content);
    const name = (meta.name ?? entryName).trim().replace(/^\//, '');
    if (!name) continue;
    out.push({
      name,
      ...(meta.description ? { description: meta.description } : {}),
      source,
      path: skillFile,
      enabled: true,
    });
  }
  return out;
}

function scanAntigravityPluginSkills(
  pluginsRoot: string,
  depth = 0,
): CommandCatalogEntry[] {
  if (depth > 4 || !existsSync(pluginsRoot)) return [];
  let entries: string[];
  try {
    entries = readdirSync(pluginsRoot);
  } catch {
    return [];
  }
  const out: CommandCatalogEntry[] = [];
  for (const name of entries) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const fullPath = join(pluginsRoot, name);
    let isDir = false;
    try {
      isDir = statSync(fullPath).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (name === 'skills') {
      out.push(...scanSkillsDirectory(fullPath, 'plugin'));
      continue;
    }
    out.push(...scanAntigravityPluginSkills(fullPath, depth + 1));
  }
  return out;
}

function mergeByPriority(entries: readonly CommandCatalogEntry[]): CommandCatalogEntry[] {
  const byName = new Map<string, CommandCatalogEntry>();
  for (const entry of entries) {
    const existing = byName.get(entry.name);
    if (!existing) {
      byName.set(entry.name, entry);
      continue;
    }
    const currRank = SOURCE_PRIORITY[entry.source];
    const prevRank = SOURCE_PRIORITY[existing.source];
    if (currRank > prevRank) {
      byName.set(entry.name, entry);
    } else if (currRank === prevRank && !existing.description && entry.description) {
      byName.set(entry.name, entry);
    }
  }
  return [...byName.values()];
}

function probeCodexSkillsList(opts: {
  binary: string;
  cwd: string;
  forceReload: boolean;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<CommandCatalogEntry[]> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    // Short-lived helper command: follow ADR 0003 and use plain spawnProcess.
    const child = spawnProcess(opts.binary, ['app-server'], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = child.stdout as Readable;
    const stdin = child.stdin as Writable;
    const rl = createInterface({ input: stdout, crlfDelay: Infinity });

    const cleanup = (): void => {
      clearTimeout(timer);
      rl.close();
      try {
        stdin.end();
      } catch {
        /* ignore */
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }
        }, 400);
        killTimer.unref?.();
      }
    };

    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const timer = setTimeout(() => {
      done(() => reject(new Error(`codex skills/list timed out after ${opts.timeoutMs}ms`)));
    }, opts.timeoutMs);
    timer.unref?.();

    const send = (payload: unknown): void => {
      try {
        stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        done(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    };

    rl.on('line', (line) => {
      if (settled) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error !== undefined) {
          done(() => reject(new Error(`codex initialize failed: ${JSON.stringify(msg.error)}`)));
          return;
        }
        send({ jsonrpc: '2.0', method: 'initialized' });
        send({
          jsonrpc: '2.0',
          id: 2,
          method: 'skills/list',
          params: { cwds: [opts.cwd], forceReload: opts.forceReload },
        });
        return;
      }
      if (msg.id === 2) {
        if (msg.error !== undefined) {
          done(() => reject(new Error(`codex skills/list failed: ${JSON.stringify(msg.error)}`)));
          return;
        }
        const data = (msg.result as { data?: unknown } | undefined)?.data;
        const first = Array.isArray(data) ? (data[0] as { skills?: unknown } | undefined) : undefined;
        const rawSkills = Array.isArray(first?.skills) ? first.skills : [];
        const entries: CommandCatalogEntry[] = [];
        for (const item of rawSkills) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const name = typeof rec.name === 'string' ? rec.name.trim() : '';
          if (!name) continue;
          const description =
            typeof rec.description === 'string' && rec.description.trim()
              ? rec.description.trim()
              : undefined;
          const path = typeof rec.path === 'string' && rec.path.trim() ? rec.path.trim() : undefined;
          const rawScope = typeof rec.scope === 'string' ? rec.scope.toLowerCase() : 'user';
          const source: CommandCatalogSource =
            rawScope === 'repo' ? 'repo' : rawScope === 'system' ? 'system' : 'user';
          entries.push({
            name,
            ...(description ? { description } : {}),
            source,
            ...(path ? { path } : {}),
            enabled: rec.enabled !== false,
          });
        }
        done(() => resolvePromise(entries));
      }
    });

    child.once('error', (err) => done(() => reject(err)));
    child.once('exit', (code) => {
      if (!settled) {
        done(() => reject(new Error(`codex app-server exited before skills/list response (code ${code})`)));
      }
      if (killTimer) clearTimeout(killTimer);
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'lark-channel-bridge', title: 'Lark Channel Bridge', version: '0.7.1' },
        capabilities: null,
      },
    });
  });
}

function lookupInSnapshot(
  commands: readonly CommandCatalogEntry[],
  commandName: string,
): CommandLookupResult {
  const needle = commandName.trim().replace(/^\//, '');
  if (!needle) return { status: 'unknown' };
  let match = commands.find((c) => c.name === needle);
  if (!match) {
    const lower = needle.toLowerCase();
    match = commands.find((c) => c.name.toLowerCase() === lower);
  }
  if (!match) return { status: 'unknown' };
  if (!match.enabled) {
    return { status: 'disabled', canonicalName: match.name, entry: match };
  }
  return { status: 'found', canonicalName: match.name, entry: match };
}

/**
 * Shared command catalog service for both #38 runtime routing and #37 Feishu
 * slash panel sync. Caches snapshots per `agentKind + cwd` with SWR TTL and
 * single-shot force rescan on cache miss.
 */
export class CommandCatalogService implements CommandCatalogProvider {
  private readonly cache = new Map<string, CacheBucket>();
  private readonly inflight = new Map<string, Promise<CommandCatalogSnapshot>>();
  private readonly antigravityRuntime = new Map<string, readonly AntigravityRuntimeCommand[]>();
  private readonly claudeBinary: string | undefined;
  private readonly codexBinary: string | undefined;
  private readonly homeDir: string | undefined;
  private readonly antigravityDataDirs: readonly string[] | undefined;
  private readonly ttlMs: number;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly allowProbeInVitest: boolean;

  constructor(opts: CommandCatalogServiceOptions = {}) {
    this.claudeBinary = opts.claudeBinary;
    this.codexBinary = opts.codexBinary;
    this.homeDir = opts.homeDir;
    this.antigravityDataDirs = opts.antigravityDataDirs;
    this.ttlMs = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    this.allowProbeInVitest = opts.allowProbeInVitest === true;
  }

  clearCache(): void {
    this.cache.clear();
    this.inflight.clear();
    this.antigravityRuntime.clear();
  }

  /** Calibrate the Antigravity command catalog from live ACP `available_commands_update`. */
  recordAntigravityRuntimeCommands(
    cwd: string,
    commands: readonly AntigravityRuntimeCommand[],
  ): void {
    if (!cwd || commands.length === 0) return;
    const key = canonicalCwdKey(cwd);
    const cleaned = commands
      .map((c) => ({
        name: c.name.trim().replace(/^\//, ''),
        ...(c.description?.trim() ? { description: c.description.trim() } : {}),
      }))
      .filter((c) => Boolean(c.name));
    if (cleaned.length === 0) return;
    this.antigravityRuntime.set(key, cleaned);
    this.cache.delete(`antigravity:${key}`);
  }

  async listCommands(query: CommandCatalogQuery): Promise<CommandCatalogSnapshot> {
    if (this.shouldSkipForVitest(query)) {
      return { ok: false, commands: [], error: 'vitest-probe-skipped' };
    }

    const cwdKey = canonicalCwdKey(query.cwd);
    const cacheKey = `${query.agentKind}:${cwdKey}`;
    const existing = this.cache.get(cacheKey);
    const now = this.now();

    if (!query.forceReload && existing) {
      if (now - existing.fetchedAt > this.ttlMs) {
        // Stale-while-revalidate: serve stale immediately and refresh in background.
        void this.startLoad(query, cwdKey, cacheKey).catch(() => undefined);
      }
      return existing.snapshot;
    }

    return this.startLoad(query, cwdKey, cacheKey);
  }

  private startLoad(
    query: CommandCatalogQuery,
    cwdKey: string,
    cacheKey: string,
  ): Promise<CommandCatalogSnapshot> {
    const inflightKey = query.forceReload ? `${cacheKey}:force` : cacheKey;
    const active = this.inflight.get(inflightKey);
    if (active) return active;

    const promise = this.loadSnapshot(query, cwdKey).then((snapshot) => {
      // Preserve live ACP calibration: a forceReload disk merge must not overwrite
      // the authoritative runtime cache for Antigravity.
      const keepExistingAgyRuntime =
        query.forceReload === true &&
        query.agentKind === 'antigravity' &&
        (this.antigravityRuntime.get(cwdKey)?.length ?? 0) > 0;
      if (snapshot.ok && !keepExistingAgyRuntime) {
        this.cache.set(cacheKey, { fetchedAt: this.now(), snapshot });
      }
      return snapshot;
    }).finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, promise);
    return promise;
  }

  async resolveCommand(
    query: CommandCatalogQuery & { readonly commandName: string },
  ): Promise<CommandLookupResult> {
    const initial = await this.listCommands(query);
    if (!initial.ok) {
      return { status: 'unavailable', ...(initial.error ? { error: initial.error } : {}) };
    }
    const firstLookup = lookupInSnapshot(initial.commands, query.commandName);
    if (firstLookup.status !== 'unknown' || query.forceReload) {
      return firstLookup;
    }

    // Single lightweight rescan on miss so newly created skills work immediately.
    const refreshed = await this.listCommands({ ...query, forceReload: true });
    if (!refreshed.ok) {
      return { status: 'unavailable', ...(refreshed.error ? { error: refreshed.error } : {}) };
    }
    return lookupInSnapshot(refreshed.commands, query.commandName);
  }

  private shouldSkipForVitest(query: CommandCatalogQuery): boolean {
    if (process.env.VITEST !== 'true') return false;
    if (this.allowProbeInVitest) return false;
    if (query.agentKind === 'claude') {
      return !this.claudeBinary;
    }
    if (query.agentKind === 'codex') {
      return !this.codexBinary;
    }
    return !this.homeDir && !this.antigravityDataDirs;
  }

  private async loadSnapshot(
    query: CommandCatalogQuery,
    cwdKey: string,
  ): Promise<CommandCatalogSnapshot> {
    const env = query.env ?? process.env;
    try {
      if (query.agentKind === 'claude') {
        const binary = query.binaryPath ?? this.claudeBinary ?? 'claude';
        const raw = await probeClaudeInitializeCommands({
          binaryPath: binary,
          cwd: cwdKey,
          env,
          timeoutMs: this.probeTimeoutMs,
        });
        return {
          ok: true,
          commands: parseClaudeCommandEntries(raw),
          fetchedAt: this.now(),
        };
      }

      if (query.agentKind === 'antigravity') {
        const home = this.homeDir ?? env.HOME ?? homedir();
        const dataDirs = this.antigravityDataDirs ?? resolveAntigravityDataDirs(env);
        const scanned: CommandCatalogEntry[] = [
          ...scanSkillsDirectory(join(cwdKey, '.agents', 'skills'), 'repo'),
          ...scanSkillsDirectory(join(cwdKey, '.gemini', 'skills'), 'repo'),
          ...scanSkillsDirectory(join(home, '.gemini', 'config', 'skills'), 'user'),
          ...scanAntigravityPluginSkills(join(home, '.gemini', 'config', 'plugins')),
          ...dataDirs.flatMap((dir) => scanSkillsDirectory(join(dir, 'builtin', 'skills'), 'system')),
          ...ANTIGRAVITY_BUILTIN_COMMANDS,
        ];
        const mergedLocal = mergeByPriority(scanned);
        const runtime = this.antigravityRuntime.get(cwdKey);
        if (!runtime || runtime.length === 0) {
          return { ok: true, commands: mergedLocal, fetchedAt: this.now() };
        }
        const localByName = new Map(mergedLocal.map((c) => [c.name, c]));
        const overlay: CommandCatalogEntry[] = runtime.map((cmd) => {
          const local = localByName.get(cmd.name);
          if (local) {
            return local.description || !cmd.description
              ? local
              : { ...local, description: cmd.description };
          }
          return {
            name: cmd.name,
            ...(cmd.description ? { description: cmd.description } : {}),
            source: 'cli-builtin',
            enabled: true,
          };
        });
        // On explicit forceReload (miss rescan), include freshly scanned disk skills
        // that may have been added after the last ACP run.
        const commands = query.forceReload
          ? mergeByPriority([...overlay, ...mergedLocal])
          : mergeByPriority(overlay);
        return { ok: true, commands, fetchedAt: this.now() };
      }

      const binary = query.binaryPath ?? this.codexBinary ?? 'codex';
      const codexEnvOverrides: NodeJS.ProcessEnv = {};
      const codexHome =
        query.codexHome ??
        (query.inheritCodexHome === false && query.profileStateDir
          ? resolveCodexHome({
              inheritCodexHome: false,
              profileStateDir: query.profileStateDir,
              env,
            })
          : undefined);
      if (codexHome) codexEnvOverrides.CODEX_HOME = codexHome;
      const commands = await probeCodexSkillsList({
        binary,
        cwd: cwdKey,
        forceReload: query.forceReload === true,
        env: mergeProcessEnv(env, codexEnvOverrides),
        timeoutMs: this.probeTimeoutMs,
      });
      return {
        ok: true,
        commands,
        fetchedAt: this.now(),
      };
    } catch (err) {
      return {
        ok: false,
        commands: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export const defaultCommandCatalog = new CommandCatalogService();
