import type { CardStore } from '../approvals/cardStore.js';
import { headlineText, type DeliveryHeadline } from '../dashboard/delivery.js';
import type { OpsReads } from '../store/opsReads.js';
import { PROJECT_MODULE_ID, type ReviewStore, type ScoreRow, type Severity } from '../store/reviewStore.js';
import { incidentsBetween, readIncidents, type Incident } from '../supervisor/incidents.js';
import type { PlanUsageReading } from '../types.js';
import { ALERT_TITLE } from './notifier.js';

export interface DailySummaryDeps {
  review: ReviewStore;
  ops: OpsReads;
  cards: CardStore;
  /** hub_state, for the supervisor's incident log; without it the summary says no incidents. */
  store?: { getState(key: string): string | null };
  /** Last-24 h delivery figures (dashboard/delivery.ts); null: git could not say; omitted: no line. */
  delivery?: DeliveryHeadline | null;
}

const DAY_MS = 86_400_000;
const MAX_INCIDENT_LINES = 10;
const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];
const WINDOW_LABEL: Record<PlanUsageReading['window'], string> = { five_hour: '5 h', seven_day: '7 d' };

const pad = (n: number): string => String(n).padStart(2, '0');

/** Local `YYYY-MM-DD`. */
export const localDay = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const localStamp = (d: Date): string => `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

const overallOf = (rows: ScoreRow[]): number | null =>
  rows.find((r) => r.moduleId === PROJECT_MODULE_ID && r.dimension === 'overall')?.score ?? null;

function scoreLine(review: ReviewStore): string {
  const { current, previous } = review.latestScores();
  const now = overallOf(current);
  if (now === null) return 'Overall score: no score yet';
  const before = overallOf(previous);
  if (before === null) return `Overall score: ${now} (first score)`;
  const delta = now - before;
  return `Overall score: ${now} (${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${Math.abs(delta)})`;
}

function findingsLine(review: ReviewStore): string {
  const counts = new Map<Severity, number>(SEVERITIES.map((s) => [s, 0]));
  for (const f of review.openFindings()) counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
  return `Open findings: ${SEVERITIES.map((s) => `${s} ${counts.get(s) ?? 0}`).join(' · ')}`;
}

function cardsLine(cards: CardStore, since: string): string {
  const open = cards.list({ statuses: ['open'] }).length;
  const queued = cards.list({ statuses: ['queued'] }).length;
  const finished = cards.finishedSince(since);
  const done = finished.filter((c) => c.status === 'done').length;
  const failed = finished.length - done;
  return `Cards: ${open} open · ${queued} queued · last 24 h ${done} done, ${failed} failed`;
}

function tokensLine(ops: OpsReads, since: string): string {
  const u = ops.usageSince(since);
  return `Hub tokens (24 h): ${u.counted.toLocaleString('en-US')} · ≈ $${u.costUsd.toFixed(2)} API-equivalent · not billed`;
}

function planLine(ops: OpsReads): string {
  const samples = ops.planUsage();
  if (samples.length === 0) return 'Plan usage: no reading yet';
  const parts = samples.map((p) => `${WINDOW_LABEL[p.window] ?? p.window} ${Math.round(p.utilization * 100)}%`);
  return `Plan usage: ${parts.join(' · ')}`;
}

function lastReviewLine(review: ReviewStore): string {
  const at = review.lastReviewAt();
  const ms = at === null ? NaN : Date.parse(at);
  return `Last review: ${Number.isFinite(ms) ? localStamp(new Date(ms)) : 'none yet'}`;
}

/** `42 min`, `3 h 05 min`, `2 d 4 h`. */
export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 120) return `${m} min`;
  if (m < 48 * 60) return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
}

const localTime = (iso: string): string => {
  const d = new Date(Date.parse(iso));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** The subject as shown: a repeatedFailure subject holds the raw failure signature, so only its class is named. */
const subjectOf = (i: Incident): string => (i.kind === 'repeatedFailure' ? i.subject.split(':')[0] ?? '' : i.subject);

function incidentLine(i: Incident, nowMs: number): string {
  const seen = Date.parse(i.since);
  const started = i.startedAt === null ? NaN : Date.parse(i.startedAt);
  const detect = Number.isFinite(started) ? `detected in ${duration(seen - started)}` : 'onset unknown';
  const fix = i.resolvedAt === null
    ? `still open (${duration(nowMs - seen)})`
    : `fixed in ${duration(Date.parse(i.resolvedAt) - seen)}`;
  return `· ${ALERT_TITLE[i.kind]} (${subjectOf(i)}): seen ${localTime(i.since)}, ${detect}, ${fix}`;
}

/** F8: the supervisor's incidents of the last 24 h, with time to detect (onset → alert) and time to fix (alert → clear). */
function incidentLines(state: DailySummaryDeps['store'], now: Date): string[] {
  const nowMs = now.getTime();
  const list = state ? incidentsBetween(readIncidents(state), nowMs - DAY_MS, nowMs) : [];
  if (list.length === 0) return ['Incidents (24 h): none'];
  const open = list.filter((i) => i.resolvedAt === null).length;
  const shown = list.slice(-MAX_INCIDENT_LINES);
  return [
    `Incidents (24 h): ${list.length}${open > 0 ? ` (${open} open)` : ''}`,
    ...(list.length > shown.length ? [`· … ${list.length - shown.length} earlier`] : []),
    ...shown.map((i) => incidentLine(i, nowMs)),
  ];
}

/** Deterministic daily Telegram text (no LLM). */
export function buildDailySummary(d: DailySummaryDeps, now: Date): string {
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  return [
    `Hub daily · ${localDay(now)}`,
    scoreLine(d.review),
    findingsLine(d.review),
    cardsLine(d.cards, since),
    ...(d.delivery === undefined ? [] : [headlineText('(24 h)', d.delivery)]),
    tokensLine(d.ops, since),
    planLine(d.ops),
    lastReviewLine(d.review),
    ...incidentLines(d.store, now),
  ].join('\n');
}
