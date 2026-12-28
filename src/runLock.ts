import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { uptime } from 'node:os';
import path from 'node:path';

const MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Lock files this process currently holds (by resolved path); in-process re-entry is refused via this set. */
const held = new Set<string>();

export interface RunLock {
  release(): void;
}

interface Holder {
  pid: number;
  atMs: number;
}

function readHolder(file: string): Holder | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; at?: unknown } | null;
    const pid = parsed?.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    const atMs = typeof parsed?.at === 'string' ? Date.parse(parsed.at) : NaN;
    return { pid, atMs };
  } catch {
    return null;
  }
}

function holderPid(file: string): number | null {
  return readHolder(file)?.pid ?? null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryCreate(file: string): boolean {
  try {
    const fd = openSync(file, 'wx');
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function remove(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * A lock is stale when unparseable, its pid is dead, it carries our pid but this process does not hold it
 * (pid reused after a reboot/crash), it was written before the last boot, or it is older than 6 hours.
 */
function isStale(file: string): boolean {
  const h = readHolder(file);
  if (h === null || !alive(h.pid) || h.pid === process.pid) return true;
  if (Number.isNaN(h.atMs)) return false;
  const now = Date.now();
  return h.atMs < now - uptime() * 1000 || h.atMs < now - MAX_AGE_MS;
}

/** Who holds the run lock file now (pid, and when it was taken), or null when there is none or it is unreadable. */
export function runLockHolder(dataDir: string): { pid: number; at: string | null } | null {
  const h = readHolder(path.resolve(dataDir, 'run.lock'));
  return h ? { pid: h.pid, at: Number.isNaN(h.atMs) ? null : new Date(h.atMs).toISOString() } : null;
}

/** Cross-process lock so only one review runs at a time; a stale lock is replaced once. */
export function acquireRunLock(dataDir: string): RunLock | null {
  mkdirSync(dataDir, { recursive: true });
  const file = path.resolve(dataDir, 'run.lock');
  if (held.has(file)) return null;
  if (!tryCreate(file)) {
    if (!isStale(file)) return null;
    remove(file);
    if (!tryCreate(file)) return null;
  }
  held.add(file);
  return {
    release() {
      if (!held.delete(file)) return;
      if (holderPid(file) === process.pid) remove(file);
    },
  };
}
