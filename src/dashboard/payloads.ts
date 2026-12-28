import type { Card, CardStore, CardStatus, TaskNote } from '../approvals/cardStore.js';
import type { FeedbackKind, FeedbackStore } from '../feedback/store.js';
import type { ProductivityReads } from '../productivity/reads.js';
import type { ProjectReads } from '../projects/registry.js';
import { nextStep } from './cardResult.js';
import { needsIntegration, type WaitingOn } from '../approvals/cardDeps.js';
import type { ModuleDef } from '../modules.js';
import type { AgentUsage, DayUsage, OpsReads } from '../store/opsReads.js';
import {
  PROJECT_MODULE_ID, type Dimension, type FindingRow, type MetricKey, type MetricRow, type ReviewStore, type ScoreRow,
} from '../store/reviewStore.js';
import type { TraceStore } from '../store/traceStore.js';
import { integrationStatus, type IntegrationStatus } from '../workers/integration.js';
import type { HubConfig, PlanUsageReading } from '../types.js';
import { readReleases, readUnreleasedCount, type ExecFileFn, type Release } from './releases.js';

export interface PayloadDeps {
  config: HubConfig;
  review: ReviewStore;
  ops: OpsReads;
  trace: TraceStore;
  modules: ModuleDef[];
  cards: CardStore;
  /** Productivity analytics; absent in tests that do not need it. */
  productivity?: ProductivityReads;
  projects?: ProjectReads;
  /** Both HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID are set; default false. */
  telegramOn?: boolean;
  exec?: ExecFileFn;
  /** The owner's feedback on this project's cards; absent = none shown. */
  feedback?: Pick<FeedbackStore, 'forCard'>;
}

export interface OverviewPayload {
  generatedAt: string;
  /** Last full review (judged scores); `stale` follows this. */
  lastReviewAt: string | null;
  /** Last run of any type that wrote scores (light runs refresh checks and tests only). */
  lastCheckAt: string | null;
  stale: boolean;
  health: { dimension: Dimension; score: number | null; previous: number | null; reasons: string }[];
  tiles: {
    routesBuilt: number | null;
    routesTotal: number | null;
    testsPassed: number | null;
    testsFailed: number | null;
    latestRelease: Release | null;
    /** Commits on the observed HEAD since the latest vX.Y.Z tag; null when git cannot say. */
    unreleasedCommits: number | null;
  };
  topRisks: FindingRow[];
  releases: Release[];
}

export type CellDimension = Exclude<Dimension, 'overall'>;
export type Band = 'good' | 'warning' | 'critical' | 'none';
export interface ModuleCell { dimension: CellDimension; score: number | null; band: Band }

export interface ModulesPayload {
  generatedAt: string;
  lastReviewAt: string | null;
  lastCheckAt: string | null;
  stale: boolean;
  modules: { id: string; name: string; cells: ModuleCell[]; openFindings: number }[];
}

export interface ModuleDetailPayload {
  generatedAt: string;
  module: ModuleDef;
  cells: ModuleCell[];
  findings: FindingRow[];
  reasons: Record<string, string>;
}

export interface OpsPayload {
  generatedAt: string;
  stale: boolean;
  planUsage: PlanUsageReading[];
  days: DayUsage[];
  agents: AgentUsage[];
  totals: { counted: number; costUsd: number; invocations: number };
}

/** A card as the dashboard sees it: no fingerprint or run id; strings come from the redacted store. */
export type ApprovalCard = Pick<Card,
  'id' | 'kind' | 'moduleId' | 'severity' | 'title' | 'detail' | 'workerRole' | 'status'
  | 'createdAt' | 'decidedAt' | 'decidedVia' | 'branch' | 'result' | 'release' | 'source' | 'runner' | 'lastNoteAt'
  | 'dependsOn'>
  & {
    moduleName: string;
    /** Task cards: the newest NOTES_SHOWN notes, oldest first. */
    notes: TaskNote[];
    /** Live (queued/open/approved) cards: dependencies not yet done and integrated; empty = free to approve and run. */
    waitingOn: WaitingOn[];
    /** The owner's feedback on the card, oldest first (the newest FEEDBACK_SHOWN). */
    feedback: { at: string; kind: FeedbackKind; text: string; followUpId: string | null }[];
    /** The project the card belongs to. */
    projectId: string;
    /** It has a run: its Result panel and full log can be opened. */
    hasRun: boolean;
    /** What the owner should do now (the Result panel refines it with git). */
    next: string;
  };

