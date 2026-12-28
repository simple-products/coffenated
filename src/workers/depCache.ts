import { createHash } from 'node:crypto';
import { cp } from 'node:fs/promises';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Exec } from '../exec.js';
import type { HubConfig } from '../types.js';
import { runCmd } from './worktree.js';
import { packageDirs } from '../projects/profile.js';

const NPM_TIMEOUT_MS = 900_000;
const CLONE_TIMEOUT_MS = 300_000;
/** A cache entry used this recently is never pruned: a running card's node_modules links into it. */
export const PRUNE_MIN_IDLE_MS = 2 * 3_600_000;
/** Package directories of the project (its profile), relative to the repository root. */
const depDirs = (cfg: HubConfig): string[] => packageDirs(cfg.profile);

/** A package directory as one path segment for cache entry names: `.` -> `root`, `a/b` -> `a__b`. */
export const cacheName = (sub: string): string => (sub === '.' ? 'root' : sub.split('/').join('__'));
/** Cached installs kept per package (the newest by last use); older lockfiles are removed. */
export const DEP_CACHE_KEEP = 2;
/** Written last: a cache dir without it is a half-finished copy and is never linked or cloned from. */
const COMPLETE = '.hub-complete';

const cacheRoot = (cfg: HubConfig): string => path.join(cfg.dataDir, 'depcache');

/** One cache entry per package, lockfile content and Node build (native modules differ between Node versions). */
function cacheDir(cfg: HubConfig, sub: string, lockfile: string): string {
  const key = createHash('sha256').update(readFileSync(lockfile)).update(`${process.version} ${process.platform} ${process.arch}`)
    .digest('hex').slice(0, 16);
  return path.join(cacheRoot(cfg), `${cacheName(sub)}-${key}`);
}

/**
 * macOS: `cp -cR`, an APFS clone, instant and copy-on-write, so a worker editing its node_modules never touches the
 * cache. Elsewhere (no `cp -c`): a plain recursive copy, links kept as they are.
 */
const clone = async (exec: Exec, from: string, to: string): Promise<void> => {
  if (process.platform === 'darwin') {
    await runCmd(exec, 'cp', ['-cR', from, to], path.dirname(to), { timeoutMs: CLONE_TIMEOUT_MS });
    return;
  }
  await cp(from, to, { recursive: true, verbatimSymlinks: true });
};

/**
 * Link type for `from`: Windows needs a junction for a directory (no privilege needed, absolute target) and a file
 * symlink otherwise; other platforms infer it.
 */
const linkType = (from: string): 'junction' | 'file' | undefined =>
  process.platform !== 'win32' ? undefined : lstatSync(from).isDirectory() ? 'junction' : 'file';

/**
 * A card's node_modules: a real directory (tools write .vite, .vite-temp and .cache there) whose packages are symlinks
 * into the cache entry. Linking ~650 entries takes milliseconds; cloning the 90,000 files took minutes under load, and
 * the sandbox lets a card read the cache but never write it. Dot entries other than .bin are not linked.
 */
function linkNodeModules(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name.startsWith('.') && name !== '.bin') continue;
    symlinkSync(path.join(from, name), path.join(to, name), linkType(path.join(from, name)));
  }
}

/** Keep the DEP_CACHE_KEEP most recently used entries of `sub` (and any used within PRUNE_MIN_IDLE_MS). */
function prune(cfg: HubConfig, sub: string): void {
  const root = cacheRoot(cfg);
  const entries = readdirSync(root)
    .filter((d) => d.length === cacheName(sub).length + 17 && d.startsWith(`${cacheName(sub)}-`) && /-[0-9a-f]{16}$/.test(d))
    .map((d) => ({ dir: path.join(root, d), used: statSync(path.join(root, d)).mtimeMs }))
    .sort((a, b) => b.used - a.used);
  const idleBefore = Date.now() - PRUNE_MIN_IDLE_MS;
  for (const e of entries.slice(DEP_CACHE_KEEP)) if (e.used < idleBefore) rmSync(e.dir, { recursive: true, force: true });
}

/** After a real `npm ci`, keep a clone of the result; another slot filling the same entry first is fine. */
async function fill(cfg: HubConfig, exec: Exec, cwd: string, entry: string): Promise<void> {
  if (!existsSync(path.join(cwd, 'node_modules'))) return;
  const tmp = `${entry}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(tmp, { recursive: true });
    await clone(exec, path.join(cwd, 'node_modules'), path.join(tmp, 'node_modules'));
    writeFileSync(path.join(tmp, COMPLETE), new Date().toISOString());
    if (!existsSync(entry)) renameSync(tmp, entry);
  } catch {
    // No cache this time; the next card runs npm ci again.
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Packages of `dir` (frontend/, backend/) with a lockfile but no complete cache entry: the next card runs npm ci. */
export function depCacheMissing(cfg: HubConfig, dir: string): string[] {
  return depDirs(cfg).filter((sub) => {
    const lockfile = path.join(dir, sub, 'package-lock.json');
    return existsSync(lockfile) && !existsSync(path.join(cacheDir(cfg, sub, lockfile), COMPLETE));
  });
}

/**
 * node_modules for frontend/ and backend/ of a worktree, where a lockfile exists: linked to the cache entry for
 * that exact lockfile (see linkNodeModules), else `npm ci` (which then fills the cache). A failed link falls back to
 * `npm ci`. The card that runs `npm ci` keeps a real, writable node_modules; later cards share the cached one read-only.
 */
export async function installDeps(cfg: HubConfig, exec: Exec, dir: string): Promise<void> {
  mkdirSync(cacheRoot(cfg), { recursive: true });
  for (const sub of depDirs(cfg)) {
    const cwd = path.join(dir, sub);
    const lockfile = path.join(cwd, 'package-lock.json');
    if (!existsSync(lockfile)) continue;
    const entry = cacheDir(cfg, sub, lockfile);
    const target = path.join(cwd, 'node_modules');
    if (existsSync(path.join(entry, COMPLETE))) {
      try {
        linkNodeModules(path.join(entry, 'node_modules'), target);
        const now = new Date();
        utimesSync(entry, now, now);
        continue;
      } catch {
        rmSync(target, { recursive: true, force: true });
      }
    }
    await runCmd(exec, 'npm', ['ci'], cwd, { timeoutMs: NPM_TIMEOUT_MS });
    await fill(cfg, exec, cwd, entry);
    prune(cfg, sub);
  }
}
