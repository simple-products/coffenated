import { needsIntegration } from '../approvals/cardDeps.js';
import type { Card } from '../approvals/cardStore.js';
import type { Redactor } from '../redact.js';
import { storedPause } from '../scheduler.js';
import { clearHalt, HALT_AFTER, HALT_KEY, HALT_RETRY_MS, workerHalt, type WorkerHalt } from './halt.js';
import { runCard, type WorkerDeps } from './runCard.js';
import type { Capacity } from '../projects/capacity.js';

export type { WorkerDeps } from './runCard.js';
export { HALT_AFTER, HALT_KEY, HALT_RETRY_MS, workerHalt, type WorkerHalt } from './halt.js';

export interface WorkerQueueOptions {
  /** Wait before retrying an approved card left by a busy run lock, a pause or an error. Default 5 min. */
  retryMs?: number;
  /** Injectable for tests. */
  runCard?: (d: WorkerDeps, card: Card) => Promise<Card>;
  /** Redacts logged error text. */
  redactor?: Redactor;
  /** Default console.error. */
  log?: (line: string) => void;
  /** Keeps the machine awake while cards run; returns the release. Default: nothing (hub serve passes caffeinate). */
  keepAwake?: () => () => void;
  /** Free bytes on the data disk; below MIN_FREE_BYTES no card starts. Default: not checked (hub serve passes it). */
  freeBytes?: () => number;
  /** Cards run at the same time, each in its own worktree; never two of one module. Default 1. */
  slots?: number;
  /**
   * Hub-wide worker capacity shared with other projects: a card starts only when it grants a slot (see
   * projects/capacity.ts); a refusal leaves the card approved, and the capacity kicks this queue when its turn comes.
   */
  capacity?: { projectId: string; gate: Pick<Capacity, 'tryAcquire' | 'unwant'> };
}

/** Each card checks out the repo and installs node_modules (about 1.3 GB); keep room for that and the push. */
export const MIN_FREE_BYTES = 4 * 1024 ** 3;

/** Tries of one card that fail on a timeout or a network error before it counts as failed. */
export const TRANSIENT_TRIES = 3;
// Also git lock collisions on the observed clone (another hub process fetching at the same moment).
const TRANSIENT = /timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|signal 15|network request|cannot lock ref|Unable to create '[^']*\.lock'/i;

/** True when a card's failure comes from the machine or the network (sleep, Wi-Fi), not from the card. */
export function isTransient(result: string | null): boolean {
  return result !== null && TRANSIENT.test(result);
}

export interface WorkerQueue {
  /** Check for approved cards now; during a run it only asks for another check afterwards. */
  kick(): void;
  /** Synchronously stop starting new cards (kick becomes a no-op); an in-flight card keeps running. */
  close(): void;
  /** Stop picking cards and wait for the in-flight one. */
  stop(): Promise<void>;
}

const DEFAULT_RETRY_MS = 300_000;
function pausedNow(d: WorkerDeps): boolean {
  const until = storedPause(d.store);
  return until !== null && until > d.now();
}

function errorText(opts: WorkerQueueOptions, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return opts.redactor ? opts.redactor.text(text) : text;
}

/**
 * Run the next approved card. Returns 'next' to look for another card, 'idle' when none is left,
 * 'wait' when the card is still approved afterwards (lock busy, paused, or never moved): retry later.
 */
interface Streak {
  failures: number;
  transient: Map<string, number>;
  awake: () => void;
  diskLow: () => boolean;
  /** Cards other slots are running now (id → module): never picked again, and their modules wait. */
  claimed: Map<string, string>;
}

/** A halt older than HALT_RETRY_MS is cleared; true while one still holds. */
function halted(d: WorkerDeps): boolean {
  const halt = workerHalt(d.store);
  if (!halt) return false;
  if (d.now() - Date.parse(halt.at) < HALT_RETRY_MS) return true;
  clearHalt(d.store);
  return false;
}

