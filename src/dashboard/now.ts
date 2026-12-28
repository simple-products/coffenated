import type { Card, WorkerRole } from '../approvals/cardStore.js';
import type { HubConfig, RunBudget, RunType } from '../types.js';
import { workerHalt, type WorkerHalt } from '../workers/halt.js';
import { toApprovalCard, type ApprovalCard, type PayloadDeps } from './payloads.js';

/**
 * A run with no activity (message, agent call start or finish) for its type's per-call timeout plus this much is
 * shown as possibly stuck: no agent call lasts longer than timeoutMs, and the grace covers sync and checks
 * between calls (six checks of up to 10 min each). A crash or kill can leave a run `running`.
 */
export const STUCK_GRACE_MS = 60 * 60_000;
/** A Claude-session task with no note, decision or creation for this long is shown as stale. */
export const TASK_STALE_MS = 24 * 3_600_000;

export interface NowRun {
  runId: string;
  type: RunType;
  trigger: string;
  startedAt: string;
  elapsedMs: number;
  tokens: number;
  tokenCap: number | null;
  stuck: boolean;
  /** The card a worker run is carrying out. */
  cardId: string | null;
  cardTitle: string | null;
  /** That card's worker role (`researcher` shows the "web" badge); null for reviews. */
  workerRole: WorkerRole | null;
}

export type PickedUpBy = 'hub worker' | 'Claude session';

export interface NowPayload {
  generatedAt: string;
  /** False under `hub dashboard` alone: approved hub-worker cards wait for `hub serve`. */
  workerQueue: boolean;
  running: NowRun[];
  /** Running Claude-session tasks. */
  tasks: Array<ApprovalCard & { stale: boolean }>;
  /** The first WAITING_SENT approved cards not yet started, oldest decision first (auto-approved cards are only counted). */
  waiting: Array<ApprovalCard & { pickedUpBy: PickedUpBy }>;
  /** How many owner-approved cards wait in all (`waiting` holds at most WAITING_SENT of them). */
  waitingTotal: number;
  /** How many of those wait for the hub worker (not the Claude session). */
  waitingHubWorker: number;
  /** Auto-approved medium/low cards waiting; they run after the owner-approved ones. */
  autoApproved: number;
  /** Set while the worker is halted after failures in a row (see workers/halt.ts). */
  workerHalt: WorkerHalt | null;
}

export interface NowDeps extends PayloadDeps {
  workerQueue: boolean;
  budgets: HubConfig['budgets'];
}

export const ms = (iso: string | null): number => (iso ? Date.parse(iso) || 0 : 0);

/** A run is possibly stuck after its per-call timeout plus STUCK_GRACE_MS without any activity. */
export function runIsStuck(budget: RunBudget | undefined, lastActivityAt: string, now: Date): boolean {
  return budget !== undefined && now.getTime() - ms(lastActivityAt) > budget.timeoutMs + STUCK_GRACE_MS;
}

/** A running Claude-session task is stale after TASK_STALE_MS with no note, decision or creation. */
export function taskIsStale(c: Pick<Card, 'lastNoteAt' | 'decidedAt' | 'createdAt' | 'startedAt'>, now: Date): boolean {
  const last = Math.max(ms(c.lastNoteAt), ms(c.decidedAt), ms(c.createdAt), ms(c.startedAt));
  return now.getTime() - last > TASK_STALE_MS;
}

function runRows(d: NowDeps, now: Date): NowRun[] {
  const running = d.cards.list({ statuses: ['running'] });
  return d.ops.runningRuns().map((r) => {
    const elapsedMs = Math.max(0, now.getTime() - ms(r.startedAt));
    const budget = d.budgets[r.type];
    const card = running.find((c) => c.runId === r.id);
    return {
      runId: r.id, type: r.type, trigger: r.trigger, startedAt: r.startedAt, elapsedMs, tokens: r.tokens,
      tokenCap: budget?.maxTokensPerRun ?? null,
      stuck: runIsStuck(budget, r.lastActivityAt, now),
      cardId: card?.id ?? null, cardTitle: card?.title ?? null, workerRole: card?.workerRole ?? null,
    };
  });
}

/** The strip shows 5 rows; a few spare keeps the payload small however long the queue is. */
export const WAITING_SENT = 8;

export function buildNow(d: NowDeps, now: Date): NowPayload {
  const card = (c: Parameters<typeof toApprovalCard>[0]): ApprovalCard => toApprovalCard(c, d.modules, d.cards, d.feedback);
  const tasks = d.cards.list({ statuses: ['running'], kinds: ['task'] })
    .filter((c) => c.runner === 'claude')
    .map((c) => ({ ...card(c), stale: taskIsStale(c, now) }));
  const approved = d.cards.list({ statuses: ['approved'] });
  const owned = approved.filter((c) => c.decidedVia !== 'auto')
    .sort((a, b) => ms(a.decidedAt) - ms(b.decidedAt));
  const waiting = owned.slice(0, WAITING_SENT)
    .map((c) => ({ ...card(c), pickedUpBy: (c.runner === 'claude' ? 'Claude session' : 'hub worker') as PickedUpBy }));
  return {
    generatedAt: now.toISOString(), workerQueue: d.workerQueue, running: runRows(d, now), tasks, waiting,
    waitingTotal: owned.length,
    waitingHubWorker: owned.filter((c) => c.runner !== 'claude').length,
    autoApproved: approved.length - owned.length,
    workerHalt: workerHalt(d.trace),
  };
}
