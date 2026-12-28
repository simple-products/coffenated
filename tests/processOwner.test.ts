import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { currentOwner, ownerAlive, parseEtime } from '../src/processOwner.js';

const NOW = Date.parse('2026-11-09T12:00:00.000Z');

describe('parseEtime', () => {
  it('reads ps etime in its three shapes', () => {
    expect(parseEtime('  05:07\n')).toBe(307);
    expect(parseEtime('02:05:07')).toBe(2 * 3600 + 307);
    expect(parseEtime('3-02:05:07')).toBe(3 * 86_400 + 2 * 3600 + 307);
    expect(parseEtime('')).toBeNull();
    expect(parseEtime('junk')).toBeNull();
  });
});

describe('ownerAlive', () => {
  it('this process is alive; an earlier process that had this pid is not', () => {
    expect(ownerAlive(currentOwner())).toBe(true);
    expect(ownerAlive({ pid: process.pid, startedAt: '2000-01-01T00:00:00.000Z' })).toBe(false);
  });

  it('a process that exited is gone', () => {
    const child = spawnSync(process.execPath, ['-e', '']);
    expect(child.pid).toBeGreaterThan(0);
    expect(ownerAlive({ pid: child.pid as number, startedAt: new Date().toISOString() })).toBe(false);
  });

  it('a live pid that started well after the owner is a reused pid', () => {
    const parent = { pid: process.ppid, startedAt: new Date(NOW - 3_600_000).toISOString() };
    expect(ownerAlive(parent, NOW, () => 3_600)).toBe(true); // started when the owner did
    expect(ownerAlive(parent, NOW, () => 60)).toBe(false); // started a minute ago
    expect(ownerAlive(parent, NOW, () => null)).toBe(true); // ps unavailable: assume alive
  });
});