async function step(
  d: WorkerDeps, run: NonNullable<WorkerQueueOptions['runCard']>, streak: Streak, cap?: WorkerQueueOptions['capacity'],
): Promise<'next' | 'idle' | 'wait'> {
  if (halted(d)) return 'idle';
  const card = d.cards.nextApproved({
    includeAuto: true,
    excludeIds: [...streak.claimed.keys()],
    excludeModules: [...new Set(streak.claimed.values())],
  });
  if (!card) {
    cap?.gate.unwant(cap.projectId);
    return 'idle';
  }
  if (pausedNow(d) || streak.diskLow()) return 'wait';
  const slot = cap ? cap.gate.tryAcquire(cap.projectId) : () => undefined;
  if (!slot) return 'idle'; // another project's turn, or over its cap: the capacity kicks this queue later
  streak.awake();
  streak.claimed.set(card.id, card.moduleId);
  let after: Card;
  try {
    after = await run(d, card);
  } finally {
    streak.claimed.delete(card.id);
    slot();
  }
  const latest = d.cards.get(card.id) ?? after;
  const why = latest.result ?? after.result;
  // Pushed but not on hub/integration (checks failed, a conflict): the card's own outcome, not a broken machine. It
  // needs the owner, so it neither counts toward a halt nor reruns as transient (its branch is already on origin).
  if (latest.status === 'failed' && needsIntegration({ ...latest, result: why ?? null })) {
    streak.transient.delete(card.id);
    return 'next';
  }
  if (latest.status === 'failed' && isTransient(why)) {
    const tries = (streak.transient.get(card.id) ?? 0) + 1;
    streak.transient.set(card.id, tries);
    if (tries < TRANSIENT_TRIES) {
      d.cards.retryFailed(card.id);
      return 'wait';
    }
  }
  if (latest.status !== 'failed') streak.transient.delete(card.id);
  if (latest.status === 'done') streak.failures = 0;
  if (latest.status === 'failed') streak.failures += 1;
  if (streak.failures >= HALT_AFTER) {
    const halt: WorkerHalt = { at: new Date(d.now()).toISOString(), failures: streak.failures, reason: latest.result ?? after.result ?? 'failed' };
    d.store.setState(HALT_KEY, JSON.stringify(halt));
    streak.failures = 0;
    // Tell the owner now: a halt blocks the whole queue (2026-12-01 sat halted 7 h unseen). Errors are ignored.
    await d.notifier.supervisorAlert({
      kind: 'halted', subject: 'worker', since: halt.at,
      text: `Worker halted after ${halt.failures} failed cards in a row; no card starts until it is resumed `
        + `(dashboard) or the halt clears in ${Math.round(HALT_RETRY_MS / 60_000)} min.\nLast reason: ${halt.reason.slice(0, 600)}`,
    }).catch(() => undefined);
    return 'idle';
  }
  return latest.status === 'approved' ? 'wait' : 'next';
}

/** Runs approved cards, up to `slots` at a time; the loops never die on an error. */
export function startWorkerQueue(d: WorkerDeps, opts: WorkerQueueOptions = {}): WorkerQueue {
  const run = opts.runCard ?? runCard;
  const log = opts.log ?? ((line: string) => console.error(line));
  let stopped = false;
  const slots = Math.max(1, opts.slots ?? 1);
  let again = false;
  const drains = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | null = null;
  let release: (() => void) | null = null;
  const streak: Streak = {
    failures: 0, transient: new Map(),
    awake: () => { release ??= opts.keepAwake?.() ?? (() => undefined); },
    diskLow: () => false,
    claimed: new Map(),
  };
  // Only the last slot to go idle lets the Mac sleep.
  const sleepOk = (): void => { if (drains.size > 1) return; release?.(); release = null; };
  let warned = false;
  streak.diskLow = () => {
    const low = opts.freeBytes !== undefined && opts.freeBytes() < MIN_FREE_BYTES;
    if (low && !warned) log(`worker queue: disk nearly full (under ${MIN_FREE_BYTES / 1024 ** 3} GB free); cards wait until there is room`);
    warned = low;
    return low;
  };

  const retryLater = (): void => {
    again = false;
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; kick(); }, opts.retryMs ?? DEFAULT_RETRY_MS);
    timer.unref();
  };

  const drain = async (): Promise<void> => {
    try {
      let next: 'next' | 'idle' | 'wait' = 'next';
      while (!stopped && next === 'next') next = await step(d, run, streak, opts.capacity);
      if (next === 'wait') retryLater();
    } catch (err) {
      log(`worker queue: ${errorText(opts, err)}`);
      retryLater();
    } finally {
      sleepOk();
    }
  };

  /** Fill the free slots; with every slot busy, only ask for another look once one finishes. */
  function kick(): void {
    if (stopped) return;
    if (drains.size >= slots) { again = true; return; }
    if (timer) { clearTimeout(timer); timer = null; }
    again = false;
    while (drains.size < slots) {
      const p: Promise<void> = drain().finally(() => {
        drains.delete(p);
        if (again && !stopped) kick();
      });
      drains.add(p);
    }
  }

  const close = (): void => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
  };

  return {
    kick,
    close,
    async stop() {
      close();
      await Promise.all([...drains]);
    },
  };
}
