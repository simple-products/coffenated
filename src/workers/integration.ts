import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Exec } from '../exec.js';
import { withObservedGit } from '../observedGit.js';
import { runChecksWithRerun, summarizeChecks } from '../reporter/checks.js';
import type { HubConfig } from '../types.js';
import { HUB_IDENTITY } from './cardRun.js';
import { installDeps } from './depCache.js';
import { worktreesRoot } from './paths.js';
import { pushHubBranch } from './push.js';
import { removeWorktree, runCmd } from './worktree.js';

/**
 * Merge as you go: every card whose checks pass is merged into hub/integration right after its push, and new card
 * worktrees start from it, so cards build on each other's work instead of piling up as branches off an old main.
 * hub/integration only moves forward (never force-pushed) and never touches main; the owner (or the Claude session)
 * fast-forwards main to it after the integration checks pass.
 */
export const INTEGRATION_BRANCH = 'hub/integration';
export const INTEGRATION_STATUS_KEY = 'integration_status';
/** Card branches whose merge conflicted, kept for the dashboard (newest last). */
const CONFLICTS_KEPT = 20;

export interface IntegrationStatus {
  /** hub/integration as last pushed. */
  head: string | null;
  /** Cards merged since hub/integration was created. */
  merged: number;
  /** Cards merged since the last integration checks. */
  sinceCheck: number;
  lastCheck: { sha: string; at: string; line: string } | null;
  /** Set when main itself conflicts with hub/integration: integrating stops until someone resolves it. */
  blocked: string | null;
  conflicts: string[];
}

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const EMPTY: IntegrationStatus = { head: null, merged: 0, sinceCheck: 0, lastCheck: null, blocked: null, conflicts: [] };

export function integrationStatus(state: Pick<StateRW, 'getState'>): IntegrationStatus {
  try {
    const raw = state.getState(INTEGRATION_STATUS_KEY);
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<IntegrationStatus>) } : { ...EMPTY };
  } catch {
    return { ...EMPTY };
  }
}

function save(state: StateRW, s: IntegrationStatus): IntegrationStatus {
  state.setState(INTEGRATION_STATUS_KEY, JSON.stringify(s));
  return s;
}

export const integrationDir = (cfg: HubConfig): string => path.join(worktreesRoot(cfg), 'integration');

async function refExists(cfg: HubConfig, exec: Exec, ref: string): Promise<boolean> {
  return runCmd(exec, 'git', ['rev-parse', '--verify', '--quiet', ref], cfg.observedRepoPath).then(() => true, () => false);
}

/** What a new card worktree is cut from: origin/hub/integration once it exists, else origin/<observedBranch>. */
export async function worktreeBase(cfg: HubConfig, exec: Exec): Promise<string> {
  const integration = `origin/${INTEGRATION_BRANCH}`;
  return (await refExists(cfg, exec, `refs/remotes/${integration}`)) ? integration : `origin/${cfg.observedBranch}`;
}

/** The persistent worktree on hub/integration, created from origin's copy (or from main the first time). */
async function ensureWorktree(cfg: HubConfig, exec: Exec): Promise<{ dir: string; gitDir: string }> {
  const dir = integrationDir(cfg);
  if (!existsSync(path.join(dir, '.git'))) {
    mkdirSync(worktreesRoot(cfg), { recursive: true });
    await runCmd(exec, 'git', ['worktree', 'prune'], cfg.observedRepoPath);
    const remote = `refs/remotes/origin/${INTEGRATION_BRANCH}`;
    const from = (await refExists(cfg, exec, remote)) ? `origin/${INTEGRATION_BRANCH}` : `origin/${cfg.observedBranch}`;
    await runCmd(exec, 'git', ['worktree', 'add', '-B', INTEGRATION_BRANCH, dir, from], cfg.observedRepoPath);
  }
  const gitDir = /^gitdir: ((?:\/|[A-Za-z]:\/)[^\n]+)/.exec(readFileSync(path.join(dir, '.git'), 'utf8'))?.[1];
  if (!gitDir) throw new Error('integration worktree has no gitdir');
  return { dir, gitDir };
}

/** `git merge`; on a conflict the merge is aborted (the tree stays clean) and false is returned. */
async function merge(exec: Exec, dir: string, args: string[]): Promise<boolean> {
  try {
    await runCmd(exec, 'git', ['merge', ...args], dir, { env: HUB_IDENTITY });
    return true;
  } catch {
    await runCmd(exec, 'git', ['merge', '--abort'], dir).catch(() => undefined);
    return false;
  }
}

