import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acquireRunLock } from '../src/runLock.js';

const os = vi.hoisted(() => ({ uptimeSec: 30 * 24 * 3600 }));
vi.mock('node:os', async (orig) => {
  const real = await orig<typeof import('node:os')>();
  return { ...real, uptime: () => os.uptimeSec };
});

const writeLock = (d: string, pid: number, atMs: number): void =>
  writeFileSync(path.join(d, 'run.lock'), JSON.stringify({ pid, at: new Date(atMs).toISOString() }));

const dir = (): string => mkdtempSync(path.join(tmpdir(), 'lock-'));

describe('acquireRunLock', () => {
  it('refuses a second acquire while held, and release frees it', () => {
    const d = dir();
    const a = acquireRunLock(d);
    expect(a).not.toBeNull();
    expect(acquireRunLock(d)).toBeNull();
    a?.release();
    expect(existsSync(path.join(d, 'run.lock'))).toBe(false);
    expect(acquireRunLock(d)).not.toBeNull();
  });
  it('replaces a stale lock (dead pid) and an unparseable one', () => {
    const d = dir();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    writeFileSync(path.join(d, 'run.lock'), JSON.stringify({ pid: dead, at: 'x' }));
    const l = acquireRunLock(d);
    expect(l).not.toBeNull();
    expect((JSON.parse(readFileSync(path.join(d, 'run.lock'), 'utf8')) as { pid: number }).pid).toBe(process.pid);
    l?.release();
    writeFileSync(path.join(d, 'run.lock'), 'garbage');
    expect(acquireRunLock(d)).not.toBeNull();
  });
  it('release leaves a lock held by someone else', () => {
    const d = dir();
    const l = acquireRunLock(d);
    writeFileSync(path.join(d, 'run.lock'), JSON.stringify({ pid: 1, at: 'x' }));
    l?.release();
    expect(existsSync(path.join(d, 'run.lock'))).toBe(true);
  });
  it('refuses a fresh lock held by another live process', () => {
    const d = dir();
    writeLock(d, process.ppid, Date.now());
    expect(acquireRunLock(d)).toBeNull();
  });
  it('treats a lock with our pid that this process does not hold as stale (pid reuse)', () => {
    const d = dir();
    writeLock(d, process.pid, Date.now());
    const l = acquireRunLock(d);
    expect(l).not.toBeNull();
    expect(acquireRunLock(d)).toBeNull();
    l?.release();
  });
  it('replaces a lock written before the last boot', () => {
    const d = dir();
    os.uptimeSec = 60;
    try {
      writeLock(d, process.ppid, Date.now() - 120_000);
      expect(acquireRunLock(d)).not.toBeNull();
    } finally {
      os.uptimeSec = 30 * 24 * 3600;
    }
  });
  it('replaces a lock older than 6 hours, keeps one younger', () => {
    const d = dir();
    writeLock(d, process.ppid, Date.now() - 5 * 3600_000);
    expect(acquireRunLock(d)).toBeNull();
    writeLock(d, process.ppid, Date.now() - 7 * 3600_000);
    expect(acquireRunLock(d)).not.toBeNull();
  });
});
