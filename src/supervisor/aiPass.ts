import { TASK_DETAIL_MAX, TASK_TITLE_MAX, type Card, type CardStore } from '../approvals/cardStore.js';
import type { Exec } from '../exec.js';
import { withObservedGit } from '../observedGit.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import { clearHalt, HALT_KEY, workerHalt, type WorkerHalt } from '../workers/halt.js';
import { branchName, deleteLocalBranch, removeWorktree, worktreeDir } from '../workers/worktree.js';
import { finishAiRun, readAiLedger, writeAiLedger, type AiLedger } from './aiLedger.js';
import { openOwnerCard } from './aiRun.js';
import { shipFix } from './aiShip.js';
import { alertKey, type AlertKind, type OpenAlert } from './alerts.js';
import type { Snapshot } from './checks.js';
import { DEFAULT_SUPERVISOR_AI } from './thresholds.js';

/**
 * Tier 2's part of `hub supervise --once` (no model call here): end runs that crashed, ship a ready fix at a
 * boundary, and start at most one AI supervisor run (detached) for an alert open long enough. Limits: one run at a
 * time (and none while a fix waits to ship), `perDay` runs a day, one run per incident.
 */

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

export interface AiPassDeps {
  config: HubConfig;
  store: StateRW;
  cards: CardStore;
  exec: Exec;
  notifier: Notifier;
  redact: (s: string) => string;
  /** launchctl's gui domain (the serve restart). */
  uid: number;
  /** Which service manager restarts serve (see serveRestart); default this process's platform. */
  platform?: NodeJS.Platform;
  /** Starts `hub supervise --ai-run <cardId>` detached; throws when it cannot. */
  spawnRun: (cardId: string) => void;
}

export interface AiAction {
  kind: 'start' | 'crashed' | 'hold' | 'ship' | 'error';
  cardId: string;
  ok: boolean;
  text: string;
}

/** Alerts a code fix can help with; services and serve are tier 1's, the integration backlog the owner's. */
export const AI_ALERT_KINDS: readonly AlertKind[] = ['halted', 'repeatedFailure', 'stalled', 'stuckCard'];
/** A run not finished this long after its agent's time limit is treated as crashed. */
export const AI_CRASH_GRACE_MIN = 30;

const MIN = 60_000;
const DAY_MS = 24 * 60 * MIN;
const EVIDENCE_CARDS = 5;

const short = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const incidentOf = (a: OpenAlert): string => `${alertKey(a)}@${a.since}`;

/** What the run starts from: the alert, the halt and the latest failed hub cards. */
export function aiEvidence(s: Snapshot, a: OpenAlert): string {
  const failed = s.cards.filter((c) => c.runner === 'hub' && c.status === 'failed').slice(0, EVIDENCE_CARDS);
  return [
    `Alert ${a.kind} (${a.subject}), open since ${a.since}:`,
    a.text,
    ...(s.halt ? ['', `Worker halt at ${s.halt.at} after ${s.halt.failures} failed cards: ${short(s.halt.reason, 600)}`] : []),
    ...(failed.length > 0 ? ['', 'Latest failed hub cards (newest first):'] : []),
    ...failed.map((c) => `- ${c.id} · ${c.title} · ${c.finishedAt ?? '?'}: ${short(c.result ?? '', 400)}`),
  ].join('\n');
}

function note(d: AiPassDeps, cardId: string, text: string): void {
  try { d.cards.addNote(cardId, d.redact(text)); } catch { /* the card is no longer running */ }
}

/** Fails the card (when it still runs) and tells the owner. */
async function failCard(d: AiPassDeps, cardId: string, why: string): Promise<void> {
  if (d.cards.get(cardId)?.status !== 'running') return;
  d.cards.finishTask(cardId, 'failed', short(d.redact(why), TASK_DETAIL_MAX));
  const c = d.cards.get(cardId);
  if (c) await d.notifier.supervisorAi(c, 'failed').catch(() => undefined);
}

/** Runs past their time limit plus the grace: crashed. Their card fails and their worktree goes. */
async function reapCrashed(d: AiPassDeps, s: Snapshot, l: AiLedger): Promise<AiAction[]> {
  const ai = d.config.supervisor?.ai ?? DEFAULT_SUPERVISOR_AI;
  const out: AiAction[] = [];
  for (const run of l.runs) {
    if (run.finishedAt !== null || s.nowMs - Date.parse(run.startedAt) < ai.timeoutMs + AI_CRASH_GRACE_MIN * MIN) continue;
    run.finishedAt = new Date(s.nowMs).toISOString();
    run.outcome = 'crashed';
    writeAiLedger(d.store, l);
    const card = d.cards.get(run.cardId);
    if (card) {
      await withObservedGit(async () => {
        await removeWorktree(d.config, d.exec, worktreeDir(d.config, card.id)).catch(() => undefined);
        await deleteLocalBranch(d.config, d.exec, branchName(card)).catch(() => undefined);
      }).catch(() => undefined);
    }
    const why = `AI supervisor run did not finish (started ${run.startedAt}; crashed or killed)`;
    await failCard(d, run.cardId, why);
    out.push({ kind: 'crashed', cardId: run.cardId, ok: false, text: why });
  }
  return out;
}

const holdReason = (cardId: string, sha: string): string =>
  `supervisor: holding the queue to ship fix ${sha.slice(0, 8)} (card ${cardId}) once no card is running`;

