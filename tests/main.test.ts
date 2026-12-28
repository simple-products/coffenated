import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MAIN = path.join(import.meta.dirname, '..', 'src', 'main.ts');

function runEntry(file: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', file], { encoding: 'utf8', cwd: path.dirname(MAIN) });
}

describe('process entry point', () => {
  it('prints usage and exits 1 when run directly', () => {
    const r = runEntry(MAIN);
    expect(r.stderr).toContain('usage: hub');
    expect(r.status).toBe(1);
  });

  it('still runs when invoked through a symlink (no silent exit 0)', () => {
    const link = path.join(mkdtempSync(path.join(tmpdir(), 'main-')), 'main.ts');
    symlinkSync(MAIN, link);
    const r = runEntry(link);
    expect(r.stderr).toContain('usage: hub');
    expect(r.status).toBe(1);
  });

  it('importing cli.ts runs nothing', async () => {
    const before = process.exitCode;
    await import('../src/cli.js');
    expect(process.exitCode).toBe(before);
  });
});