export interface ApprovalsPayload {
  generatedAt: string;
  telegram: 'on' | 'off';
  open: ApprovalCard[];
  queued: ApprovalCard[];
  /** Approved (waiting for the worker queue) and running. */
  active: ApprovalCard[];
  /** Final cards (done, failed, rejected, obsolete) by latest activity, at most HISTORY_LIMIT. */
  history: ApprovalCard[];
  /** Needs attention: worker cards whose work never reached hub/integration (see needsIntegration), at most HISTORY_LIMIT. */
  notIntegrated: ApprovalCard[];
  /** hub/integration: cards merged as they finish, waiting to reach main. */
  integration: IntegrationStatus;
  /** Modules a new task can target (the task form's select; "project" = whole repo is the default). */
  modules: { id: string; name: string }[];
}

const HISTORY_LIMIT = 50;
const FINAL_STATUSES: CardStatus[] = ['done', 'failed', 'rejected', 'obsolete'];

const HEALTH_ORDER: Dimension[] = ['overall', 'domain', 'tests', 'security', 'docs'];
const CELL_ORDER: CellDimension[] = ['domain', 'tests', 'security', 'docs'];
const STALE_MS = 26 * 3_600_000;
const MAX_RELEASES = 8;
const MAX_RISKS = 5;

const finiteOrNull = (n: number | undefined): number | null => (n !== undefined && Number.isFinite(n) ? n : null);

/** True when `iso` is null, unparseable, or older than 26 hours. */
function isStale(iso: string | null, now: Date): boolean {
  if (iso === null) return true;
  const t = Date.parse(iso);
  return Number.isNaN(t) || now.getTime() - t > STALE_MS;
}

export function bandFor(score: number | null): Band {
  if (score === null) return 'none';
  if (score >= 80) return 'good';
  if (score >= 50) return 'warning';
  return 'critical';
}

function scoreMap(rows: ScoreRow[], moduleId: string): Map<Dimension, ScoreRow> {
  return new Map(rows.filter((r) => r.moduleId === moduleId).map((r) => [r.dimension, r]));
}

function cellsFor(current: Map<Dimension, ScoreRow>): ModuleCell[] {
  return CELL_ORDER.map((dimension) => {
    const score = finiteOrNull(current.get(dimension)?.score);
    return { dimension, score, band: bandFor(score) };
  });
}

function metricMap(rows: MetricRow[]): (key: MetricKey) => number | null {
  const byKey = new Map<string, number>(rows.map((m) => [m.key, m.value]));
  return (key) => finiteOrNull(byKey.get(key));
}

export async function buildOverview(deps: PayloadDeps, now: Date): Promise<OverviewPayload> {
  const { current, previous } = deps.review.latestScores();
  const cur = scoreMap(current, PROJECT_MODULE_ID);
  const prev = scoreMap(previous, PROJECT_MODULE_ID);
  const metric = metricMap(deps.review.latestMetrics());
  const allReleases = await readReleases(deps.config.observedRepoPath, deps.exec);
  const releases = allReleases.slice(0, MAX_RELEASES);
  const unreleasedCommits = await readUnreleasedCount(deps.config.observedRepoPath, deps.exec, allReleases);
  const lastReviewAt = deps.review.lastFullReviewAt();
  return {
    generatedAt: now.toISOString(),
    lastReviewAt,
    lastCheckAt: deps.review.lastReviewAt(),
    stale: isStale(lastReviewAt, now),
    health: HEALTH_ORDER.map((dimension) => ({
      dimension,
      score: finiteOrNull(cur.get(dimension)?.score),
      previous: finiteOrNull(prev.get(dimension)?.score),
      reasons: cur.get(dimension)?.reasons ?? '',
    })),
    tiles: {
      routesBuilt: metric('routes_built'),
      routesTotal: metric('routes_total'),
      testsPassed: metric('tests_passed'),
      testsFailed: metric('tests_failed'),
      latestRelease: releases[0] ?? null,
      unreleasedCommits,
    },
    topRisks: deps.review
      .openFindings({ limit: MAX_RISKS })
      .filter((f) => f.severity === 'critical' || f.severity === 'high'),
    releases,
  };
}

