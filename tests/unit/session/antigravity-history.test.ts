import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { listAntigravitySessionHistory } from '../../../src/session/antigravity-history';

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-history-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function seedSummaryDb(
  dataDir: string,
  rows: Array<{
    conversation_id: string;
    title: string;
    preview: string;
    step_count: number;
    last_modified_time: string;
    workspace_uris: string[];
    parent_conversation_id?: string;
    nesting_depth?: number;
    non_top_level?: number;
    killed?: number;
    createDbFile?: boolean;
  }>,
): Promise<void> {
  const convDir = join(dataDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(dataDir, 'conversation_summaries.db');

  const getBuiltin = (process as unknown as {
    getBuiltinModule: (id: string) => {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): void };
        close(): void;
      };
    };
  }).getBuiltinModule;
  const sqlite = getBuiltin('node:sqlite');
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        parent_conversation_id text NOT NULL DEFAULT '',
        nesting_depth integer NOT NULL DEFAULT 0,
        non_top_level numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0
      );
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, parent_conversation_id, nesting_depth, non_top_level, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      insert.run(
        r.conversation_id,
        r.title,
        r.preview,
        r.step_count,
        r.last_modified_time,
        JSON.stringify(r.workspace_uris),
        r.parent_conversation_id ?? '',
        r.nesting_depth ?? 0,
        r.non_top_level ?? 0,
        r.killed ?? 0,
      );
      if (r.createDbFile !== false) {
        writeFileSync(join(convDir, `${r.conversation_id}.db`), '');
      }
    }
  } finally {
    db.close();
  }
}

describe('listAntigravitySessionHistory', () => {
  it('filters to top-level live workspace sessions with existing db files and sorts newest first', async () => {
    const dataDir = makeDir();
    const wsA = realpathSync(makeDir());
    const wsB = realpathSync(makeDir());
    const uriA = pathToFileURL(wsA).href;
    const uriB = pathToFileURL(wsB).href;

    await seedSummaryDb(dataDir, [
      {
        conversation_id: 'top-older',
        title: 'Older chat',
        preview: 'old preview',
        step_count: 5,
        last_modified_time: '2026-12-25 10:00:00.123456789+00:00',
        workspace_uris: [uriA],
      },
      {
        conversation_id: 'top-newer',
        title: 'Newer chat',
        preview: 'new preview',
        step_count: 12,
        last_modified_time: '2026-12-26 11:00:00.987654321+00:00',
        workspace_uris: [uriA],
      },
      {
        conversation_id: 'child-subagent',
        title: 'Subagent',
        preview: '',
        step_count: 20,
        last_modified_time: '2026-12-26 12:00:00+00:00',
        workspace_uris: [uriA],
        parent_conversation_id: 'top-newer',
        nesting_depth: 1,
      },
      {
        conversation_id: 'non-top-level',
        title: 'Nested',
        preview: '',
        step_count: 8,
        last_modified_time: '2026-12-26 12:00:00+00:00',
        workspace_uris: [uriA],
        non_top_level: 1,
      },
      {
        conversation_id: 'killed-conv',
        title: 'Killed',
        preview: '',
        step_count: 4,
        last_modified_time: '2026-12-26 12:00:00+00:00',
        workspace_uris: [uriA],
        killed: 1,
      },
      {
        conversation_id: 'zero-steps',
        title: 'Empty',
        preview: '',
        step_count: 0,
        last_modified_time: '2026-12-26 12:00:00+00:00',
        workspace_uris: [uriA],
      },
      {
        conversation_id: 'other-ws',
        title: 'Other workspace',
        preview: '',
        step_count: 9,
        last_modified_time: '2026-12-26 12:00:00+00:00',
        workspace_uris: [uriB],
      },
      {
        conversation_id: 'missing-db-file',
        title: 'Orphaned summary',
        preview: '',
        step_count: 7,
        last_modified_time: '2026-12-26 12:30:00+00:00',
        workspace_uris: [uriA],
        createDbFile: false,
      },
    ]);

    const nodeEntries = await listAntigravitySessionHistory({
      cwd: wsA,
      limit: 5,
      dataDirs: [dataDir],
      sqliteDriver: 'node',
    });

    expect(nodeEntries).toEqual([
      {
        sessionId: 'top-newer',
        title: 'Newer chat',
        preview: 'new preview',
        stepCount: 12,
        updatedAtMs: Date.parse('2026-12-26T11:00:00.987Z'),
      },
      {
        sessionId: 'top-older',
        title: 'Older chat',
        preview: 'old preview',
        stepCount: 5,
        updatedAtMs: Date.parse('2026-12-25T10:00:00.123Z'),
      },
    ]);

    // Verify CLI fallback returns the exact same result when sqlite3 is installed.
    const cliEntries = await listAntigravitySessionHistory({
      cwd: wsA,
      limit: 5,
      dataDirs: [dataDir],
      sqliteDriver: 'cli',
    });
    expect(cliEntries).toEqual(nodeEntries);
  });

  it('returns empty list gracefully when conversation_summaries.db is missing', async () => {
    const dataDir = makeDir();
    const ws = makeDir();
    const entries = await listAntigravitySessionHistory({
      cwd: ws,
      dataDirs: [dataDir],
    });
    expect(entries).toEqual([]);
  });
});
