import type { Card } from '../approvals/cardStore.js';
import { integrationStatus } from '../workers/integration.js';
import { gitSnapshot, WAIT_MS, type GitSnapshot } from './branchGit.js';
import { branchGraph, type BranchGraph, type GraphLane } from './branchGraph.js';
import {
  branchStage, FAILURE_KINDS, parseResult, STEPS, type BranchGit, type BranchStage, type Failure, type FailureKind, type Step,
} from './branchStage.js';
import type { PayloadDeps } from './payloads.js';

/** Window lengths the Branches tab offers (hours; 0 = all); the first is the default. */
export const BRANCH_HOURS = [168, 24, 0] as const;
/** Raw results and message excerpts are cut to these lengths. */
const RESULT_CHARS = 4_000;
const EXCERPT_CHARS = 400;

export interface BranchRow {
  id: string;
  title: string;
  kind: Card['kind'];
  moduleId: string;
  moduleName: string;
  runner: Card['runner'];
  workerRole: Card['workerRole'];
  status: Card['status'];
  branch: string | null;
  stage: BranchStage;
  failedAt: Step | null;
  failure: Failure | null;
  mergedBy: 'worker' | 'session' | 'git' | null;
  note: string | null;
  checks: string | null;
  diffstat: string | null;
  /** The card's raw result (redacted by the store), cut to RESULT_CHARS. */
  result: string | null;
  decidedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Finish, else start, else decision, else creation: what the list sorts and the window filters on. */
  activityAt: string;
  durationMs: number | null;
  git: BranchGit | null;
  /** Failed cards: the worker's last message, cut to EXCERPT_CHARS. */
  lastMessage: { from: string; at: string; excerpt: string } | null;
}

export interface BranchesPayload {
  generatedAt: string;
  hours: number;
  rows: BranchRow[];
  counts: { stages: Record<BranchStage, number>; failures: Record<FailureKind, number> };
  integration: {
    head: string | null;
    mainHead: string | null;
    /** Commits on hub/integration that main does not have yet ("main is N behind"). */
    aheadOfMain: number | null;
    behindMain: number | null;
    lastCheck: { sha: string; at: string; line: string } | null;
    blocked: string | null;
    conflicts: string[];
    merged: number;
    sinceCheck: number;
  };
  git: { ok: boolean; source: 'origin' | 'observed' | null; checkedAt: string | null };
  /** The git-flow diagram's topology; null without git. */
  graph: BranchGraph | null;
  modules: { id: string; name: string }[];
}

const ms = (iso: string | null): number => (iso ? Date.parse(iso) || 0 : 0);
/** When the card last moved: its finish, else its start, else its decision, else its creation. */
const activityOf = (c: Card): string => c.finishedAt ?? c.startedAt ?? c.decidedAt ?? c.createdAt;
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Cards that have (or will get) a hub branch: hub-runner cards once approved, and any card that names a hub/* branch. */
export function branchCards(d: Pick<PayloadDeps, 'cards'>): Card[] {
  return d.cards.list({ statuses: ['approved', 'running', 'done', 'failed'] })
    .filter((c) => (c.runner === 'hub' && c.status !== 'done' && c.status !== 'failed') || c.branch?.startsWith('hub/') === true);
}

export function gitFor(snap: GitSnapshot | null, c: Card): BranchGit | null {
  if (!snap || !c.branch) return null;
  // A running card's branch lives in the observed clone until its push; afterwards origin's copy is the one that counts.
  if (c.status === 'running') return snap.local.get(c.branch) ?? null;
  return snap.shared.get(c.branch) ?? snap.local.get(c.branch) ?? null;
}

function durationOf(c: Card, now: Date): number | null {
  if (!c.startedAt) return null;
  const end = c.finishedAt ? ms(c.finishedAt) : c.status === 'running' ? now.getTime() : null;
  return end === null ? null : Math.max(0, end - ms(c.startedAt));
}

function lastMessage(d: PayloadDeps, c: Card): BranchRow['lastMessage'] {
  if (!c.runId) return null;
  const m = d.ops.lastMessage(c.runId);
  return m ? { from: m.from, at: m.at, excerpt: cut(m.body.trim(), EXCERPT_CHARS) } : null;
}