export function buildModules(deps: PayloadDeps, now: Date): ModulesPayload {
  const { current } = deps.review.latestScores();
  const lastReviewAt = deps.review.lastFullReviewAt();
  const open = deps.review.openFindings();
  return {
    generatedAt: now.toISOString(),
    lastReviewAt,
    lastCheckAt: deps.review.lastReviewAt(),
    stale: isStale(lastReviewAt, now),
    modules: deps.modules.map((m) => ({
      id: m.id,
      name: m.name,
      cells: cellsFor(scoreMap(current, m.id)),
      openFindings: open.filter((f) => f.moduleId === m.id).length,
    })),
  };
}

export function buildModuleDetail(deps: PayloadDeps, id: string, now: Date): ModuleDetailPayload | null {
  const module = deps.modules.find((m) => m.id === id);
  if (!module) return null;
  const cur = scoreMap(deps.review.latestScores().current, id);
  return {
    generatedAt: now.toISOString(),
    module,
    cells: cellsFor(cur),
    findings: deps.review.openFindings({ moduleId: id }),
    reasons: Object.fromEntries(CELL_ORDER.map((d) => [d, cur.get(d)?.reasons ?? ''])),
  };
}

/** `days` must be a positive integer; the HTTP route clamps and validates it before calling. */
export function buildOps(deps: PayloadDeps, now: Date, days: number): OpsPayload {
  if (!Number.isInteger(days) || days < 1) throw new RangeError(`days must be an integer >= 1, got ${days}`);
  const byDay = deps.ops.usageByDay(days, now);
  const newest = deps.ops.listRuns(1, 0).runs[0];
  return {
    generatedAt: now.toISOString(),
    stale: isStale(newest?.startedAt ?? null, now),
    planUsage: deps.trace.latestPlanUsage(),
    days: byDay,
    agents: deps.ops.usageByAgent(days, now),
    totals: {
      counted: byDay.reduce((a, d) => a + d.counted, 0),
      costUsd: byDay.reduce((a, d) => a + d.costUsd, 0),
      invocations: byDay.reduce((a, d) => a + d.invocations, 0),
    },
  };
}

/** Notes shown per task card on the dashboard. */
export const NOTES_SHOWN = 5;

const WAITABLE = new Set<CardStatus>(['queued', 'open', 'approved']);

export const FEEDBACK_SHOWN = 10;

export function toApprovalCard(
  c: Card, modules: ModuleDef[], cards?: Pick<CardStore, 'notes' | 'dependencies'>, feedback?: Pick<FeedbackStore, 'forCard'>,
): ApprovalCard {
  return {
    id: c.id, kind: c.kind, moduleId: c.moduleId,
    moduleName: modules.find((m) => m.id === c.moduleId)?.name ?? c.moduleId,
    severity: c.severity, title: c.title, detail: c.detail, workerRole: c.workerRole, status: c.status,
    createdAt: c.createdAt, decidedAt: c.decidedAt, decidedVia: c.decidedVia, branch: c.branch, result: c.result,
    release: c.release, source: c.source, runner: c.runner, lastNoteAt: c.lastNoteAt,
    notes: c.kind === 'task' && cards ? cards.notes(c.id).slice(-NOTES_SHOWN) : [],
    dependsOn: c.dependsOn,
    waitingOn: cards && c.dependsOn.length > 0 && WAITABLE.has(c.status) ? cards.dependencies(c).waitingOn : [],
    feedback: feedback ? feedback.forCard(c.id).slice(-FEEDBACK_SHOWN).map((f) => ({ at: f.at, kind: f.kind, text: f.text, followUpId: f.followUpId })) : [],
    projectId: c.projectId,
    hasRun: c.runId !== null,
    next: nextStep(c),
  };
}

export function buildApprovals(deps: PayloadDeps, now: Date): ApprovalsPayload {
  const list = (statuses: CardStatus[], limit?: number): ApprovalCard[] => deps.cards
    .list({ statuses, ...(limit !== undefined ? { limit, order: 'activity' as const } : {}) })
    .map((c) => toApprovalCard(c, deps.modules, deps.cards, deps.feedback));
  return {
    generatedAt: now.toISOString(),
    telegram: deps.telegramOn === true ? 'on' : 'off',
    open: list(['open']),
    queued: list(['queued']),
    active: list(['approved', 'running']),
    history: list(FINAL_STATUSES, HISTORY_LIMIT),
    notIntegrated: deps.cards.list({ statuses: ['done', 'failed'], order: 'activity' })
      .filter(needsIntegration).slice(0, HISTORY_LIMIT).map((c) => toApprovalCard(c, deps.modules, deps.cards, deps.feedback)),
    integration: integrationStatus(deps.trace),
    modules: deps.modules.map((m) => ({ id: m.id, name: m.name })),
  };
}
