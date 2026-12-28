import { needsIntegration } from '../approvals/cardDeps.js';
import type { Card } from '../approvals/cardStore.js';
import { gitSnapshot } from './branchGit.js';
import { broughtBy, chainNodes, type ChainNode } from './branchGraph.js';
import { branchCards, gitFor } from './branches.js';
import { branchStage, failureOf, type BranchGit } from './branchStage.js';
import { deliveryGit, type DeliveryGit, type LogCommit } from './deliveryGit.js';
import type { PayloadDeps } from './payloads.js';

/**
 * The Delivery view: commits, merge requests (card branches merged into hub/integration), main moves (fast-forwards)
 * and card lead times over a period. `deliveryStats` is pure over the git facts (deliveryGit.ts) and the cards;
 * `buildDelivery` reads both. There is no PR flow: a "merge request" is a hub/<id>-… branch merged into
 * hub/integration, by the worker or by the Claude session; an "open" one is a done card whose branch never merged.
 */

/** Periods the API accepts; the first is the default. '24h' is internal (the daily Telegram summary). */
export const DELIVERY_PERIODS = ['7d', 'today', '30d', 'all'] as const;
export type Period = (typeof DELIVERY_PERIODS)[number] | '24h';

const DAY_MS = 86_400_000;
/** Days the daily chart shows at most ('all' starts at the oldest event, at most this far back). */
const MAX_DAYS = 365;
const TOP_MODULES = 8;
const OPEN_SHOWN = 20;
const OTHER_MODULE = '';

export type MergedBy = 'worker' | 'session';
export interface Counted { id: string; name: string; count: number }

export interface DeliveryPayload {
  generatedAt: string;
  period: Period;
  /** Start of the period (ISO); null for 'all'. */
  from: string | null;
  git: { ok: boolean; source: 'origin' | 'observed' | null; checkedAt: string | null };
  commits: {
    integration: { count: number; added: number; removed: number };
    main: { count: number; added: number; removed: number };
  };
  merges: {
    count: number;
    byWorker: number;
    bySession: number;
    byModule: Counted[];
    /** Hub cards finished in the period whose result reports a merge conflict / failed checks. */
    conflicts: number;
    checksFailed: number;
  };
  /** Done cards whose branch is not on hub/integration (current state, not period-bound), oldest first. */
  open: {
    count: number;
    oldestAgeMs: number | null;
    rows: { id: string; title: string; branch: string; moduleName: string; finishedAt: string | null; ageMs: number | null; reason: string | null }[];
  };
  mainMoves: { count: number; commits: number; moves: { at: string; sha: string; commits: number | null }[] };
  ahead: { commits: number | null; oldestAt: string | null };
  funnel: {
    approved: number; done: number; integrated: number; onMain: number;
    /** Median over merges in the period (approval → merge commit) and main arrivals in the period (merge → main move). */
    leadApprovedToIntegratedMs: number | null;
    leadIntegratedToMainMs: number | null;
  };
  topModules: { byCommits: Counted[]; byMerges: Counted[] };
  daily: { day: string; commits: number; mainCommits: number; merges: number; mainMoves: number }[];
}

