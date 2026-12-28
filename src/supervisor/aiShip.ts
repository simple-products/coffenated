import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Exec } from '../exec.js';
import { withObservedGit } from '../observedGit.js';
import { describeCommand, serveRestart } from '../serviceRestart.js';
import type { HubConfig } from '../types.js';
import { HUB_IDENTITY } from '../workers/cardRun.js';
import { clearHalt } from '../workers/halt.js';
import { integrate, INTEGRATION_BRANCH } from '../workers/integration.js';
import { pushHubBranch } from '../workers/push.js';
import { deleteLocalBranch, removeWorktree, runCmd } from '../workers/worktree.js';
import type { PendingShip } from './aiLedger.js';

/**
 * Shipping a tier 2 fix (F6): push its hub/* branch, merge it into hub/integration, fast-forward main in the local
 * origin repository, restart serve so it runs the fix, resume the worker. Only ever towards a local origin: the
 * supervisor never pushes off this machine.
 */

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

export interface ShipDeps {
  config: HubConfig;
  store: StateRW;
  exec: Exec;
  /** launchctl's gui domain. */
  uid: number;
  /** Which service manager restarts serve (see serveRestart); default this process's platform. */
  platform?: NodeJS.Platform;
}

const LAUNCHCTL_TIMEOUT_MS = 30_000;

/**
 * The observed clone's origin when it is a repository on this machine (an absolute path or file:// URL that exists),
 * else null: a remote origin (Azure) is never pushed to by the supervisor.
 */
export async function localOrigin(config: HubConfig, exec: Exec): Promise<string | null> {
  const url = (await runCmd(exec, 'git', ['remote', 'get-url', 'origin'], config.observedRepoPath).catch(() => '')).trim();
  let p: string | null = null;
  if (url.startsWith('file://')) {
    try { p = fileURLToPath(url); } catch { p = null; }
  } else if (path.isAbsolute(url)) {
    p = url;
  }
  return p && existsSync(p) ? p : null;
}

/**
 * Fast-forward `<observedBranch>` to hub/integration in the local origin. A checked-out main is merged with
 * `--ff-only` only when its tracked files are clean; otherwise (or in a bare repository) the ref is moved with a
 * fast-forward-only `git fetch .`. Returns the new main sha; throws when main cannot fast-forward.
 */
export async function fastForwardMain(config: HubConfig, exec: Exec, origin: string): Promise<string> {
  const main = config.observedBranch;
  const bare = (await runCmd(exec, 'git', ['rev-parse', '--is-bare-repository'], origin)).trim() === 'true';
  const head = bare ? '' : (await runCmd(exec, 'git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], origin).catch(() => '')).trim();
  if (head === main) {
    const dirty = (await runCmd(exec, 'git', ['status', '--porcelain', '--untracked-files=no'], origin)).trim();
    if (dirty !== '') throw new Error(`${main} is checked out in ${origin} with uncommitted changes; fast-forward it by hand`);
    await runCmd(exec, 'git', ['merge', '--ff-only', `refs/heads/${INTEGRATION_BRANCH}`], origin, { env: HUB_IDENTITY });
  } else {
    await runCmd(exec, 'git', ['fetch', '.', `refs/heads/${INTEGRATION_BRANCH}:refs/heads/${main}`], origin);
  }
  return (await runCmd(exec, 'git', ['rev-parse', `refs/heads/${main}`], origin)).trim();
}

export type ShipResult =
  | { ok: true; text: string }
  /** `owner`: nothing went live (not local, conflict): the fix goes to the owner. Else a step after the merge failed. */
  | { ok: false; owner: boolean; text: string };

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Push, integrate, fast-forward main, kickstart serve and resume the worker; `note` records each step. */
export async function shipFix(d: ShipDeps, ship: PendingShip, note: (text: string) => void): Promise<ShipResult> {
  const { config, exec } = d;
  const origin = await localOrigin(config, exec);
  if (!origin) return { ok: false, owner: true, text: 'origin is not a repository on this machine; the supervisor never pushes off it' };
  const pushed = await withObservedGit(() => pushHubBranch(config, exec, ship.dir, ship.branch, ship.gitDir));
  if (!pushed.ok) return { ok: false, owner: true, text: `push of ${ship.branch} failed: ${pushed.error}` };
  note(`pushed ${ship.branch} to the local origin`);
  let merged: Awaited<ReturnType<typeof integrate>>;
  try {
    merged = await withObservedGit(() => integrate(config, exec, d.store, ship.branch, ship.sha));
  } catch (err) {
    return { ok: false, owner: true, text: `merge into ${INTEGRATION_BRANCH} failed: ${errText(err)}` };
  }
  if (merged !== 'merged') return { ok: false, owner: true, text: `not merged into ${INTEGRATION_BRANCH} (${merged})` };
  note(`merged into ${INTEGRATION_BRANCH}`);
  let mainSha: string;
  try {
    mainSha = await fastForwardMain(config, exec, origin);
  } catch (err) {
    return { ok: false, owner: false, text: `merged into ${INTEGRATION_BRANCH}, but ${config.observedBranch} was not fast-forwarded: ${errText(err)}` };
  }
  note(`${config.observedBranch} fast-forwarded to ${mainSha.slice(0, 8)}`);
  const restart = serveRestart(d.uid, d.platform);
  let restarted = restart !== null;
  let why = restart ? '' : `no service manager on ${d.platform ?? process.platform}`;
  for (const c of restart?.commands ?? []) {
    const r = await exec(c.cmd, c.args, { cwd: config.dataDir, timeoutMs: LAUNCHCTL_TIMEOUT_MS }).catch((err: unknown) => ({
      code: 1, stdout: '', stderr: errText(err), timedOut: false,
    }));
    if (r.code !== 0 || r.timedOut) {
      restarted = false;
      why = r.stderr.trim() || `exit ${String(r.code)}`;
      break;
    }
  }
  note(restarted && restart ? `hub serve restarted (${restart.commands.map(describeCommand).join(', then ')})` : `serve restart failed: ${why}`);
  clearHalt(d.store);
  note('worker resumed (halt cleared)');
  await withObservedGit(async () => {
    await removeWorktree(config, exec, ship.dir).catch(() => undefined);
    await deleteLocalBranch(config, exec, ship.branch).catch(() => undefined);
  });
  const line = `shipped ${ship.sha.slice(0, 8)} (${ship.branch}): integrated, ${config.observedBranch} at ${mainSha.slice(0, 8)}, `
    + `${restarted ? 'serve restarted' : 'serve NOT restarted (restart it: hub setup)'}, worker resumed`;
  return restarted ? { ok: true, text: line } : { ok: false, owner: false, text: line };
}
