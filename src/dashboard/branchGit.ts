import { existsSync } from 'node:fs';
import path from 'node:path';
import { hubGitArgs } from '../exec.js';
import type { BranchGit } from './branchStage.js';
import { defaultExec, type ExecFileFn } from './releases.js';

/**
 * Read-only git facts for the Branches tab, in a few batched `git for-each-ref` calls (ahead-behind does the ancestry
 * checks for every branch at once), cached for CACHE_MS. Never fetches or writes: it reads the repo the observed clone
 * pushes to when that is a local folder (where the Claude session moves main), else the observed clone's
 * origin/* refs. Running cards' branches exist only in the observed clone, so its local hub/* heads are read too.
 */

export interface IntegrationGit {
  /** hub/integration and main tips; null when the ref is missing. */
  head: string | null;
  main: string | null;
  /** Commits on hub/integration that main lacks ("main is N behind"), and the reverse. */
  ahead: number | null;
  behind: number | null;
}

export interface GitSnapshot {
  /** Pushed branches (origin), by short name `hub/…`. */
  shared: Map<string, BranchGit>;
  /** Local hub/* heads of the observed clone (a running card's branch before its push). */
  local: Map<string, BranchGit>;
  integration: IntegrationGit;
  source: 'origin' | 'observed';
  /** Where the shared refs were read, and their full names there (the graph reads the same repo). */
  repo: string;
  integrationRef: string;
  mainRef: string;
  checkedAt: string;
}

export const CACHE_MS = 30_000;
/** A dashboard request waits at most this long for git; a slower refresh lands in the cache for the next one. */
export const WAIT_MS = 4_000;
const INTEGRATION = 'hub/integration';

interface Layout {
  repo: string;
  patterns: string[];
  integrationRef: string;
  mainRef: string;
}

interface RefLine {
  ref: string;
  sha: string;
  at: string | null;
}

async function git(exec: ExecFileFn, repo: string, args: string[]): Promise<string> {
  return (await exec('git', hubGitArgs(args), { cwd: repo })).stdout;
}

async function listRefs(exec: ExecFileFn, l: Layout): Promise<RefLine[]> {
  const out = await git(exec, l.repo, [
    'for-each-ref', '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)', ...l.patterns, l.integrationRef, l.mainRef,
  ]);
  return out.split('\n').map((line) => line.replace(/\r$/, '').split('\t'))
    .filter((p) => p.length === 3 && p[0] !== '' && /^[0-9a-f]{40,64}$/.test(p[1] ?? ''))
    .map(([ref, sha, at]) => ({ ref: ref as string, sha: sha as string, at: at || null }));
}

