import { createHash } from 'node:crypto';
import { withObservedGit } from '../observedGit.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { commandEnv, hubGitArgs, type Exec } from '../exec.js';
import type { TraceStore } from '../store/traceStore.js';
import type { HubConfig } from '../types.js';
import { packageDirs } from '../projects/profile.js';

export class ObservedRepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObservedRepoError';
  }
}

export const OBSERVED_MARKER = 'hub-observed';
export type StateRW = Pick<TraceStore, 'getState' | 'setState'>;

/** hub_state key: message of the last failed `git fetch origin --tags`, '' after a successful one. */
export const TAG_FETCH_ERROR = 'tag_fetch_error';

const GIT_TIMEOUT_MS = 120_000;
const NPM_TIMEOUT_MS = 900_000;

function markerPath(cfg: HubConfig): string {
  return path.join(cfg.observedRepoPath, '.git', OBSERVED_MARKER);
}

/** Throws unless the observed clone carries the hub marker (so it is ours to modify). */
export function assertObservedClone(cfg: HubConfig): void {
  if (!existsSync(markerPath(cfg))) {
    throw new ObservedRepoError(`${cfg.observedRepoPath} is not a hub-owned clone (no .git/${OBSERVED_MARKER}); refusing`);
  }
}

async function run(exec: Exec, cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<string> {
  const argv = cmd === 'git' ? hubGitArgs(args) : args;
  const r = await exec(cmd, argv, { cwd, timeoutMs, env: commandEnv(cmd) });
  if (r.code !== 0) {
    const why = r.timedOut ? 'timed out' : `exit ${String(r.code)}`;
    throw new ObservedRepoError(`${cmd} ${args[0] ?? ''} failed (${why}): ${r.stderr.slice(-500)}`.trim());
  }
  return r.stdout;
}

/** Clone the observed repo if absent; only a directory carrying the hub marker counts as ours. */
export async function ensureObservedClone(cfg: HubConfig, exec: Exec, remoteUrl: string): Promise<'cloned' | 'exists'> {
  if (existsSync(markerPath(cfg))) return 'exists';
  if (existsSync(cfg.observedRepoPath)) {
    throw new ObservedRepoError(`${cfg.observedRepoPath} exists but is not a hub-owned clone (no .git/${OBSERVED_MARKER})`);
  }
  const parent = path.dirname(cfg.observedRepoPath);
  mkdirSync(parent, { recursive: true });
  await run(exec, 'git', ['clone', '--branch', cfg.observedBranch, remoteUrl, cfg.observedRepoPath], parent, GIT_TIMEOUT_MS);
  writeFileSync(markerPath(cfg), `${new Date().toISOString()}\n`);
  return 'cloned';
}

async function installIfNeeded(cfg: HubConfig, exec: Exec, state: StateRW, dir: string): Promise<boolean> {
  const cwd = path.join(cfg.observedRepoPath, dir);
  const lock = path.join(cwd, 'package-lock.json');
  if (!existsSync(lock)) return false;
  const hash = createHash('sha256').update(readFileSync(lock)).digest('hex');
  const key = `deps_hash_${dir}`;
  if (state.getState(key) === hash && existsSync(path.join(cwd, 'node_modules'))) return false;
  await run(exec, 'npm', ['ci'], cwd, NPM_TIMEOUT_MS);
  state.setState(key, hash);
  return true;
}

/** Force the hub clone to origin/<branch>, then reinstall deps whose lockfile changed. */
export async function syncObserved(
  cfg: HubConfig,
  exec: Exec,
  state: StateRW,
): Promise<{ sha: string; installed: string[] }> {
  if (!existsSync(markerPath(cfg))) {
    throw new ObservedRepoError(`${cfg.observedRepoPath} is not a hub-owned clone (no .git/${OBSERVED_MARKER}); refusing to sync`);
  }
  const cwd = cfg.observedRepoPath;
  const b = cfg.observedBranch;
  // Git on the clone is serialised with the worker slots (their fetch, worktree add/remove, push).
  const sha = await withObservedGit(async () => {
    await run(exec, 'git', ['fetch', 'origin', b, '--prune'], cwd, GIT_TIMEOUT_MS);
    // Separate, additive call: tags feed release analysis; never pruned or forced.
    try {
      await run(exec, 'git', ['fetch', 'origin', '--tags'], cwd, GIT_TIMEOUT_MS);
      state.setState(TAG_FETCH_ERROR, '');
    } catch (err) {
      // Non-fatal: without --force git refuses to move a tag that changed on origin ("would clobber"); stale tags
      // only delay release analysis and must never break the sync that reviews and workers depend on.
      // Kept in state so `hub release status` can say why its tags may be stale.
      state.setState(TAG_FETCH_ERROR, err instanceof Error ? err.message : String(err));
    }
    await run(exec, 'git', ['checkout', '--force', '--detach', `origin/${b}`], cwd, GIT_TIMEOUT_MS);
    await run(exec, 'git', ['clean', '-ffd', '-e', 'node_modules'], cwd, GIT_TIMEOUT_MS);
    return (await run(exec, 'git', ['rev-parse', 'HEAD'], cwd, GIT_TIMEOUT_MS)).trim();
  });
  const installed: string[] = [];
  for (const dir of packageDirs(cfg.profile)) {
    if (await installIfNeeded(cfg, exec, state, dir)) installed.push(dir);
  }
  return { sha, installed };
}

/**
 * Worker-card setup: `git fetch origin <branch> --prune` only. It moves origin/<branch> (what worker worktrees are
 * cut from) and never the checkout a running review reads, so it needs no run lock. The caller holds the
 * observed-clone git mutex.
 */
export async function fetchObserved(cfg: HubConfig, exec: Exec): Promise<void> {
  if (!existsSync(markerPath(cfg))) {
    throw new ObservedRepoError(`${cfg.observedRepoPath} is not a hub-owned clone (no .git/${OBSERVED_MARKER}); refusing to fetch`);
  }
  await run(exec, 'git', ['fetch', 'origin', cfg.observedBranch, '--prune'], cfg.observedRepoPath, GIT_TIMEOUT_MS);
}
