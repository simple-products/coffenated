import { commandEnv, hubGitArgs, type Exec, type ExecResult } from '../exec.js';
import { RELEASE_TAG_RE } from '../release/semver.js';
import { assertObservedClone } from '../reporter/observed.js';
import type { HubConfig } from '../types.js';
import path from 'node:path';
import { isHubBranch, isUnderWorktrees, realish } from './paths.js';

export class PushRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushRefusedError';
  }
}

const PUSH_TIMEOUT_MS = 120_000;
const MAX_ERROR_CHARS = 1000;

/** `<observed>/.git/worktrees/<name>`: absolute, normalised, exactly one level below the admin root. */
function isWorktreeAdminDir(cfg: HubConfig, gitDir: string): boolean {
  if (!path.isAbsolute(gitDir) || gitDir.split('/').some((seg) => seg === '..' || seg === '.')) return false;
  const adminRoot = path.join(cfg.observedRepoPath, '.git', 'worktrees');
  return realish(path.dirname(gitDir)) === realish(adminRoot);
}

function assertPushable(cfg: HubConfig, dir: string, branch: string, gitDir: string | undefined): void {
  if (!isHubBranch(branch)) throw new PushRefusedError(`refusing to push branch "${branch}": only hub/* branches`);
  if (!isUnderWorktrees(cfg, dir)) {
    throw new PushRefusedError(`refusing to push from ${dir}: not under ${cfg.dataDir}/worktrees/`);
  }
  if (gitDir !== undefined && !isWorktreeAdminDir(cfg, gitDir)) {
    throw new PushRefusedError(`refusing to push with git dir ${gitDir}: not a worktree of the observed clone`);
  }
}

export type PushResult = { ok: true } | { ok: false; error: string };

function pushResult(r: ExecResult): PushResult {
  if (r.code === 0 && !r.timedOut) return { ok: true };
  const why = r.stderr.trim() || `exit ${String(r.code)}`;
  return { ok: false, error: `${r.timedOut ? 'timed out: ' : ''}${why}`.slice(-MAX_ERROR_CHARS) };
}

/**
 * One of the ONLY two push paths in the hub (the other is pushReleaseTag). It pushes one
 * `refs/heads/hub/<name>` to the same name on origin: no push flags, no `+`, never main, never from
 * outside `<dataDir>/worktrees/`. The only
 * extras are `-c` options (hooks and fsmonitor off, push.followTags=false) and, when `gitDir` is given (the
 * worktree's admin dir recorded at creation), `--git-dir`/`--work-tree` so the agent-editable `.git` file is
 * never read.
 */
export async function pushHubBranch(
  cfg: HubConfig,
  exec: Exec,
  dir: string,
  branch: string,
  gitDir?: string,
): Promise<PushResult> {
  assertPushable(cfg, dir, branch, gitDir);
  const ref = `refs/heads/${branch}`;
  const repo = gitDir === undefined ? [] : ['--git-dir', gitDir, '--work-tree', dir];
  const args = hubGitArgs(['-c', 'push.followTags=false', ...repo, 'push', 'origin', `${ref}:${ref}`]);
  return pushResult(await exec('git', args, { cwd: dir, timeoutMs: PUSH_TIMEOUT_MS, env: commandEnv('git') }));
}

/**
 * The other of the ONLY two push paths (with pushHubBranch). It pushes one strict `vX.Y.Z` release tag,
 * `refs/tags/<tag>` to the same name on origin, from the marker-checked observed clone: no push flags, no `+`,
 * nothing else (push.followTags=false). The tag is created by the hub in that clone, never by an agent.
 */
export async function pushReleaseTag(cfg: HubConfig, exec: Exec, tag: string): Promise<PushResult> {
  if (!RELEASE_TAG_RE.test(tag)) throw new PushRefusedError(`refusing to push tag "${tag}": only vX.Y.Z release tags`);
  assertObservedClone(cfg);
  const ref = `refs/tags/${tag}`;
  const args = hubGitArgs(['-c', 'push.followTags=false', 'push', 'origin', `${ref}:${ref}`]);
  const env = commandEnv('git');
  return pushResult(await exec('git', args, { cwd: cfg.observedRepoPath, timeoutMs: PUSH_TIMEOUT_MS, env }));
}