type AB = [number, number] | null;
const parseAB = (s: string | undefined): AB => {
  const m = /^(\d+) (\d+)$/.exec(s ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
};

/** ahead-behind of every listed ref against the integration and main refs that exist (one call). */
async function aheadBehind(exec: ExecFileFn, l: Layout, refs: Set<string>): Promise<Map<string, { int: AB; main: AB }>> {
  const targets = [l.integrationRef, l.mainRef].map((r) => (refs.has(r) ? `%(ahead-behind:${r})` : '-'));
  const out = await git(exec, l.repo, ['for-each-ref', `--format=%(refname)%09${targets.join('%09')}`, ...l.patterns, l.integrationRef, l.mainRef]);
  const map = new Map<string, { int: AB; main: AB }>();
  for (const line of out.split('\n')) {
    const [ref, a, b] = line.replace(/\r$/, '').split('\t');
    if (ref) map.set(ref, { int: parseAB(a), main: parseAB(b) });
  }
  return map;
}

const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/origin/';

interface RepoRead {
  /** By full ref name. */
  byRef: Map<string, BranchGit>;
  integration: IntegrationGit;
}

/** One repo: list the refs, then (if ahead-behind works) their ancestry against hub/integration and main. */
async function readRepo(exec: ExecFileFn, l: Layout): Promise<RepoRead> {
  const lines = await listRefs(exec, l);
  const refs = new Set(lines.map((r) => r.ref));
  const ab = refs.has(l.integrationRef) || refs.has(l.mainRef)
    ? await aheadBehind(exec, l, refs).catch(() => new Map<string, { int: AB; main: AB }>())
    : new Map<string, { int: AB; main: AB }>();
  const byRef = new Map<string, BranchGit>();
  for (const r of lines) {
    if (r.ref === l.integrationRef || r.ref === l.mainRef) continue;
    const f = ab.get(r.ref);
    byRef.set(r.ref, {
      sha: r.sha, committedAt: r.at, ahead: f?.int ? f.int[0] : null,
      inIntegration: f?.int ? f.int[0] === 0 : null, onMain: f?.main ? f.main[0] === 0 : null,
    });
  }
  const int = lines.find((r) => r.ref === l.integrationRef);
  const intAB = ab.get(l.integrationRef)?.main ?? null;
  return {
    byRef,
    integration: {
      head: int?.sha ?? null, main: lines.find((r) => r.ref === l.mainRef)?.sha ?? null,
      ahead: intAB ? intAB[0] : null, behind: intAB ? intAB[1] : null,
    },
  };
}

/** Refs under `prefix` into `into`, by short name (`hub/…`), skipping hub/integration itself. */
function collect(byRef: Map<string, BranchGit> | undefined, prefix: string, into: Map<string, BranchGit>): void {
  for (const [ref, g] of byRef ?? []) {
    const name = ref.slice(prefix.length);
    if (ref.startsWith(prefix) && name !== INTEGRATION) into.set(name, g);
  }
}

/** The observed clone's origin when it is a local folder (absolute path or file:// URL), else null. */
async function localOrigin(exec: ExecFileFn, observed: string): Promise<string | null> {
  const url = (await git(exec, observed, ['config', '--get', 'remote.origin.url']).catch(() => '')).trim();
  const dir = url.startsWith('file://') ? url.slice('file://'.length) : url;
  return dir !== '' && path.isAbsolute(dir) && existsSync(dir) ? dir : null;
}

/** Uncached read. Throws only when no repo can be read at all. */
export async function readGitSnapshot(exec: ExecFileFn, observed: string, mainBranch: string, now: Date): Promise<GitSnapshot> {
  const origin = await localOrigin(exec, observed);
  const remoteRefs = { integrationRef: `refs/remotes/origin/${INTEGRATION}`, mainRef: `refs/remotes/origin/${mainBranch}` };
  const observedRead = readRepo(exec, {
    repo: observed, ...remoteRefs,
    patterns: origin ? ['refs/heads/hub'] : ['refs/heads/hub', 'refs/remotes/origin/hub'],
  });
  const originRead = origin
    ? readRepo(exec, { repo: origin, patterns: ['refs/heads/hub'], integrationRef: `refs/heads/${INTEGRATION}`, mainRef: `refs/heads/${mainBranch}` })
    : null;
  const [obs, org] = await Promise.all([observedRead.catch(() => null), originRead?.catch(() => null) ?? null]);
  if (!obs && !org) throw new Error('git refs could not be read');
  const local = new Map<string, BranchGit>();
  const shared = new Map<string, BranchGit>();
  collect(obs?.byRef, HEADS, local);
  collect(org ? org.byRef : obs?.byRef, org ? HEADS : REMOTES, shared);
  const integration = org?.integration ?? obs?.integration ?? { head: null, main: null, ahead: null, behind: null };
  const refs = org && origin
    ? { repo: origin, integrationRef: `refs/heads/${INTEGRATION}`, mainRef: `refs/heads/${mainBranch}` }
    : { repo: observed, ...remoteRefs };
  return { shared, local, integration, source: org ? 'origin' : 'observed', ...refs, checkedAt: now.toISOString() };
}

interface CacheEntry {
  at: number;
  value: unknown;
  pending: Promise<unknown> | null;
}
const cache = new Map<string, CacheEntry>();

/** Forget the cached reads (tests). */
export function clearGitCache(): void {
  cache.clear();
}

/**
 * `read()` cached per key for CACHE_MS; null when it fails. Waits at most WAIT_MS for a refresh; past that it answers
 * with the previous value (or null) and the refresh fills the cache when it lands. One read per key at a time.
 * `ttlMs` (default CACHE_MS) is how long a value is reused for this key.
 */
export async function cachedRead<T>(
  key: string, now: Date, read: () => Promise<T>, waitMs = WAIT_MS, ttlMs = CACHE_MS,
): Promise<T | null> {
  const nowMs = now.getTime();
  if (cache.size > 64) for (const [k, e] of cache) if (e.pending === null && nowMs - e.at >= Math.max(CACHE_MS, ttlMs)) cache.delete(k);
  const hit = cache.get(key);
  if (hit && hit.pending === null && nowMs - hit.at < ttlMs) return hit.value as T | null;
  const entry: CacheEntry = hit ?? { at: 0, value: null, pending: null };
  cache.set(key, entry);
  if (!entry.pending) {
    entry.pending = read().catch(() => null).then((v) => {
      entry.value = v;
      entry.at = nowMs;
      entry.pending = null;
      return v;
    });
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), waitMs); });
  const got = await Promise.race([entry.pending, timeout]);
  clearTimeout(timer);
  return (got === 'timeout' ? entry.value : got) as T | null;
}

/** Cached snapshot (see cachedRead), or null when git is unavailable. */
export async function gitSnapshot(
  observed: string, mainBranch: string, now: Date, exec: ExecFileFn = defaultExec,
): Promise<GitSnapshot | null> {
  return cachedRead(`snapshot\0${observed}\0${mainBranch}`, now, () => readGitSnapshot(exec, observed, mainBranch, now));
}
