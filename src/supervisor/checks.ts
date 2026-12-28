import { dependencySatisfied } from '../approvals/cardDeps.js';
import type { Card } from '../approvals/cardStore.js';
import type { RunningRun } from '../store/opsReads.js';
import type { WorkerHalt } from '../workers/halt.js';
import type { Alert } from './alerts.js';
import { classifyFailure, failureSignature } from './classify.js';
import type { ServicesState } from './services.js';
import { DEFAULT_SUPERVISOR_THRESHOLDS, type SupervisorThresholds } from './thresholds.js';

export { DEFAULT_SUPERVISOR_THRESHOLDS, type SupervisorThresholds } from './thresholds.js';

/**
 * Supervisor tier 0: the F2 checks as pure functions over a snapshot of the hub (built by snapshot.ts). Each returns
 * the problems it sees now; supervise.ts turns them into deduplicated alerts and "resolved" messages.
 */

/** What the checks read; every field comes from the hub DB, the dashboard ping or git. */
export interface Snapshot {
  nowMs: number;
  /** hub_state serve_heartbeat (ISO, '' after a clean stop, null if never written). */
  serveHeartbeat: string | null;
  /** The dashboard's /api ping; null when it was not checked. */
  dashboard: { url: string; ok: boolean; error: string | null } | null;
  halt: WorkerHalt | null;
  /** Usage pause (ms) or null. */
  pausedUntil: number | null;
  /** Approved hub-runner cards whose dependencies are done and integrated (the queue could start them). */
  readyCards: Card[];
  /** Hub-runner cards: running, and the recently finished (done/failed). */
  cards: Card[];
  runningRuns: RunningRun[];
  /** Commits on hub/integration not on main, and the oldest one's time; null when git could not say. */
  integrationAhead: { commits: number; oldestAt: string } | null;
  /** Podman VM and the Postgres/Redis ports; absent when not probed. */
  services?: ServicesState | null;
}

const MIN = 60_000;
const ago = (nowMs: number, iso: string): string => {
  const m = Math.max(0, Math.round((nowMs - Date.parse(iso)) / MIN));
  return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`;
};
const olderThan = (nowMs: number, iso: string | null, ms: number): boolean => {
  const at = Date.parse(iso ?? '');
  return Number.isFinite(at) && nowMs - at >= ms;
};
const short = (s: string, max = 300): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function checkServe(s: Snapshot, t: SupervisorThresholds): Alert[] {
  const out: Alert[] = [];
  const beat = s.serveHeartbeat ?? '';
  if (beat === '') {
    out.push({ kind: 'serveDown', subject: 'serve', text: 'hub serve is not running (no heartbeat): no reviews, no worker cards' });
  } else if (!Number.isFinite(Date.parse(beat)) || olderThan(s.nowMs, beat, t.serveStaleMin * MIN)) {
    out.push({
      kind: 'serveDown', subject: 'serve',
      text: `hub serve heartbeat is stale (last beat ${ago(s.nowMs, beat)} ago): no reviews, no worker cards`,
    });
  }
  if (s.dashboard && !s.dashboard.ok) {
    out.push({
      kind: 'serveDown', subject: 'dashboard',
      text: `Dashboard not answering at ${s.dashboard.url}${s.dashboard.error ? `: ${short(s.dashboard.error, 200)}` : ''}`,
    });
  }
  return out;
}

export function checkHalt(s: Snapshot): Alert[] {
  if (!s.halt) return [];
  const h = s.halt;
  return [{
    kind: 'halted', subject: 'worker',
    text: `Worker halted after ${h.failures} failed cards in a row${h.at ? ` (${ago(s.nowMs, h.at)} ago)` : ''}; `
      + `class ${classifyFailure(h.reason)}. Last reason: ${short(h.reason)}`,
  }];
}

/** Ready approved cards but nothing running or finishing for idleQueueMin (not while halted or paused). */
export function checkStalled(s: Snapshot, t: SupervisorThresholds): Alert[] {
  if (s.halt || (s.pausedUntil !== null && s.pausedUntil > s.nowMs)) return [];
  if (s.cards.some((c) => c.status === 'running')) return [];
  const idle = t.idleQueueMin * MIN;
  const lastWork = s.cards.map((c) => Date.parse(c.finishedAt ?? c.startedAt ?? '')).filter(Number.isFinite);
  if (lastWork.some((at) => s.nowMs - at < idle)) return [];
  const waiting = s.readyCards.filter((c) => olderThan(s.nowMs, c.decidedAt ?? c.createdAt, idle));
  if (waiting.length === 0) return [];
  const oldest = waiting.reduce((a, b) => ((a.decidedAt ?? a.createdAt) <= (b.decidedAt ?? b.createdAt) ? a : b));
  return [{
    kind: 'stalled', subject: 'queue',
    text: `${waiting.length} approved card${waiting.length === 1 ? '' : 's'} ready but none running for ${t.idleQueueMin}+ min `
      + `(oldest ${oldest.id} "${short(oldest.title, 80)}", approved ${ago(s.nowMs, oldest.decidedAt ?? oldest.createdAt)} ago)`,
  }];
}

/** A running worker run with no agent activity for stuckCardMin. */
export function checkStuck(s: Snapshot, t: SupervisorThresholds): Alert[] {
  const byRun = new Map(s.cards.filter((c) => c.status === 'running' && c.runId).map((c) => [c.runId as string, c]));
  return s.runningRuns
    .filter((r) => r.type === 'worker' && olderThan(s.nowMs, r.lastActivityAt, t.stuckCardMin * MIN))
    .map((r) => {
      const card = byRun.get(r.id);
      return {
        kind: 'stuckCard' as const, subject: card ? card.id : `run:${r.id}`,
        text: `${card ? `Card ${card.id} "${short(card.title, 80)}"` : `Worker run ${r.id}`} has had no agent activity for `
          + `${ago(s.nowMs, r.lastActivityAt)} (run started ${ago(s.nowMs, r.startedAt)} ago)`,
      };
    });
}

/** The same failure on repeatedFailures or more cards within the window. */
export function checkRepeatedFailure(s: Snapshot, t: SupervisorThresholds): Alert[] {
  const window = t.repeatedFailureWindowMin * MIN;
  const groups = new Map<string, Card[]>();
  for (const c of s.cards) {
    if (c.status !== 'failed' || !c.finishedAt || olderThan(s.nowMs, c.finishedAt, window)) continue;
    const key = `${classifyFailure(c.result)}:${failureSignature(c.result)}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const out: Alert[] = [];
  for (const [key, cards] of groups) {
    if (cards.length < t.repeatedFailures) continue;
    const cls = key.slice(0, key.indexOf(':'));
    out.push({
      kind: 'repeatedFailure', subject: key,
      text: `Same failure on ${cards.length} cards in ${t.repeatedFailureWindowMin} min (class ${cls}): `
        + `${short(cards[0]?.result ?? '', 300)}\nCards: ${cards.map((c) => c.id).join(', ')}`,
    });
  }
  return out;
}

