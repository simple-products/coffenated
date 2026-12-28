import { spawnSync } from 'node:child_process';
import type { BranchIntegration } from '../approvals/cardDeps.js';
import { commandEnv, hubGitArgs } from '../exec.js';
import { INTEGRATION_BRANCH } from './integration.js';

/** Runs `git <args>` in `cwd`: its exit code (null when git could not run or timed out). */
export type GitStatusFn = (args: string[], cwd: string) => number | null;

const GIT_TIMEOUT_MS = 5_000;

const spawnGit: GitStatusFn = (args, cwd) => {
  const r = spawnSync('git', hubGitArgs(args), { cwd, env: commandEnv('git'), timeout: GIT_TIMEOUT_MS, stdio: 'ignore' });
  return r.error ? null : r.status;
};

/** The first of `refs` that exists in the repo, or null. */
function firstRef(git: GitStatusFn, repo: string, refs: string[]): string | null {
  return refs.find((ref) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo) === 0) ?? null;
}

/**
 * Is `branch` an ancestor of hub/integration in the observed clone? Read-only. Looks at the local heads first (the
 * worker's branch and the integration worktree's hub/integration), then origin's copies. 'unknown' when there is no
 * hub/integration yet or git fails.
 */
export function branchIntegration(repo: string, branch: string, git: GitStatusFn = spawnGit): BranchIntegration {
  const integration = firstRef(git, repo, [`refs/heads/${INTEGRATION_BRANCH}`, `refs/remotes/origin/${INTEGRATION_BRANCH}`]);
  if (!integration) return 'unknown';
  const tip = firstRef(git, repo, [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]);
  if (!tip) return 'missing';
  const code = git(['merge-base', '--is-ancestor', tip, integration], repo);
  return code === 0 ? 'merged' : code === 1 ? 'not merged' : 'unknown';
}
