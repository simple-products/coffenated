import type { Card, CardStore } from '../approvals/cardStore.js';
import type { Exec } from '../exec.js';
import { storedPause } from '../scheduler.js';
import { HEARTBEAT_KEY } from '../serveLink.js';
import type { OpsReads } from '../store/opsReads.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import { workerHalt } from '../workers/halt.js';
import { INTEGRATION_BRANCH } from '../workers/integration.js';
import { runCmd } from '../workers/worktree.js';
import { diffAlerts, readAlertState, writeAlertState, type OpenAlert } from './alerts.js';
import { runChecks, type Snapshot } from './checks.js';
import { incidentOnset, readIncidents, updateIncidents, writeIncidents } from './incidents.js';
import { probeServices, tcpProbe, type PortProbe } from './services.js';
import { DEFAULT_SUPERVISOR_THRESHOLDS } from './thresholds.js';

/**
 * `hub supervise --once`: read the hub (DB, dashboard ping, git), run the tier 0 checks, and turn what they see into
 * alerts: one Telegram message per new incident, one "resolved" when it clears, and the open set in hub_state for the
 * dashboard banner. Crash-safe: the notification ledger dedups every send, so a rerun repeats nothing.
 */

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

export interface SnapshotDeps {
  config: HubConfig;
  store: StateRW;
  cards: CardStore;
  ops: OpsReads;
  exec: Exec;
  /** Dashboard HTTP (tests); default global fetch. */
  fetch?: typeof fetch;
  /** Postgres/Redis port probe (tests); default a TCP connect to 127.0.0.1. */
  probePort?: PortProbe;
}

/** Finished cards read for the failure and backlog checks (newest activity first). */
const RECENT_CARDS = 300;
const PING_TIMEOUT_MS = 5_000;
const GIT_TIMEOUT_MS = 15_000;

export function dashboardUrl(config: Pick<HubConfig, 'dashboard'>): string {
  const host = config.dashboard.host.includes(':') ? `[${config.dashboard.host}]` : config.dashboard.host;
  return `http://${host}:${config.dashboard.port}/api/now`;
}

async function pingDashboard(config: HubConfig, doFetch: typeof fetch): Promise<NonNullable<Snapshot['dashboard']>> {
  const url = dashboardUrl(config);
  try {
    const res = await doFetch(url, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
    return { url, ok: res.ok, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { url, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Commits on origin/hub/integration not on origin/<main>, and the oldest one's commit time; null when git cannot say. */
export async function integrationAhead(config: HubConfig, exec: Exec): Promise<Snapshot['integrationAhead']> {
  try {
    const out = await runCmd(exec, 'git', [
      'log', '--format=%cI', `origin/${config.observedBranch}..origin/${INTEGRATION_BRANCH}`, '--',
    ], config.observedRepoPath, { timeoutMs: GIT_TIMEOUT_MS });
    const times = out.split('\n').map((l) => l.trim()).filter((l) => Number.isFinite(Date.parse(l)));
    if (times.length === 0) return { commits: 0, oldestAt: '' };
    const oldest = times.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
    return { commits: times.length, oldestAt: new Date(Date.parse(oldest)).toISOString() };
  } catch {
    return null;
  }
}

export async function buildSnapshot(d: SnapshotDeps, nowMs: number): Promise<Snapshot> {
  const hub = (c: Card): boolean => c.runner === 'hub';
  const live = d.cards.list({ statuses: ['approved', 'running'] }).filter(hub);
  const finished = d.cards.list({ statuses: ['done', 'failed'], order: 'activity', limit: RECENT_CARDS }).filter(hub);
  const [dashboard, ahead, services] = await Promise.all([
    pingDashboard(d.config, d.fetch ?? fetch),
    integrationAhead(d.config, d.exec),
    probeServices(d.exec, d.probePort ?? tcpProbe),
  ]);
  return {
    nowMs,
    serveHeartbeat: d.store.getState(HEARTBEAT_KEY),
    dashboard,
    halt: workerHalt(d.store),
    pausedUntil: storedPause(d.store),
    readyCards: live.filter((c) => c.status === 'approved' && d.cards.dependencies(c).ready),
    cards: [...live.filter((c) => c.status === 'running'), ...finished],
    runningRuns: d.ops.runningRuns(),
    integrationAhead: ahead,
    services,
  };
}

export interface SuperviseResult {
  open: OpenAlert[];
  raised: OpenAlert[];
  resolved: OpenAlert[];
}

/**
 * Run the checks on `snapshot` and update alerts. Order is crash-safe: "resolved" is sent before the open set is
 * written (a rerun finds the alert still open and the ledger skips the resend), and every open alert is offered to
 * the notifier after the write (an alert whose send a crash cut off goes out on the next run, never twice).
 */
export async function superviseOnce(
  d: { store: StateRW; notifier: Notifier; config: Pick<HubConfig, 'supervisor'>; redact: (s: string) => string },
  snapshot: Snapshot,
): Promise<SuperviseResult> {
  const nowIso = new Date(snapshot.nowMs).toISOString();
  const thresholds = d.config.supervisor ?? DEFAULT_SUPERVISOR_THRESHOLDS;
  const seen = runChecks(snapshot, thresholds).map((a) => ({ ...a, text: d.redact(a.text) }));
  const before = readAlertState(d.store);
  const diff = diffAlerts(before.alerts, seen, nowIso);
  for (const a of diff.resolved) await d.notifier.supervisorResolved(a, snapshot.nowMs);
  // The incident log (daily summary) is written before the open set, so a rerun after a crash repeats this step.
  writeIncidents(d.store, updateIncidents(
    readIncidents(d.store), diff, (a) => incidentOnset(a, snapshot, thresholds), nowIso,
  ));
  writeAlertState(d.store, { checkedAt: nowIso, alerts: diff.open });
  for (const a of diff.open) await d.notifier.supervisorAlert(a);
  return diff;
}