/**
 * A ready fix ships at a boundary: the first pass halts the queue (no new card starts), a later pass with the queue
 * still held and no hub card running ships it. The ledger entry is cleared before shipping, so it never ships twice.
 */
async function shipStep(d: AiPassDeps, s: Snapshot, l: AiLedger): Promise<AiAction | null> {
  const ship = l.ship;
  if (!ship) return null;
  const card = d.cards.get(ship.cardId);
  if (!card || card.status !== 'running') {
    l.ship = null;
    writeAiLedger(d.store, l);
    return null;
  }
  const busy = s.cards.filter((c) => c.runner === 'hub' && c.status === 'running');
  const halt = workerHalt(d.store);
  if (ship.heldAt === null || halt === null || busy.length > 0) {
    if (halt === null) {
      const hold: WorkerHalt = { at: new Date(s.nowMs).toISOString(), failures: 0, reason: holdReason(card.id, ship.sha) };
      d.store.setState(HALT_KEY, JSON.stringify(hold));
      ship.heldByUs = true;
    }
    const first = ship.heldAt === null;
    if (first) ship.heldAt = new Date(s.nowMs).toISOString();
    writeAiLedger(d.store, l);
    const text = busy.length > 0 ? `waiting for ${busy.map((c) => c.id).join(', ')} to finish` : 'queue held; ships on the next pass';
    if (first) note(d, card.id, `queue held for the ship: ${text}`);
    return { kind: 'hold', cardId: card.id, ok: true, text };
  }
  l.ship = null;
  writeAiLedger(d.store, l);
  const r = await shipFix(d, ship, (t) => note(d, card.id, t)).catch((err: unknown) => ({ ok: false as const, owner: false, text: errText(err) }));
  if (!r.ok && ship.heldByUs) clearHalt(d.store);
  if (r.ok) {
    d.cards.finishTask(card.id, 'done', short(d.redact(r.text), TASK_DETAIL_MAX), ship.branch);
    const done = d.cards.get(card.id);
    if (done) await d.notifier.supervisorAi(done, 'shipped').catch(() => undefined);
  } else if (r.owner) {
    const owner = openOwnerCard(d, card, `branch ${ship.branch}`, ship.sha, [r.text]);
    d.cards.finishTask(card.id, 'done', short(d.redact(`needs the owner: card ${owner.id} (${r.text})`), TASK_DETAIL_MAX), ship.branch);
    await d.notifier.supervisorAi(owner, 'owner').catch(() => undefined);
  } else {
    await failCard(d, card.id, r.text);
  }
  return { kind: 'ship', cardId: card.id, ok: r.ok, text: r.text };
}

/** Start one run for the oldest eligible alert, within the limits. */
async function startRun(d: AiPassDeps, s: Snapshot, open: OpenAlert[], l: AiLedger): Promise<AiAction | null> {
  const ai = d.config.supervisor?.ai ?? DEFAULT_SUPERVISOR_AI;
  if (!ai.enabled || l.ship || l.runs.some((r) => r.finishedAt === null)) return null;
  if (l.runs.filter((r) => s.nowMs - Date.parse(r.startedAt) < DAY_MS).length >= ai.perDay) return null;
  const tried = new Set(l.runs.map((r) => r.incident));
  const alert = open
    .filter((a) => AI_ALERT_KINDS.includes(a.kind) && !tried.has(incidentOf(a)))
    .filter((a) => s.nowMs - Date.parse(a.since) >= ai.openMin * MIN)
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since))[0];
  if (!alert) return null;
  const card: Card = d.cards.createTask({
    title: short(`Supervisor AI: ${alert.kind} (${alert.subject})`, TASK_TITLE_MAX),
    detail: short(d.redact(aiEvidence(s, alert)), TASK_DETAIL_MAX),
    runner: 'claude', source: 'claude', status: 'running',
  });
  l.runs.push({ cardId: card.id, incident: incidentOf(alert), startedAt: new Date(s.nowMs).toISOString(), finishedAt: null, outcome: null });
  writeAiLedger(d.store, l);
  try {
    d.spawnRun(card.id);
  } catch (err) {
    finishAiRun(d.store, card.id, 'failed', s.nowMs);
    const why = `AI supervisor run could not start: ${errText(err)}`;
    await failCard(d, card.id, why);
    return { kind: 'start', cardId: card.id, ok: false, text: why };
  }
  note(d, card.id, `AI supervisor run started for ${alert.kind} (${alert.subject}), open since ${alert.since}; `
    + `token budget ${ai.maxTokens}, time limit ${Math.round(ai.timeoutMs / MIN)} min`);
  return { kind: 'start', cardId: card.id, ok: true, text: `for ${alert.kind} (${alert.subject})` };
}

/** One tier 2 pass after tiers 0 and 1. One step failing never stops the others. */
export async function aiPass(d: AiPassDeps, s: Snapshot, open: OpenAlert[]): Promise<AiAction[]> {
  const out: AiAction[] = [];
  const steps: ((l: AiLedger) => Promise<AiAction | AiAction[] | null>)[] = [
    (l) => reapCrashed(d, s, l),
    (l) => shipStep(d, s, l),
    (l) => startRun(d, s, open, l),
  ];
  for (const step of steps) {
    try {
      const r = await step(readAiLedger(d.store));
      if (r) out.push(...(Array.isArray(r) ? r : [r]));
    } catch (err) {
      out.push({ kind: 'error', cardId: '', ok: false, text: d.redact(`tier 2 step failed: ${errText(err)}`) });
    }
  }
  return out;
}
