import { hubGitArgs } from '../exec.js';
import { cachedRead, type GitSnapshot } from './branchGit.js';
import { parseReflog, type Raw } from './branchGraph.js';
import { defaultExec, type ExecFileFn } from './releases.js';

/**
 * Read-only git facts for the Delivery view, from the same repo and refs the Branches tab reads (branchGit.ts): the
 * hub/integration first-parent chain, its commits with line counts, main's commits, main's reflog (each fast-forward)
 * and what integration has that main lacks. Batched calls (each under defaultExec's timeout), cached DELIVERY_CACHE_MS.
 */

export interface LogCommit extends Raw {
  added: number;
  removed: number;
}

export interface MainMove {
  sha: string;
  /** Unix seconds. */
  at: number;
  /** Non-merge commits this move brought to main; null when not counted (before the period, past MAX_MOVE_COUNTS) or git failed. */
  commits: number | null;
}

export interface DeliveryGit {
  /** hub/integration first-parent history, newest first (at most MAX_CHAIN). */
  chain: Raw[];
  /** Commits reachable from hub/integration since the read's start (merges included, without line counts). */
  integration: LogCommit[];
  /** Non-merge commits on main since the read's start. */
  main: LogCommit[];
  /** main's reflog, oldest first. */
  moves: MainMove[];
  /** Commits on hub/integration that main lacks, and the oldest one's commit time (unix seconds). */
  ahead: { commits: number; oldestAt: number | null };
}

export const DELIVERY_CACHE_MS = 60_000;
/** A request waits this long for the first read; a slower one lands in the cache for the next request. */
export const DELIVERY_WAIT_MS = 10_000;
const MAX_CHAIN = 3_000;
const MAX_LOG = 5_000;
const MAX_REFLOG = 300;
/** Main moves whose commit count is asked (one `rev-list` each, newest first). */
const MAX_MOVE_COUNTS = 60;
const US = '\x1f';
const RS = '\x1e';
const FORMAT = `--format=${RS}%H${US}%P${US}%ct${US}%s`;

/** `git log --numstat` with FORMAT: one record per commit, its numstat lines after the header. Binary files count 0. */
export function parseNumstatLog(out: string): LogCommit[] {
  return out.split(RS).filter((rec) => rec.trim() !== '').flatMap((rec) => {
    const [head = '', ...stat] = rec.split('\n');
    const [sha = '', parents = '', at = '0', subject = ''] = head.split(US);
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return [];
    let added = 0;
    let removed = 0;
    for (const line of stat) {
      const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
      if (!m) continue;
      added += m[1] === '-' ? 0 : Number(m[1]);
      removed += m[2] === '-' ? 0 : Number(m[2]);
    }
    return [{ sha, parents: parents.split(' ').filter(Boolean), at: Number(at) || 0, subject, added, removed }];
  });
}

async function git(exec: ExecFileFn, repo: string, args: string[]): Promise<string> {
  return (await exec('git', hubGitArgs(args), { cwd: repo })).stdout;
}

async function readMoves(exec: ExecFileFn, snap: GitSnapshot, sinceSec: number): Promise<MainMove[]> {
  const out = await git(exec, snap.repo, ['log', '-g', '--date=unix', '--format=%H %gd', `--max-count=${MAX_REFLOG}`, snap.mainRef])
    .catch(() => '');
  const entries = parseReflog(out).reverse(); // oldest first
  // The oldest entry is where the ref was created (or where the kept reflog starts), not a move.
  const moves = entries.slice(1).map((e, i) => ({ ...e, prev: (entries[i] as { sha: string }).sha }))
    .filter((e) => e.prev !== e.sha);
  return Promise.all(moves.map(async ({ sha, at, prev }, i) => {
    if (at < sinceSec || i < moves.length - MAX_MOVE_COUNTS) return { sha, at, commits: null };
    const n = (await git(exec, snap.repo, ['rev-list', '--count', '--no-merges', `${prev}..${sha}`]).catch(() => '')).trim();
    return { sha, at, commits: /^\d+$/.test(n) ? Number(n) : null };
  }));
}

/** Uncached read since `sinceSec` (0 = all, capped by MAX_LOG). Throws when hub/integration cannot be read. */
export async function readDeliveryGit(exec: ExecFileFn, snap: GitSnapshot, sinceSec: number): Promise<DeliveryGit> {
  const since = sinceSec > 0 ? [`--since=${sinceSec}`] : [];
  const [chain, integration, main, moves, ahead] = await Promise.all([
    git(exec, snap.repo, ['log', '--first-parent', FORMAT, `--max-count=${MAX_CHAIN}`, snap.integrationRef]),
    git(exec, snap.repo, ['log', '--numstat', FORMAT, `--max-count=${MAX_LOG}`, ...since, snap.integrationRef]),
    snap.integration.main
      ? git(exec, snap.repo, ['log', '--no-merges', '--numstat', FORMAT, `--max-count=${MAX_LOG}`, ...since, snap.mainRef])
      : Promise.resolve(''),
    readMoves(exec, snap, sinceSec),
    snap.integration.main
      ? git(exec, snap.repo, ['log', '--format=%ct', `--max-count=${MAX_LOG}`, `${snap.mainRef}..${snap.integrationRef}`])
      : Promise.resolve(''),
  ]);
  const times = ahead.split('\n').map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return {
    chain: parseNumstatLog(chain), integration: parseNumstatLog(integration), main: parseNumstatLog(main), moves,
    ahead: { commits: times.length, oldestAt: times.length ? Math.min(...times) : null },
  };
}

/** Cached read (DELIVERY_CACHE_MS) per repo and period key; null when git cannot say. */
export async function deliveryGit(
  snap: GitSnapshot | null, periodKey: string, sinceSec: number, now: Date, exec: ExecFileFn = defaultExec,
): Promise<DeliveryGit | null> {
  if (!snap || !snap.integration.head) return null;
  const key = `delivery\0${snap.repo}\0${snap.integrationRef}\0${periodKey}`;
  return cachedRead(key, now, () => readDeliveryGit(exec, snap, sinceSec), DELIVERY_WAIT_MS, DELIVERY_CACHE_MS);
}
