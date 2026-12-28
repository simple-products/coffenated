import { describe, expect, it } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { createCardStore, createNotificationStore } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { writeAlertState, type OpenAlert } from '../src/supervisor/alerts.js';
import { checkRepeatedFailure, DEFAULT_SUPERVISOR_THRESHOLDS, type Snapshot } from '../src/supervisor/checks.js';
import {
  incidentOnset, incidentsBetween, INCIDENT_KEEP_MS, readIncidents, SUPERVISOR_INCIDENTS_KEY, updateIncidents,
  writeIncidents, type Incident,
} from '../src/supervisor/incidents.js';
import { superviseOnce } from '../src/supervisor/supervise.js';
import { createNotifier } from '../src/telegram/notifier.js';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

function healthy(over: Partial<Snapshot> = {}): Snapshot {
  const nowMs = over.nowMs ?? NOW;
  return {
    nowMs, serveHeartbeat: iso(nowMs - 5_000), dashboard: { url: 'u', ok: true, error: null }, halt: null,
    pausedUntil: null, readyCards: [], cards: [], runningRuns: [], integrationAhead: null, ...over,
  };
}
const HALT_AT = iso(NOW - 3 * MIN);
const halted = (over: Partial<Snapshot> = {}): Snapshot =>
  healthy({ halt: { at: HALT_AT, failures: 3, reason: 'worker isolation breach: plugin x' }, ...over });

function setup() {
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const store = createTraceStore(db, redactor);
  void createCardStore(db, redactor);
  const notifier = createNotifier(null, createNotificationStore(db), () => undefined);
  return { store, deps: { store, notifier, config: {}, redact: (s: string) => s } };
}

const alert = (over: Partial<OpenAlert> = {}): OpenAlert =>
  ({ kind: 'halted', subject: 'worker', text: 'first\nsecond', since: iso(NOW), ...over });

describe('incidentOnset', () => {
  it('reads the onset from the halt, the serve heartbeat, the stuck run and the failures', () => {
    expect(incidentOnset(alert(), halted())).toBe(HALT_AT);
    const beat = iso(NOW - 12 * MIN);
    expect(incidentOnset(alert({ kind: 'serveDown', subject: 'serve' }), healthy({ serveHeartbeat: beat }))).toBe(beat);
    expect(incidentOnset(alert({ kind: 'serveDown', subject: 'serve' }), healthy({ serveHeartbeat: '' }))).toBeNull();
    expect(incidentOnset(alert({ kind: 'serveDown', subject: 'dashboard' }), healthy())).toBeNull();

    const act = iso(NOW - 50 * MIN);
    const run = { id: 'r1', type: 'worker', startedAt: iso(NOW - 60 * MIN), lastActivityAt: act };
    const card = { id: 'abcd0001', status: 'running', runId: 'r1' } as Card;
    const s = healthy({ cards: [card], runningRuns: [run] as Snapshot['runningRuns'] });
    expect(incidentOnset(alert({ kind: 'stuckCard', subject: 'abcd0001' }), s)).toBe(act);
    expect(incidentOnset(alert({ kind: 'stuckCard', subject: 'run:r1' }), s)).toBe(act);
    expect(incidentOnset(alert({ kind: 'stuckCard', subject: 'gone' }), s)).toBeNull();

    const failed = (id: string, at: number): Card =>
      ({ id, status: 'failed', finishedAt: iso(at), result: 'npm ci timed out after 600 s' }) as Card;
    const f = healthy({ cards: [failed('c', NOW - 5 * MIN), failed('a', NOW - 40 * MIN), failed('b', NOW - 20 * MIN)] });
    const [rep] = checkRepeatedFailure(f, DEFAULT_SUPERVISOR_THRESHOLDS);
    expect(incidentOnset(rep!, f)).toBe(iso(NOW - 20 * MIN));
    expect(incidentOnset(alert({ kind: 'stalled', subject: 'queue' }), healthy())).toBeNull();
  });
});