/**
 * Merge the card commit `sha` (branch `branch`) into hub/integration, after bringing in new main commits, and push
 * hub/integration. The caller holds the observed-clone git mutex. 'conflict': the card does not merge (nothing
 * changed); 'blocked': main itself conflicts with hub/integration, so nothing is integrated until that is resolved.
 */
export async function integrate(
  cfg: HubConfig, exec: Exec, state: StateRW, branch: string, sha: string,
): Promise<'merged' | 'conflict' | 'blocked'> {
  const status = integrationStatus(state);
  await runCmd(exec, 'git', ['fetch', 'origin', '--prune'], cfg.observedRepoPath);
  const { dir, gitDir } = await ensureWorktree(cfg, exec);
  if (!(await merge(exec, dir, ['--no-edit', `origin/${cfg.observedBranch}`]))) {
    save(state, { ...status, blocked: `origin/${cfg.observedBranch} conflicts with ${INTEGRATION_BRANCH}; resolve it by hand` });
    return 'blocked';
  }
  // hub/integration can also move outside this worktree (the Claude session merges a card by hand): take those
  // commits first, or the push below is rejected as non-fast-forward.
  const remote = `origin/${INTEGRATION_BRANCH}`;
  if ((await refExists(cfg, exec, `refs/remotes/${remote}`)) && !(await merge(exec, dir, ['--no-edit', remote]))) {
    save(state, { ...status, blocked: `${remote} conflicts with the local ${INTEGRATION_BRANCH}; resolve it by hand` });
    return 'blocked';
  }
  if (!(await merge(exec, dir, ['--no-ff', '-m', `Merge ${branch}`, sha]))) {
    save(state, { ...status, blocked: null, conflicts: [...status.conflicts, branch].slice(-CONFLICTS_KEPT) });
    return 'conflict';
  }
  const pushed = await pushHubBranch(cfg, exec, dir, INTEGRATION_BRANCH, gitDir);
  if (!pushed.ok) throw new Error(`push of ${INTEGRATION_BRANCH} failed: ${pushed.error}`);
  const head = (await runCmd(exec, 'git', ['rev-parse', 'HEAD'], dir)).trim();
  save(state, { ...status, head, merged: status.merged + 1, sinceCheck: status.sinceCheck + 1, blocked: null });
  return 'merged';
}

/** Merges between two runs of the full checks on hub/integration. */
export const INTEGRATION_CHECK_EVERY = 10;
let checking = false;

/**
 * Lint, type-check and tests for both packages (failing test suites rerun once) at the hub/integration head, in a
 * throwaway detached worktree (so merges go on meanwhile), sandboxed like a card's checks. Records the result in the integration status. One run
 * at a time; a call while one runs does nothing.
 */
export async function checkIntegration(
  cfg: HubConfig, exec: Exec, state: StateRW, sandbox: { hubDir: string; dashboardPort: number },
): Promise<void> {
  const start = integrationStatus(state);
  if (checking || !start.head) return;
  checking = true;
  const dir = path.join(worktreesRoot(cfg), 'intcheck');
  try {
    await withObservedGit(async () => {
      if (existsSync(dir)) await removeWorktree(cfg, exec, dir).catch(() => rmSync(dir, { recursive: true, force: true }));
      await runCmd(exec, 'git', ['worktree', 'prune'], cfg.observedRepoPath);
      await runCmd(exec, 'git', ['worktree', 'add', '--detach', dir, start.head!], cfg.observedRepoPath);
    });
    await installDeps(cfg, exec, dir);
    const { report, rerun } = await runChecksWithRerun(dir, exec, {
      sandbox: { writableRoot: dir, hubDir: sandbox.hubDir, dataDir: cfg.dataDir, dashboardPort: sandbox.dashboardPort },
      ...(cfg.profile ? { profile: cfg.profile } : {}),
    });
    const line = summarizeChecks(report, rerun);
    const now = integrationStatus(state);
    save(state, {
      ...now, lastCheck: { sha: start.head!, at: new Date().toISOString(), line },
      sinceCheck: Math.max(0, now.sinceCheck - start.sinceCheck),
    });
  } finally {
    checking = false;
    await withObservedGit(() => removeWorktree(cfg, exec, dir)).catch(() => undefined);
  }
}