/** Done hub cards whose work never reached hub/integration, and hub/integration waiting too long for main. */
export function checkIntegration(s: Snapshot, t: SupervisorThresholds): Alert[] {
  const out: Alert[] = [];
  const window = t.integrationBacklogWindowDays * 24 * 60 * MIN;
  const stranded = s.cards.filter((c) => c.status === 'done' && c.kind !== 'release' && !dependencySatisfied(c)
    && c.finishedAt !== null && !olderThan(s.nowMs, c.finishedAt, window));
  if (stranded.length >= t.integrationBacklog) {
    out.push({
      kind: 'integrationBacklog', subject: 'not-integrated',
      text: `${stranded.length} done cards are not integrated (last ${t.integrationBacklogWindowDays} days): `
        + stranded.map((c) => c.id).join(', '),
    });
  }
  const ahead = s.integrationAhead;
  if (ahead && ahead.commits > 0 && olderThan(s.nowMs, ahead.oldestAt, t.integrationAheadHours * 60 * MIN)) {
    out.push({
      kind: 'integrationBacklog', subject: 'ahead',
      text: `hub/integration is ${ahead.commits} commit${ahead.commits === 1 ? '' : 's'} ahead of main, the oldest from `
        + `${ago(s.nowMs, ahead.oldestAt)} ago (over ${t.integrationAheadHours} h): fast-forward main once the integration checks pass`,
    });
  }
  return out;
}

/** Postgres or Redis not answering on its port (the podman VM or a container stopped). One alert per service. */
export function checkServices(s: Snapshot): Alert[] {
  const sv = s.services;
  if (!sv) return [];
  return sv.ports.filter((p) => !p.up).map((p) => ({
    kind: 'servicesDown' as const, subject: p.name,
    text: `${p.name} is not answering on port ${p.port} (container ${p.container}, podman VM ${sv.machine}): `
      + 'checks and the review sweep fail until it is back',
  }));
}

/** Every tier 0 check, in a stable order. */
export function runChecks(s: Snapshot, t: SupervisorThresholds = DEFAULT_SUPERVISOR_THRESHOLDS): Alert[] {
  return [
    ...checkServe(s, t), ...checkHalt(s), ...checkStalled(s, t), ...checkStuck(s, t),
    ...checkRepeatedFailure(s, t), ...checkIntegration(s, t), ...checkServices(s),
  ];
}
