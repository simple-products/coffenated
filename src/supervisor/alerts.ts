export type AlertKind =
  | 'halted' | 'serveDown' | 'stalled' | 'stuckCard' | 'repeatedFailure' | 'integrationBacklog' | 'servicesDown';
export const ALERT_KINDS: readonly AlertKind[] = [
  'halted', 'serveDown', 'stalled', 'stuckCard', 'repeatedFailure', 'integrationBacklog', 'servicesDown',
];

/** One problem a tier 0 check sees now. kind + subject identify it across runs (dedup); text says what and why. */
export interface Alert {
  kind: AlertKind;
  subject: string;
  text: string;
}

/**
 * Open supervisor alerts, kept in hub_state so a crashed or restarted supervisor picks them up; the dashboard banner
 * (`/api/supervisor`) reads the same record.
 */
export const SUPERVISOR_ALERTS_KEY = 'supervisor_alerts';

export interface OpenAlert extends Alert {
  /** When this alert was first seen (ISO); with kind + subject it names one incident. */
  since: string;
}

export interface AlertState {
  /** Last supervisor run (ISO), or null before the first. */
  checkedAt: string | null;
  alerts: OpenAlert[];
}

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const isKind = (v: unknown): v is AlertKind => (ALERT_KINDS as readonly unknown[]).includes(v);

function isOpenAlert(v: unknown): v is OpenAlert {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  return isKind(a.kind) && typeof a.subject === 'string' && typeof a.text === 'string' && typeof a.since === 'string';
}

/** The stored record; anything unreadable reads as no alerts. */
export function readAlertState(state: Pick<StateRW, 'getState'>): AlertState {
  try {
    const raw = state.getState(SUPERVISOR_ALERTS_KEY);
    if (!raw) return { checkedAt: null, alerts: [] };
    const v = JSON.parse(raw) as { checkedAt?: unknown; alerts?: unknown };
    return {
      checkedAt: typeof v.checkedAt === 'string' ? v.checkedAt : null,
      alerts: Array.isArray(v.alerts) ? v.alerts.filter(isOpenAlert) : [],
    };
  } catch {
    return { checkedAt: null, alerts: [] };
  }
}

export function writeAlertState(state: Pick<StateRW, 'setState'>, s: AlertState): void {
  state.setState(SUPERVISOR_ALERTS_KEY, JSON.stringify(s));
}

/** Three missed 5-minute runs: the supervisor's launchd job is not running (or not installed). */
export const SUPERVISOR_STALE_MS = 15 * 60_000;

export type SupervisorHeartbeat = 'never' | 'ok' | 'stale';

/** The supervisor's own heartbeat (its last `checkedAt`), shown on the dashboard whether or not alerts are open. */
export function supervisorHeartbeat(checkedAt: string | null, nowMs: number): SupervisorHeartbeat {
  const at = checkedAt === null ? NaN : Date.parse(checkedAt);
  if (!Number.isFinite(at)) return 'never';
  return nowMs - at > SUPERVISOR_STALE_MS ? 'stale' : 'ok';
}

/** kind + subject: one alert per problem, however many runs see it. */
export const alertKey = (a: Pick<Alert, 'kind' | 'subject'>): string => `${a.kind}|${a.subject}`;

/** Notification ref for one incident (kind is the notification kind): a later incident of the same problem gets a new one. */
export const incidentRef = (a: Pick<OpenAlert, 'subject' | 'since'>): string => `${a.subject}@${a.since}`;

/**
 * Merge what the checks see now into the open alerts: still-seen ones keep their `since` (text refreshed), new ones
 * open at `nowIso`, the rest are resolved.
 */
export function diffAlerts(open: OpenAlert[], seen: Alert[], nowIso: string): {
  open: OpenAlert[]; raised: OpenAlert[]; resolved: OpenAlert[];
} {
  const before = new Map(open.map((a) => [alertKey(a), a]));
  const next: OpenAlert[] = [];
  const raised: OpenAlert[] = [];
  const keys = new Set<string>();
  for (const a of seen) {
    const key = alertKey(a);
    if (keys.has(key)) continue;
    keys.add(key);
    const prev = before.get(key);
    const merged = { ...a, since: prev?.since ?? nowIso };
    next.push(merged);
    if (!prev) raised.push(merged);
  }
  return { open: next, raised, resolved: open.filter((a) => !keys.has(alertKey(a))) };
}