function toRow(d: PayloadDeps, c: Card, snap: GitSnapshot | null, now: Date): BranchRow {
  const git = gitFor(snap, c);
  const info = branchStage(c, git);
  const parsed = parseResult(c.result);
  return {
    id: c.id, title: c.title, kind: c.kind, moduleId: c.moduleId,
    moduleName: d.modules.find((m) => m.id === c.moduleId)?.name ?? (c.moduleId === 'project' ? 'Whole project' : c.moduleId),
    runner: c.runner, workerRole: c.workerRole, status: c.status, branch: c.branch,
    ...info,
    checks: parsed.checksText, diffstat: parsed.diffstat,
    result: c.result === null ? null : cut(c.result, RESULT_CHARS),
    decidedAt: c.decidedAt, startedAt: c.startedAt, finishedAt: c.finishedAt,
    activityAt: activityOf(c),
    durationMs: durationOf(c, now),
    git,
    lastMessage: info.stage === 'failed' && info.failure?.kind !== 'checks' ? lastMessage(d, c) : null,
  };
}

function countsOf(rows: BranchRow[]): BranchesPayload['counts'] {
  const stages = Object.fromEntries([...STEPS, 'failed'].map((s) => [s, 0])) as Record<BranchStage, number>;
  const failures = Object.fromEntries(FAILURE_KINDS.map((k) => [k, 0])) as Record<FailureKind, number>;
  for (const r of rows) {
    stages[r.stage] += 1;
    if (r.failure) failures[r.failure.kind] += 1;
  }
  return { stages, failures };
}

/**
 * The Branches tab: every card branch with its stage, newest activity first. Queued and running cards always show;
 * finished ones when their activity falls in the last `hours` hours (0 = all). Git facts are cached (branchGit.ts).
 */
/**
 * Lanes for card branches git does not have (never pushed: no changes, a timeout, or still running in the observed
 * clone): cut from the integration node current when the card started, with no commits.
 */
function addUnpushed(graph: BranchGraph, rows: BranchRow[]): void {
  const known = new Set(graph.lanes.map((l) => l.branch));
  const first = graph.chain[0];
  for (const r of rows) {
    if (!r.branch || r.stage === 'queued' || known.has(r.branch) || !r.startedAt || !first) continue;
    const startSec = ms(r.startedAt) / 1000;
    if (startSec < first.at) continue;
    let fork = 0;
    graph.chain.forEach((c, i) => { if (c.at <= startSec) fork = i; });
    const lane: GraphLane = { branch: r.branch, tip: r.git?.sha ?? '', forkIndex: fork, mergeIndex: null, mergedVia: null, commits: [], total: r.git?.ahead ?? 0 };
    graph.lanes.push(lane);
    known.add(r.branch);
  }
}

async function graphFor(d: PayloadDeps, snap: GitSnapshot | null, rows: BranchRow[], hours: number, now: Date, started: number): Promise<BranchGraph | null> {
  const tips = rows.flatMap((r) => (r.branch && snap?.shared.get(r.branch) ? [{ branch: r.branch, sha: (snap.shared.get(r.branch) as BranchGit).sha }] : []));
  const graph = await branchGraph(snap, hours, tips, now, d.exec, Math.max(500, WAIT_MS - (Date.now() - started)));
  if (!graph) return null;
  const copy = { ...graph, lanes: [...graph.lanes] };
  addUnpushed(copy, rows);
  return copy;
}

export async function buildBranches(d: PayloadDeps, now: Date, hours: number): Promise<BranchesPayload> {
  const started = Date.now();
  const snap = await gitSnapshot(d.config.observedRepoPath, d.config.observedBranch ?? 'main', now, d.exec);
  const fromMs = hours > 0 ? now.getTime() - hours * 3_600_000 : -Infinity;
  const rows = branchCards(d)
    .filter((c) => c.status === 'approved' || c.status === 'running' || ms(activityOf(c)) >= fromMs)
    .map((c) => toRow(d, c, snap, now))
    .sort((a, b) => ms(b.activityAt) - ms(a.activityAt) || a.id.localeCompare(b.id));
  const st = integrationStatus(d.trace);
  const graph = await graphFor(d, snap, rows, hours, now, started);
  return {
    generatedAt: now.toISOString(), hours, rows, counts: countsOf(rows),
    integration: {
      head: snap?.integration.head ?? st.head, mainHead: snap?.integration.main ?? null,
      aheadOfMain: snap?.integration.ahead ?? null, behindMain: snap?.integration.behind ?? null,
      lastCheck: st.lastCheck, blocked: st.blocked, conflicts: st.conflicts, merged: st.merged, sinceCheck: st.sinceCheck,
    },
    git: { ok: snap !== null, source: snap?.source ?? null, checkedAt: snap?.checkedAt ?? null },
    graph,
    modules: d.modules.map((m) => ({ id: m.id, name: m.name })),
  };
}
