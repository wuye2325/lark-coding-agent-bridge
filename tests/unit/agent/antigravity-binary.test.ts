import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  antigravitySessionExists,
  inspectAntigravityExecutable,
  resolveAntigravityBinary,
  resolveAntigravityDataDirs,
} from '../../../src/agent/antigravity/binary';

const ELF_HEADER = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const MACHO_64_LE = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]);
const PE_HEADER = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-binary-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeExec(filePath: string, content: string | Buffer): string {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('inspectAntigravityExecutable', () => {
  it('accepts ELF, Mach-O, and PE native binaries', () => {
    const dir = makeTempDir();
    expect(inspectAntigravityExecutable(writeExec(join(dir, 'elf'), ELF_HEADER)).ok).toBe(true);
    expect(inspectAntigravityExecutable(writeExec(join(dir, 'macho'), MACHO_64_LE)).ok).toBe(true);
    expect(inspectAntigravityExecutable(writeExec(join(dir, 'pe'), PE_HEADER)).ok).toBe(true);
  });

  it('rejects Antigravity IDE bash shims referencing ELECTRON_RUN_AS_NODE or cli.js', () => {
    const dir = makeTempDir();
    const shimElectron = writeExec(
      join(dir, 'agy-electron'),
      '#!/usr/bin/env bash\nELECTRON_RUN_AS_NODE=1 exec "/Applications/Antigravity.app/Contents/MacOS/Electron" "$@"\n',
    );
    const shimCliJs = writeExec(
      join(dir, 'agy-clijs'),
      '#!/usr/bin/env bash\nexec node /opt/antigravity/out/cli.js "$@"\n',
    );
    expect(inspectAntigravityExecutable(shimElectron)).toEqual({ ok: false, reason: 'ide-shim' });
    expect(inspectAntigravityExecutable(shimCliJs)).toEqual({ ok: false, reason: 'ide-shim' });
  });

  it('accepts Homebrew-style exec wrapper pointing to an absolute native binary', () => {
    const dir = makeTempDir();
    const real = writeExec(join(dir, 'agy-real'), ELF_HEADER);
    const wrapper = writeExec(join(dir, 'agy-wrap'), `#!/bin/sh\nexec "${real}" "$@"\n`);
    expect(inspectAntigravityExecutable(wrapper)).toEqual({ ok: true, resolvedPath: real });
  });

  it('rejects exec wrapper pointing to an IDE shim', () => {
    const dir = makeTempDir();
    const shim = writeExec(join(dir, 'shim'), '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec foo\n');
    const wrapper = writeExec(join(dir, 'wrap'), `#!/bin/sh\nexec "${shim}" "$@"\n`);
    expect(inspectAntigravityExecutable(wrapper)).toEqual({ ok: false, reason: 'ide-shim' });
  });
});

describe('resolveAntigravityBinary', () => {
  it('skips IDE shim on PATH and finds the real binary later in PATH', async () => {
    const dir = makeTempDir();
    const shimDir = join(dir, 'shim-bin');
    const realDir = join(dir, 'real-bin');
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    writeExec(join(shimDir, 'agy'), '#!/usr/bin/env bash\nELECTRON_RUN_AS_NODE=1 exec node cli.js\n');
    const realBin = writeExec(join(realDir, 'agy'), ELF_HEADER);

    const resolved = await resolveAntigravityBinary(
      undefined,
      {
        HOME: join(dir, 'empty-home'),
        PATH: `${shimDir}:${realDir}`,
      },
      { includeOfficialDefaults: false },
    );
    expect(resolved).toBe(realBin);
  });

  it('prefers LARK_CHANNEL_ANTIGRAVITY_BIN over AGY_BIN and savedPath', async () => {
    const dir = makeTempDir();
    const envBin = writeExec(join(dir, 'env-agy'), ELF_HEADER);
    const agyBin = writeExec(join(dir, 'agy-bin'), ELF_HEADER);
    const saved = writeExec(join(dir, 'saved-agy'), ELF_HEADER);

    const resolved = await resolveAntigravityBinary(saved, {
      HOME: join(dir, 'empty-home'),
      PATH: '',
      LARK_CHANNEL_ANTIGRAVITY_BIN: envBin,
      AGY_BIN: agyBin,
    });
    expect(resolved).toBe(envBin);
  });
});

describe('resolveAntigravityDataDirs & antigravitySessionExists', () => {
  it('checks env override dirs in order and deduplicates', () => {
    const dirs = resolveAntigravityDataDirs({
      HOME: '/home/tester',
      ANTIGRAVITY_APP_DATA_DIR: '/custom/app',
      JETSKI_APP_DATA_DIR: '/custom/jetski',
      ANTIGRAVITY_GEMINI_DIR: '/custom/gemini',
    });
    expect(dirs).toEqual(['/custom/app', '/custom/jetski', '/custom/gemini/antigravity-cli']);
  });

  it('finds conversations/<id>.db across data dirs and rejects traversal IDs', () => {
    const dir = makeTempDir();
    const appDir = join(dir, 'app');
    mkdirSync(join(appDir, 'conversations'), { recursive: true });
    writeFileSync(join(appDir, 'conversations', 'sess-123.db'), 'sqlite');

    const env = { HOME: join(dir, 'home'), ANTIGRAVITY_APP_DATA_DIR: appDir };
    expect(antigravitySessionExists('sess-123', env)).toBe(true);
    expect(antigravitySessionExists('missing', env)).toBe(false);
    expect(antigravitySessionExists('../conversations/sess-123', env)).toBe(false);
    expect(antigravitySessionExists('a/b', env)).toBe(false);
    expect(antigravitySessionExists('..', env)).toBe(false);
  });
});
