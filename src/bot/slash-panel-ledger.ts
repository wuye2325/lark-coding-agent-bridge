import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SlashLedgerAppEntry {
  managedCommands: string[];
  commandIds: Record<string, string>;
  legacyBuiltinsMigrated: boolean;
  updatedAt: string;
}

export interface SlashPanelLedgerFile {
  schemaVersion: 1;
  apps: Record<string, SlashLedgerAppEntry>;
}

function stripLeadingSlashes(name: string): string {
  return name.trim().replace(/^\/+/, '');
}

export function emptySlashLedgerAppEntry(): SlashLedgerAppEntry {
  return {
    managedCommands: [],
    commandIds: {},
    legacyBuiltinsMigrated: false,
    updatedAt: '',
  };
}

function normalizeAppEntry(input: unknown): SlashLedgerAppEntry {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return emptySlashLedgerAppEntry();
  }
  const raw = input as Record<string, unknown>;
  const managedSet = new Set<string>();
  const managedCommands: string[] = [];
  if (Array.isArray(raw.managedCommands)) {
    for (const item of raw.managedCommands) {
      if (typeof item !== 'string') continue;
      const clean = stripLeadingSlashes(item);
      if (!clean || managedSet.has(clean)) continue;
      managedSet.add(clean);
      managedCommands.push(clean);
    }
  }
  const commandIds: Record<string, string> = {};
  if (raw.commandIds && typeof raw.commandIds === 'object' && !Array.isArray(raw.commandIds)) {
    for (const [k, v] of Object.entries(raw.commandIds as Record<string, unknown>)) {
      const key = stripLeadingSlashes(k);
      if (key && typeof v === 'string' && v.trim()) {
        commandIds[key] = v.trim();
      }
    }
  }
  return {
    managedCommands,
    commandIds,
    legacyBuiltinsMigrated: raw.legacyBuiltinsMigrated === true,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

/**
 * Local per-profile ledger tracking Feishu slash panel commands managed by
 * Bridge, isolated per `appId` so external manually added commands are never
 * modified or deleted. Uses sync atomic write (temp + rename, mode 0o600) to
 * keep ledger access simple and backs up corrupt files before replacing them.
 */
export class SlashPanelLedgerStore {
  constructor(private readonly filePath: string) {}

  private readAllWithStatus(): { file: SlashPanelLedgerFile; corrupt: boolean } {
    if (!existsSync(this.filePath)) {
      return { file: { schemaVersion: 1, apps: {} }, corrupt: false };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SlashPanelLedgerFile>;
      if (!parsed || typeof parsed !== 'object' || !parsed.apps || typeof parsed.apps !== 'object') {
        return { file: { schemaVersion: 1, apps: {} }, corrupt: true };
      }
      const apps: Record<string, SlashLedgerAppEntry> = {};
      for (const [appId, entry] of Object.entries(parsed.apps)) {
        if (!appId) continue;
        apps[appId] = normalizeAppEntry(entry);
      }
      return { file: { schemaVersion: 1, apps }, corrupt: false };
    } catch {
      return { file: { schemaVersion: 1, apps: {} }, corrupt: true };
    }
  }

  readAll(): SlashPanelLedgerFile {
    return this.readAllWithStatus().file;
  }

  read(appId: string): SlashLedgerAppEntry {
    const file = this.readAll();
    return file.apps[appId] ? normalizeAppEntry(file.apps[appId]) : emptySlashLedgerAppEntry();
  }

  write(appId: string, entry: SlashLedgerAppEntry): void {
    const { file, corrupt } = this.readAllWithStatus();
    if (corrupt && existsSync(this.filePath)) {
      renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
    }
    file.apps[appId] = normalizeAppEntry(entry);
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, this.filePath);
  }
}
