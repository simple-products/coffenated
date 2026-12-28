import { ALERT_KINDS, alertKey, type Alert, type AlertKind, type OpenAlert } from './alerts.js';
import type { Snapshot } from './checks.js';
import { classifyFailure, failureSignature } from './classify.js';
import { DEFAULT_SUPERVISOR_THRESHOLDS, type SupervisorThresholds } from './thresholds.js';

/**
 * Incident log for the daily summary (F8): one entry per incident (kind + subject + since), with when the problem
 * began (when a check can tell), when the supervisor saw it, and when it cleared. Kept in hub_state
 * `supervisor_incidents`, written by `superviseOnce` together with the open alerts.
 */
export const SUPERVISOR_INCIDENTS_KEY = 'supervisor_incidents';

/** Resolved incidents are kept this long (the summary reads the last 24 h). */
export const INCIDENT_KEEP_MS = 7 * 86_400_000;
const MAX_INCIDENTS = 500;

export interface Incident {
  kind: AlertKind;
  subject: string;
  /** First line of the alert text (already redacted). */
  text: string;
  /** When the problem began (heartbeat, halt time, last agent activity, failure time); null when no check can tell. */
  startedAt: string | null;
  /** When the supervisor first saw it (the alert's `since`): time to detect = since − startedAt. */
  since: string;
  /** When it cleared (time to fix = resolvedAt − since); null while open. */
  resolvedAt: string | null;
}

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const MIN = 60_000;
const KINDS = new Set<string>(ALERT_KINDS);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

function isIncident(v: unknown): v is Incident {
  if (typeof v !== 'object' || v === null) return false;
  const i = v as Record<string, unknown>;
  return KINDS.has(String(i.kind)) && typeof i.subject === 'string' && typeof i.text === 'string'
    && typeof i.since === 'string' && (i.startedAt === null || typeof i.startedAt === 'string')
    && (i.resolvedAt === null || typeof i.resolvedAt === 'string');
}

/** The stored log; anything unreadable reads as empty. */
export function readIncidents(state: Pick<StateRW, 'getState'>): Incident[] {
  try {
    const raw = state.getState(SUPERVISOR_INCIDENTS_KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter(isIncident) : [];
  } catch {
    return [];
  }
}

export function writeIncidents(state: Pick<StateRW, 'setState'>, list: Incident[]): void {
  state.setState(SUPERVISOR_INCIDENTS_KEY, JSON.stringify(list));
}

const refOf = (i: Pick<Incident, 'kind' | 'subject' | 'since'>): string => `${alertKey(i)}@${i.since}`;

/** The finishedAt of the failure that brought a repeatedFailure group to the threshold. */
function repeatedOnset(s: Snapshot, subject: string, t: SupervisorThresholds): string | null {
  const times = s.cards
    .filter((c) => c.status === 'failed' && c.finishedAt
      && `${classifyFailure(c.result)}:${failureSignature(c.result)}` === subject
      && s.nowMs - Date.parse(c.finishedAt) < t.repeatedFailureWindowMin * MIN)
    .map((c) => c.finishedAt as string)
    .sort();
  return times[Math.max(0, t.repeatedFailures - 1)] ?? null;
}

/** When the problem behind `a` began, as far as the snapshot can tell; null otherwise. */
export function incidentOnset(a: Alert, s: Snapshot, t: SupervisorThresholds = DEFAULT_SUPERVISOR_THRESHOLDS): string | null {
  switch (a.kind) {
    case 'halted': return isoOrNull(s.halt?.at);
    case 'serveDown': return a.subject === 'serve' ? isoOrNull(s.serveHeartbeat) : null;
    case 'stuckCard': {
      const runId = a.subject.startsWith('run:')
        ? a.subject.slice(4)
        : s.cards.find((c) => c.id === a.subject)?.runId ?? null;
      return isoOrNull(s.runningRuns.find((r) => r.id === runId)?.lastActivityAt);
    }
    case 'repeatedFailure': return repeatedOnset(s, a.subject, t);
    default: return null;
  }
}

/**
 * The log after one supervisor pass: open alerts are added (or have their text refreshed; onset and since never
 * change), resolved ones get `resolvedAt`, an open entry whose alert is gone without being resolved (a crash between
 * this write and the alert-state write) is dropped, and resolved entries older than INCIDENT_KEEP_MS are pruned.
 */
export function updateIncidents(
  log: Incident[],
  diff: { open: OpenAlert[]; resolved: OpenAlert[] },
  onset: (a: OpenAlert) => string | null,
  nowIso: string,
): Incident[] {
  const byRef = new Map(log.map((i) => [refOf(i), i]));
  const openRefs = new Set(diff.open.map(refOf));
  for (const a of diff.open) {
    const prev = byRef.get(refOf(a));
    const text = a.text.split('\n')[0] ?? '';
    byRef.set(refOf(a), prev
      ? { ...prev, text, resolvedAt: null }
      : { kind: a.kind, subject: a.subject, text, startedAt: onset(a), since: a.since, resolvedAt: null });
  }
  for (const a of diff.resolved) {
    const prev = byRef.get(refOf(a));
    if (prev?.resolvedAt) continue;
    byRef.set(refOf(a), {
      kind: a.kind, subject: a.subject, text: a.text.split('\n')[0] ?? '', startedAt: null, since: a.since,
      ...prev, resolvedAt: nowIso,
    });
  }
  const nowMs = Date.parse(nowIso);
  return [...byRef.values()]
    .filter((i) => (i.resolvedAt === null
      ? openRefs.has(refOf(i))
      : nowMs - Date.parse(i.resolvedAt) <= INCIDENT_KEEP_MS))
    .sort((x, y) => x.since.localeCompare(y.since))
    .slice(-MAX_INCIDENTS);
}

/** Incidents open at any time in [fromMs, toMs]: still open, or resolved after `fromMs`, and seen before `toMs`. */
export function incidentsBetween(log: Incident[], fromMs: number, toMs: number): Incident[] {
  return log.filter((i) => Date.parse(i.since) <= toMs
    && (i.resolvedAt === null || Date.parse(i.resolvedAt) >= fromMs));
}