export interface DeliveryInput {
  period: Period;
  now: Date;
  cards: Card[];
  gitOf: (c: Card) => BranchGit | null;
  modules: { id: string; name: string }[];
  git: DeliveryGit | null;
  /** From the snapshot, when the delivery read itself is missing. */
  aheadFallback: number | null;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const iso = (ms: number): string => new Date(ms).toISOString();
const msOf = (s: string | null): number | null => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** Start of the period in ms; null for 'all'. 'today' starts at local midnight. */
export function periodStart(period: Period, now: Date): number | null {
  if (period === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (period === 'all') return null;
  const days = period === '24h' ? 1 : period === '7d' ? 7 : 30;
  return now.getTime() - days * DAY_MS;
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** `Merge hub/x`, `Merge branch 'hub/x' into …`, `Merge remote-tracking branch 'origin/hub/x'` → hub/x. */
export function mergedBranch(subject: string): string | null {
  const m = /^Merge (?:branch |remote-tracking branch )?'?(?:origin\/)?(hub\/[^'\s]+)'?/.exec(subject);
  return m && m[1] !== 'hub/integration' ? (m[1] as string) : null;
}

interface MergeRequest {
  card: Card | null;
  branch: string;
  moduleId: string;
  by: MergedBy;
  /** ms; null when neither git nor the card says when. */
  at: number | null;
  chainIndex: number | null;
}

interface Topology {
  chain: ChainNode[];
  index: Map<string, number>;
  by: Map<string, number>;
  /** Chain index → the card whose work that node brought in. */
  cardAt: Map<number, Card>;
}

function topology(git: DeliveryGit | null, cards: Card[], gitOf: DeliveryInput['gitOf']): Topology {
  const chain = git ? chainNodes(git.chain, new Map()) : [];
  const index = new Map(chain.map((c, i) => [c.sha, i]));
  const commits = new Map((git?.integration ?? []).map((r) => [r.sha, r as LogCommit]));
  for (const r of git?.chain ?? []) if (!commits.has(r.sha)) commits.set(r.sha, { ...r, added: 0, removed: 0 });
  const by = broughtBy(chain, commits);
  const byBranch = new Map(cards.filter((c) => c.branch).map((c) => [c.branch as string, c]));
  const cardAt = new Map<number, Card>();
  chain.forEach((node, i) => {
    const b = mergedBranch(node.subject);
    const c = b ? byBranch.get(b) : undefined;
    if (c) cardAt.set(i, c);
  });
  for (const c of cards) {
    const sha = gitOf(c)?.sha;
    const i = sha ? by.get(sha) : undefined;
    if (i !== undefined && !cardAt.has(i)) cardAt.set(i, c);
  }
  return { chain, index, by, cardAt };
}

function mergeRequests(t: Topology, cards: Card[], gitOf: DeliveryInput['gitOf']): MergeRequest[] {
  const out: MergeRequest[] = [];
  const seen = new Set<string>();
  const branchIndex = new Map<string, number>();
  t.chain.forEach((n, i) => { const b = mergedBranch(n.subject); if (b && !branchIndex.has(b)) branchIndex.set(b, i); });
  for (const c of cards) {
    if (!c.branch || c.kind === 'release') continue;
    const stage = branchStage(c, gitOf(c));
    if (stage.mergedBy === null) continue;
    const sha = gitOf(c)?.sha;
    const i = branchIndex.get(c.branch) ?? (sha ? t.by.get(sha) ?? t.index.get(sha) : undefined) ?? null;
    const node = i === null ? null : t.chain[i];
    const worker = stage.mergedBy === 'worker' || (stage.mergedBy === 'git' && node?.subject === `Merge ${c.branch}`);
    out.push({
      card: c, branch: c.branch, moduleId: c.moduleId, by: worker ? 'worker' : 'session',
      at: node ? node.at * 1000 : msOf(c.finishedAt), chainIndex: i,
    });
    seen.add(c.branch);
  }
  for (const [b, i] of branchIndex) {
    if (seen.has(b)) continue;
    const node = t.chain[i] as ChainNode;
    out.push({ card: null, branch: b, moduleId: OTHER_MODULE, by: node.subject === `Merge ${b}` ? 'worker' : 'session', at: node.at * 1000, chainIndex: i });
  }
  return out;
}

/** When main first held the merge at chain index `i` (ms), from main's reflog; null when unknown. */
function onMainAt(t: Topology, git: DeliveryGit | null, i: number | null, mergedAt: number | null): number | null {
  if (i === null || !git) return null;
  for (const m of git.moves) {
    const j = t.index.get(m.sha);
    if (j !== undefined && j >= i && (mergedAt === null || m.at * 1000 >= mergedAt)) return m.at * 1000;
  }
  return null;
}

function counted(map: Map<string, number>, names: Map<string, string>): Counted[] {
  return [...map].map(([id, count]) => ({ id, name: names.get(id) ?? (id === OTHER_MODULE ? 'Other / direct' : id), count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

const bump = (m: Map<string, number>, k: string, n = 1): void => { m.set(k, (m.get(k) ?? 0) + n); };
const sum = (xs: LogCommit[]): { count: number; added: number; removed: number } =>
  ({ count: xs.length, added: xs.reduce((n, c) => n + c.added, 0), removed: xs.reduce((n, c) => n + c.removed, 0) });

function dailyRows(fromMs: number | null, now: Date, events: number[]): string[] {
  const oldest = fromMs ?? Math.min(now.getTime(), ...events);
  const start = new Date(Math.max(oldest, now.getTime() - MAX_DAYS * DAY_MS));
  const days: string[] = [];
  for (let d = new Date(start.getFullYear(), start.getMonth(), start.getDate()); d.getTime() <= now.getTime(); d.setDate(d.getDate() + 1)) {
    days.push(localDay(d.getTime()));
  }
  return days;
}

/** The worker finished the card: done, or failed only because its branch did not reach hub/integration. */
function workFinished(c: Card): boolean {
  return c.status === 'done' || needsIntegration(c);
}

function openRows(cards: Card[], gitOf: DeliveryInput['gitOf'], names: Map<string, string>, nowMs: number): DeliveryPayload['open'] {
  const rows = cards.filter((c) => workFinished(c) && c.branch && c.kind !== 'release')
    .map((c) => ({ c, stage: branchStage(c, gitOf(c)) }))
    .filter(({ stage }) => stage.stage === 'failed')
    .map(({ c, stage }) => {
      const at = msOf(c.finishedAt);
      return {
        id: c.id, title: c.title, branch: c.branch as string, moduleName: names.get(c.moduleId) ?? c.moduleId,
        finishedAt: c.finishedAt, ageMs: at === null ? null : Math.max(0, nowMs - at), reason: stage.failure?.reason ?? null,
      };
    })
    .sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
  return { count: rows.length, oldestAgeMs: rows[0]?.ageMs ?? null, rows: rows.slice(0, OPEN_SHOWN) };
}

/** Pure: every Delivery figure from the git facts and the branch cards. */
export function deliveryStats(input: DeliveryInput): Omit<DeliveryPayload, 'generatedAt' | 'git'> {
  const { now, cards, gitOf, git } = input;
  const nowMs = now.getTime();
  const fromMs = periodStart(input.period, now);
  const inPeriod = (ms: number | null): boolean => ms !== null && (fromMs === null || ms >= fromMs) && ms <= nowMs;
  const names = new Map(input.modules.map((m) => [m.id, m.name]));
  const t = topology(git, cards, gitOf);

  const intCommits = (git?.integration ?? []).filter((c) => c.parents.length <= 1 && inPeriod(c.at * 1000));
  const mainCommits = (git?.main ?? []).filter((c) => inPeriod(c.at * 1000));
  const byCommits = new Map<string, number>();
  for (const c of intCommits) {
    const i = t.by.get(c.sha);
    bump(byCommits, (i === undefined ? undefined : t.cardAt.get(i)?.moduleId) ?? OTHER_MODULE);
  }

  const mrs = mergeRequests(t, cards, gitOf);
  const merged = mrs.filter((m) => inPeriod(m.at));
  const byMerges = new Map<string, number>();
  for (const m of merged) bump(byMerges, m.moduleId);
  const finished = cards.filter((c) => c.runner === 'hub' && inPeriod(msOf(c.finishedAt)));
  const kinds = finished.map((c) => failureOf(c.result)?.kind);

  const moves = (git?.moves ?? []).filter((m) => inPeriod(m.at * 1000));
  const mrByCard = new Map(mrs.filter((m) => m.card).map((m) => [(m.card as Card).id, m]));
  const mainAt = new Map(mrs.map((m) => [m, onMainAt(t, git, m.chainIndex, m.at)]));

  const approved = cards.filter((c) => c.kind !== 'release' && inPeriod(msOf(c.decidedAt ?? c.createdAt)));
  const leadInt = merged.flatMap((m) => {
    const from = m.card ? msOf(m.card.decidedAt ?? m.card.createdAt) : null;
    return from !== null && m.at !== null ? [Math.max(0, m.at - from)] : [];
  });
  const leadMain = mrs.flatMap((m) => {
    const at = mainAt.get(m) ?? null;
    return at !== null && m.at !== null && inPeriod(at) ? [Math.max(0, at - m.at)] : [];
  });

  const days = dailyRows(fromMs, now, [...intCommits.map((c) => c.at * 1000), ...merged.map((m) => m.at as number), ...moves.map((m) => m.at * 1000)]);
  const daily = new Map(days.map((d) => [d, { day: d, commits: 0, mainCommits: 0, merges: 0, mainMoves: 0 }]));
  const add = (ms: number, k: 'commits' | 'mainCommits' | 'merges' | 'mainMoves'): void => { const r = daily.get(localDay(ms)); if (r) r[k] += 1; };
  for (const c of intCommits) add(c.at * 1000, 'commits');
  for (const c of mainCommits) add(c.at * 1000, 'mainCommits');
  for (const m of merged) add(m.at as number, 'merges');
  for (const m of moves) add(m.at * 1000, 'mainMoves');

  return {
    period: input.period,
    from: fromMs === null ? null : iso(fromMs),
    commits: { integration: sum(intCommits), main: sum(mainCommits) },
    merges: {
      count: merged.length,
      byWorker: merged.filter((m) => m.by === 'worker').length,
      bySession: merged.filter((m) => m.by === 'session').length,
      byModule: counted(byMerges, names),
      conflicts: kinds.filter((k) => k === 'conflict').length,
      checksFailed: kinds.filter((k) => k === 'checks').length,
    },
    open: openRows(cards, gitOf, names, nowMs),
    mainMoves: {
      count: moves.length,
      commits: moves.reduce((n, m) => n + (m.commits ?? 0), 0),
      moves: [...moves].reverse().map((m) => ({ at: iso(m.at * 1000), sha: m.sha, commits: m.commits })),
    },
    ahead: git
      ? { commits: git.ahead.commits, oldestAt: git.ahead.oldestAt === null ? null : iso(git.ahead.oldestAt * 1000) }
      : { commits: input.aheadFallback, oldestAt: null },
    funnel: {
      approved: approved.length,
      done: approved.filter(workFinished).length,
      integrated: approved.filter((c) => mrByCard.has(c.id)).length,
      onMain: approved.filter((c) => branchStage(c, gitOf(c)).stage === 'main').length,
      leadApprovedToIntegratedMs: median(leadInt),
      leadIntegratedToMainMs: median(leadMain),
    },
    topModules: { byCommits: counted(byCommits, names).slice(0, TOP_MODULES), byMerges: counted(byMerges, names).slice(0, TOP_MODULES) },
    daily: [...daily.values()],
  };
}

export type DeliveryDeps = Pick<PayloadDeps, 'config' | 'cards' | 'modules' | 'exec'>;

/** The Delivery payload for `period`: cached git reads (branchGit/deliveryGit) plus the cards. */
export async function buildDelivery(d: DeliveryDeps, now: Date, period: Period): Promise<DeliveryPayload> {
  const snap = await gitSnapshot(d.config.observedRepoPath, d.config.observedBranch ?? 'main', now, d.exec);
  const fromMs = periodStart(period, now);
  // A day of slack: the cache keeps a read up to a minute, and the stats cut the period exactly.
  const sinceSec = fromMs === null ? 0 : Math.floor((fromMs - DAY_MS) / 1000);
  const git = await deliveryGit(snap, period, sinceSec, now, d.exec);
  const cards = branchCards(d);
  const stats = deliveryStats({
    period, now, cards, gitOf: (c) => gitFor(snap, c), modules: d.modules, git, aheadFallback: snap?.integration.ahead ?? null,
  });
  return {
    generatedAt: now.toISOString(),
    git: { ok: git !== null, source: snap?.source ?? null, checkedAt: snap?.checkedAt ?? null },
    ...stats,
  };
}

export interface DeliveryHeadline {
  commits: number;
  merges: number;
  openMrs: number;
  aheadOfMain: number | null;
}

export const headlineOf = (p: DeliveryPayload): DeliveryHeadline => ({
  commits: p.commits.integration.count, merges: p.merges.count, openMrs: p.open.count, aheadOfMain: p.ahead.commits,
});

/** `Delivery today: 5 commits · 2 merges · 1 open MR · integration 3 ahead of main` (git-less figures say so). */
export function headlineText(label: string, h: DeliveryHeadline | null): string {
  if (!h) return `Delivery ${label}: unknown (git unavailable)`;
  const n = (k: number, w: string): string => `${k} ${w}${k === 1 ? '' : 's'}`;
  const ahead = h.aheadOfMain === null ? 'integration vs main unknown' : `integration ${h.aheadOfMain} ahead of main`;
  return `Delivery ${label}: ${n(h.commits, 'commit')} · ${n(h.merges, 'merge')} · ${n(h.openMrs, 'open MR')} · ${ahead}`;
}

/** Headline figures for Telegram; null when git cannot say or on any failure. */
export async function deliveryHeadline(d: DeliveryDeps, now: Date, period: Period): Promise<DeliveryHeadline | null> {
  try {
    const p = await buildDelivery(d, now, period);
    return p.git.ok ? headlineOf(p) : null;
  } catch {
    return null;
  }
}
