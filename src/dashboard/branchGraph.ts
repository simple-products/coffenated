import { hubGitArgs } from '../exec.js';
import { cachedRead, type GitSnapshot } from './branchGit.js';
import { defaultExec, type ExecFileFn } from './releases.js';

/**
 * Branch topology for the Branches tab's git-flow diagram: hub/integration's first-parent history in the window, where
 * main was moved (its reflog), and for each card branch the integration commit it forked from, its own commits, and the
 * integration commit that merged it. Read-only, four batched git calls, cached like the snapshot (branchGit.ts).
 */

export interface ChainNode {
  sha: string;
  at: number;
  subject: string;
  /** card: `Merge hub/<branch>`; sync: any other merge (main or origin/hub/integration brought in); direct: a plain commit. */
  kind: 'card' | 'sync' | 'direct';
  branch: string | null;
  tags: string[];
}

export interface MainNode {
  sha: string;
  at: number;
  tags: string[];
  head: boolean;
  /** main was moved to this integration commit, or (beforeIndex) a main commit integration merged at that node. */
  chainIndex: number | null;
  beforeIndex: number | null;
  /** The integration node that merged this main commit in (a main-into-integration sync), or null. */
  mergedAt: number | null;
}

export interface GraphCommit { sha: string; at: number; subject: string }

export interface GraphLane {
  branch: string;
  tip: string;
  /** Integration node it was cut from; null: before the window. */
  forkIndex: number | null;
  /** Integration node that merged it; null: not merged. */
  mergeIndex: number | null;
  /** worker: the merge is `Merge <branch>`; other: it came in through another merge (by hand). */
  mergedVia: 'worker' | 'other' | null;
  /** Its own commits, oldest first (at most COMMITS_KEPT); `total` counts them all. */
  commits: GraphCommit[];
  total: number;
}

export interface BranchGraph {
  chain: ChainNode[];
  main: MainNode[];
  lanes: GraphLane[];
  /** The chain was cut at MAX_CHAIN nodes (the window holds more). */
  truncated: boolean;
}

export const MAX_CHAIN = 150;
const MAX_LOG = 5_000;
const COMMITS_KEPT = 20;
const US = '\x1f';
const RS = '\x1e';
const LOG_FORMAT = `--format=%H${US}%P${US}%ct${US}%s${RS}`;

export interface Raw { sha: string; parents: string[]; at: number; subject: string }

export function parseLog(out: string): Raw[] {
  return out.split(RS).map((rec) => rec.replace(/^\n+/, '')).filter(Boolean).map((rec) => {
    const [sha = '', parents = '', at = '0', subject = ''] = rec.split(US);
    return { sha, parents: parents.split(' ').filter(Boolean), at: Number(at) || 0, subject };
  }).filter((r) => /^[0-9a-f]{7,64}$/.test(r.sha));
}

/** `sha main@{1795664316}` lines of `git log -g --date=unix --format=%H %gd`. */
export function parseReflog(out: string): Array<{ sha: string; at: number }> {
  return out.split('\n').map((l) => /^([0-9a-f]{40,64}) \S+@\{(\d+)\}/.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null).map((m) => ({ sha: m[1] as string, at: Number(m[2]) }));
}

/** `tag␟object␟peeled` lines → sha → tag names. */
export function parseTags(out: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const line of out.split('\n')) {
    const [tag, obj, peeled] = line.split(US);
    const sha = peeled || obj;
    if (!tag || !sha) continue;
    map.set(sha, [...(map.get(sha) ?? []), tag]);
  }
  return map;
}

const CARD_MERGE = /^Merge (hub\/\S+)$/;

export function chainNodes(firstParent: Raw[], tags: Map<string, string[]>): ChainNode[] {
  return [...firstParent].reverse().map((r) => {
    const branch = CARD_MERGE.exec(r.subject)?.[1] ?? null;
    const kind = r.parents.length > 1 ? (branch ? 'card' : 'sync') : 'direct';
    return { sha: r.sha, at: r.at, subject: r.subject, kind, branch: kind === 'card' ? branch : null, tags: tags.get(r.sha) ?? [] };
  });
}

/** sha → index of the chain merge that brought it in (oldest merge first, so each commit belongs to its first). */
export function broughtBy(chain: ChainNode[], commits: Map<string, Raw>): Map<string, number> {
  const onChain = new Set(chain.map((c) => c.sha));
  const by = new Map<string, number>();
  chain.forEach((node, i) => {
    const stack = [...(commits.get(node.sha)?.parents.slice(1) ?? [])];
    while (stack.length) {
      const sha = stack.pop() as string;
      if (onChain.has(sha) || by.has(sha) || !commits.has(sha)) continue;
      by.set(sha, i);
      stack.push(...(commits.get(sha)?.parents ?? []));
    }
  });
  return by;
}

interface Ctx { chainIndex: Map<string, number>; commits: Map<string, Raw>; by: Map<string, number>; mainShas: Set<string> }