describe('updateIncidents', () => {
  it('adds an incident once with its onset, keeps onset and since, and resolves it once', () => {
    const a = alert();
    let log = updateIncidents([], { open: [a], resolved: [] }, () => HALT_AT, iso(NOW));
    expect(log).toEqual([{ kind: 'halted', subject: 'worker', text: 'first', startedAt: HALT_AT, since: iso(NOW), resolvedAt: null }]);
    log = updateIncidents(log, { open: [{ ...a, text: 'newer' }], resolved: [] }, () => 'ignored', iso(NOW + 5 * MIN));
    expect(log).toMatchObject([{ text: 'newer', startedAt: HALT_AT, since: iso(NOW) }]);
    log = updateIncidents(log, { open: [], resolved: [a] }, () => null, iso(NOW + 20 * MIN));
    log = updateIncidents(log, { open: [], resolved: [a] }, () => null, iso(NOW + 25 * MIN));
    expect(log).toMatchObject([{ startedAt: HALT_AT, resolvedAt: iso(NOW + 20 * MIN) }]);
  });

  it('records an alert open before the log existed when it resolves, drops orphans and prunes old ones', () => {
    const a = alert({ since: iso(NOW - 60 * MIN) });
    expect(updateIncidents([], { open: [], resolved: [a] }, () => null, iso(NOW)))
      .toEqual([{ kind: 'halted', subject: 'worker', text: 'first', startedAt: null, since: a.since, resolvedAt: iso(NOW) }]);
    const orphan: Incident = { kind: 'stalled', subject: 'queue', text: 't', startedAt: null, since: iso(NOW - MIN), resolvedAt: null };
    const old: Incident = { ...orphan, since: iso(NOW - INCIDENT_KEEP_MS - 2 * MIN), resolvedAt: iso(NOW - INCIDENT_KEEP_MS - MIN) };
    expect(updateIncidents([old, orphan], { open: [], resolved: [] }, () => null, iso(NOW))).toEqual([]);
  });
});

describe('incident log storage', () => {
  it('reads a missing, unreadable or malformed log as empty and keeps valid entries', () => {
    const { store } = setup();
    expect(readIncidents(store)).toEqual([]);
    store.setState(SUPERVISOR_INCIDENTS_KEY, '{nope');
    expect(readIncidents(store)).toEqual([]);
    const ok: Incident = { kind: 'halted', subject: 'w', text: 't', startedAt: null, since: 's', resolvedAt: null };
    store.setState(SUPERVISOR_INCIDENTS_KEY, JSON.stringify([{ kind: 'bogus' }, ok, { ...ok, startedAt: 3 }]));
    expect(readIncidents(store)).toEqual([ok]);
  });

  it('selects incidents open at any time in a window', () => {
    const inc = (since: number, resolved: number | null): Incident =>
      ({ kind: 'halted', subject: 'w', text: 't', startedAt: null, since: iso(since), resolvedAt: resolved === null ? null : iso(resolved) });
    const before = inc(NOW - 30 * 60 * MIN, NOW - 25 * 60 * MIN);
    const across = inc(NOW - 30 * 60 * MIN, NOW - 20 * 60 * MIN);
    const open = inc(NOW - 2 * 86_400_000, null);
    const later = inc(NOW + MIN, null);
    expect(incidentsBetween([before, across, open, later], NOW - 24 * 60 * MIN, NOW)).toEqual([across, open]);
  });
});

describe('superviseOnce keeps the incident log', () => {
  it('logs detect and fix times for an incident from raise to resolve', async () => {
    const s = setup();
    await superviseOnce(s.deps, halted());
    await superviseOnce(s.deps, halted({ nowMs: NOW + 5 * MIN }));
    expect(readIncidents(s.store)).toEqual([{
      kind: 'halted', subject: 'worker', text: expect.stringMatching(/^Worker halted after 3 failed cards/),
      startedAt: HALT_AT, since: iso(NOW), resolvedAt: null,
    }]);
    await superviseOnce(s.deps, healthy({ nowMs: NOW + 40 * MIN }));
    expect(readIncidents(s.store)).toMatchObject([{ startedAt: HALT_AT, since: iso(NOW), resolvedAt: iso(NOW + 40 * MIN) }]);
  });

  it('a crash between the log and the alert state leaves one incident, not two', async () => {
    const s = setup();
    // The crashed run logged an incident at NOW but never wrote the open set.
    writeIncidents(s.store, [{ kind: 'halted', subject: 'worker', text: 't', startedAt: HALT_AT, since: iso(NOW), resolvedAt: null }]);
    writeAlertState(s.store, { checkedAt: null, alerts: [] });
    await superviseOnce(s.deps, halted({ nowMs: NOW + 5 * MIN }));
    expect(readIncidents(s.store)).toMatchObject([{ since: iso(NOW + 5 * MIN), resolvedAt: null }]);
  });
});
