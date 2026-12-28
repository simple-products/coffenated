import type { Card, NotificationStore } from '../approvals/cardStore.js';
import { incidentRef, type AlertKind, type OpenAlert } from '../supervisor/alerts.js';
import type { TelegramButtons, TelegramClient } from './client.js';

export interface Notifier {
  cardOpened(c: Card): Promise<void>;
  workerResult(c: Card): Promise<void>;
  runFailed(runId: string, summary: string): Promise<void>;
  paused(untilMs: number): Promise<void>;
  dailySummary(day: string, text: string): Promise<void>;
  /** Supervisor alert, once per incident (notification kind = the alert kind, ref `subject@since`). */
  supervisorAlert(a: OpenAlert): Promise<void>;
  /** The incident cleared: once per incident (notification kind `resolved`). */
  supervisorResolved(a: OpenAlert, atMs: number): Promise<void>;
  /** A tier 1 fix failed: once per action card (notification kind `supervisor-fix`). */
  supervisorFixFailed(c: Card): Promise<void>;
  /**
   * A tier 2 (AI supervisor) outcome, once per card and outcome (notification kind `supervisor-ai`): `shipped` (a fix
   * went live), `owner` (a fix waits for the owner's card), `failed` (no fix).
   */
  supervisorAi(c: Card, outcome: SupervisorAiOutcome): Promise<void>;
}

export type SupervisorAiOutcome = 'shipped' | 'owner' | 'failed';

const AI_TITLE: Record<SupervisorAiOutcome, string> = {
  shipped: 'Hub fix shipped', owner: 'Hub fix needs the owner', failed: 'Hub AI fix failed',
};

export const ALERT_TITLE: Record<AlertKind, string> = {
  halted: 'Worker halted', serveDown: 'Hub down', stalled: 'Queue stalled', stuckCard: 'Card stuck',
  repeatedFailure: 'Repeated failure', integrationBacklog: 'Integration backlog', servicesDown: 'Database down',
};

function openFor(a: OpenAlert, atMs: number): string {
  const min = Math.max(0, Math.round((atMs - Date.parse(a.since)) / 60_000));
  return Number.isFinite(min) ? (min < 120 ? `${min} min` : `${Math.round(min / 60)} h`) : '?';
}

const pad = (n: number): string => String(n).padStart(2, '0');

function localStamp(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function findingText(c: Card, module: string): string {
  return `Approval needed · ${c.severity} · ${module}\n${c.title}\n\n${c.detail.slice(0, 1500)}\n\nWorker: ${c.workerRole} · card ${c.id}`;
}

function releaseText(c: Card, r: { version: string; target: string }): string {
  return `Release proposal · v${r.version}\n${c.detail.slice(0, 1500)}\n\nApproving tags ${r.target.slice(0, 7)} as v${r.version} on origin and pushes a hub/* branch with CHANGELOG.md and release notes.`;
}

/** An open card's message and its Approve/Reject/Details keyboard (new-card notice and the /open command). */
export function cardMessage(c: Card, moduleName: (id: string) => string): { text: string; buttons: TelegramButtons } {
  return {
    text: c.release ? releaseText(c, c.release) : findingText(c, moduleName(c.moduleId)),
    buttons: [[
      { text: 'Approve', data: `a:${c.id}` },
      { text: 'Reject', data: `r:${c.id}` },
      { text: 'Details', data: `d:${c.id}` },
    ]],
  };
}

export function createNotifier(
  client: TelegramClient | null,
  notes: NotificationStore,
  log: (s: string) => void,
  opts: { moduleName?: (id: string) => string; redact?: (s: string) => string } = {},
): Notifier {
  const moduleName = opts.moduleName ?? ((id: string) => id);
  const redact = opts.redact ?? ((s: string) => s);

  async function send(kind: string, ref: string, text: string, buttons?: TelegramButtons): Promise<void> {
    if (!notes.claim(kind, ref)) return;
    if (!client) {
      notes.markSent(kind, ref, null, 'telegram off');
      return;
    }
    try {
      const id = await client.sendMessage(text, buttons);
      notes.markSent(kind, ref, id, null);
    } catch (e) {
      const msg = redact(e instanceof Error ? e.message : String(e));
      notes.markSent(kind, ref, null, msg);
      log(`telegram notify ${kind} failed: ${msg}`);
    }
  }

  return {
    // Claimed per finding, not per card: a finding whose card went obsolete and came back is announced once ever
    // (the new card still shows on the dashboard).
    cardOpened: (c) => {
      const m = cardMessage(c, moduleName);
      return send('card', `card:${c.moduleId}:${c.fingerprint}`, m.text, m.buttons);
    },
    workerResult: (c) => send('worker', `${c.id}:${c.status}`,
      `Worker ${c.status === 'done' ? 'done' : 'failed'} · card ${c.id}\n${c.title}\n${c.result ?? ''}`),
    runFailed: (runId, summary) => send('run-failed', runId,
      `Review failed · run ${runId}\n${summary.slice(0, 1500)}`),
    paused: (untilMs) => send('pause', String(untilMs),
      `Hub paused for usage limit until ${localStamp(untilMs)}`),
    dailySummary: (day, text) => send('daily', day, text),
    supervisorAlert: (a) => send(a.kind, incidentRef(a),
      `Hub alert · ${ALERT_TITLE[a.kind]}\n${redact(a.text).slice(0, 1500)}\n\nSince ${localStamp(Date.parse(a.since))}`),
    supervisorResolved: (a, atMs) => send('resolved', `${a.kind}:${incidentRef(a)}`,
      `Resolved · ${ALERT_TITLE[a.kind]}\n${redact(a.text).split('\n')[0]?.slice(0, 500) ?? ''}\n\nOpen for ${openFor(a, atMs)}`),
    supervisorFixFailed: (c) => send('supervisor-fix', c.id,
      `Hub fix failed · ${c.title}\n${redact(c.result ?? '').slice(0, 1500)}\n\nCard ${c.id}; the owner is needed`),
    supervisorAi: (c, outcome) => send('supervisor-ai', `${c.id}:${outcome}`,
      `${AI_TITLE[outcome]} · ${c.title}\n${redact(outcome === 'owner' ? c.detail : (c.result ?? '')).slice(0, 1500)}\n\nCard ${c.id}`
      + (outcome === 'owner' ? ': approve it on the dashboard to have the Claude session take it' : '')),
  };
}