/** A lane: walk back from the tip over its own commits to the integration node it forked from. */
function lane(ctx: Ctx, chain: ChainNode[], branch: string, tip: string): GraphLane | null {
  const direct = ctx.chainIndex.get(tip);
  if (direct === undefined && !ctx.commits.has(tip)) return null; // older than the window
  const mergeIndex = direct ?? ctx.by.get(tip) ?? null;
  const own: Raw[] = [];
  let fork: number | null = null;
  const seen = new Set<string>();
  const stack = direct === undefined ? [tip] : [];
  while (stack.length) {
    const sha = stack.pop() as string;
    if (seen.has(sha)) continue;
    seen.add(sha);
    const onChain = ctx.chainIndex.get(sha);
    const other = ctx.by.get(sha);
    const r = ctx.commits.get(sha);
    // The base: an integration node, a commit an earlier merge brought in, or a main commit (cut from main itself).
    const base = onChain ?? (other !== undefined && other !== mergeIndex ? other - 1 : undefined);
    if (base !== undefined || (ctx.mainShas.has(sha) && sha !== tip)) {
      fork = Math.max(fork ?? -1, base ?? -1);
      continue;
    }
    if (!r) continue; // before the window
    own.push(r);
    stack.push(...r.parents);
  }
  own.sort((a, b) => a.at - b.at);
  const subject = mergeIndex === null ? null : chain[mergeIndex]?.subject;
  return {
    branch, tip, forkIndex: fork !== null && fork >= 0 ? fork : null, mergeIndex,
    mergedVia: mergeIndex === null ? null : subject === `Merge ${branch}` ? 'worker' : 'other',
    commits: own.slice(-COMMITS_KEPT).map((r) => ({ sha: r.sha, at: r.at, subject: r.subject })), total: own.length,
  };
}

function mainNodes(ctx: Ctx, chain: ChainNode[], reflog: Array<{ sha: string; at: number }>, head: string | null, tags: Map<string, string[]>, fromSec: number): MainNode[] {
  const entries = reflog.filter((e) => e.at >= fromSec);
  if (head && !entries.some((e) => e.sha === head)) entries.unshift({ sha: head, at: chain.at(-1)?.at ?? 0 });
  const seen = new Set<string>();
  return entries.filter((e) => !seen.has(e.sha) && seen.add(e.sha)).map((e) => {
    const chainIndex = ctx.chainIndex.get(e.sha) ?? null;
    const by = ctx.by.get(e.sha);
    const later = chain.findIndex((c) => c.at >= e.at);
    return {
      sha: e.sha, at: e.at, tags: tags.get(e.sha) ?? [], head: e.sha === head, chainIndex,
      beforeIndex: chainIndex !== null ? null : by ?? (later >= 0 ? later : null),
      mergedAt: chainIndex === null ? by ?? null : null,
    };
  }).sort((a, b) => a.at - b.at);
}

export interface GraphInput {
  firstParent: Raw[];
  log: Raw[];
  reflog: Array<{ sha: string; at: number }>;
  tags: Map<string, string[]>;
  tips: Array<{ branch: string; sha: string }>;
  mainHead: string | null;
  fromSec: number;
}

/** Pure: the topology from parsed git output (newest-first first-parent list, any-order log). */
export function buildGraph(input: GraphInput): BranchGraph {
  const chain = chainNodes(input.firstParent, input.tags);
  const commits = new Map(input.log.map((r) => [r.sha, r]));
  for (const r of input.firstParent) if (!commits.has(r.sha)) commits.set(r.sha, r);
  const ctx: Ctx = {
    chainIndex: new Map(chain.map((c, i) => [c.sha, i])), commits, by: broughtBy(chain, commits),
    mainShas: new Set(input.reflog.map((e) => e.sha)),
  };
  const lanes = input.tips.map((t) => lane(ctx, chain, t.branch, t.sha)).filter((l): l is GraphLane => l !== null);
  return {
    chain, main: mainNodes(ctx, chain, input.reflog, input.mainHead, input.tags, input.fromSec), lanes,
    truncated: input.firstParent.length >= MAX_CHAIN,
  };
}

async function git(exec: ExecFileFn, repo: string, args: string[]): Promise<string> {
  return (await exec('git', hubGitArgs(args), { cwd: repo })).stdout;
}

/** Uncached: the four git reads, then buildGraph. `hours` 0 = the last MAX_CHAIN integration nodes. */
export async function readBranchGraph(
  exec: ExecFileFn, snap: GitSnapshot, hours: number, tips: Array<{ branch: string; sha: string }>, now: Date,
): Promise<BranchGraph> {
  const fromSec = hours > 0 ? Math.floor(now.getTime() / 1000) - hours * 3600 : 0;
  const since = hours > 0 ? [`--since=${fromSec}`] : [];
  const [fp, reflog, tags] = await Promise.all([
    git(exec, snap.repo, ['log', '--first-parent', LOG_FORMAT, `--max-count=${MAX_CHAIN}`, ...since, snap.integrationRef]),
    git(exec, snap.repo, ['log', '-g', '--date=unix', '--format=%H %gd', '--max-count=300', snap.mainRef]).catch(() => ''),
    git(exec, snap.repo, ['for-each-ref', `--format=%(refname:short)${US}%(objectname)${US}%(*objectname)`, 'refs/tags']).catch(() => ''),
  ]);
  const firstParent = parseLog(fp);
  const base = firstParent.at(-1)?.parents[0];
  const shas = [...new Set(tips.map((t) => t.sha))];
  const log = firstParent.length === 0 ? [] : parseLog(await git(exec, snap.repo, [
    'log', LOG_FORMAT, `--max-count=${MAX_LOG}`, snap.integrationRef, ...shas, ...(base ? ['--not', base] : []),
  ]));
  return buildGraph({
    firstParent, log, reflog: parseReflog(reflog), tags: parseTags(tags), tips, mainHead: snap.integration.main, fromSec,
  });
}

/** Cached graph (CACHE_MS, WAIT_MS budget); null when git cannot say. */
export async function branchGraph(
  snap: GitSnapshot | null, hours: number, tips: Array<{ branch: string; sha: string }>, now: Date,
  exec: ExecFileFn = defaultExec, waitMs?: number,
): Promise<BranchGraph | null> {
  if (!snap || !snap.integration.head) return null;
  const key = `graph\0${snap.repo}\0${hours}\0${tips.map((t) => t.sha).join(',')}`;
  return cachedRead(key, now, () => readBranchGraph(exec, snap, hours, tips, now), waitMs);
}
