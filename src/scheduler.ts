import type { Redactor } from './redact.js';
import { runReview, type ReviewDeps, type ReviewOutcome } from './reporter/run.js';
import { acquireRunLock, runLockHolder } from './runLock.js';
import { REVIEW_RUNNING_KEY } from './serveLink.js';

export interface SchedulerState {
  lastFullSlot: string | null;
  lastLightSlot: string | null;
  pausedUntil: number | null;
  /** When a full review last completed (ms), scheduled or started from the dashboard. */
  lastFullAt: number | null;
}

export interface DueJob {
  type: 'full' | 'light';
  slot: string;
}

const FULL_FROM = 2;
const FULL_TO = 7;
const LIGHT_FROM = 8;
const LIGHT_TO = 20;
const DEFAULT_TICK_MS = 60_000;
const DEFAULT_PAUSE_MS = 5 * 60 * 60 * 1000;
const KEY_FULL_SLOT = 'last_full_slot';
const KEY_LIGHT_SLOT = 'last_light_slot';
const KEY_PAUSED = 'paused_until';
const KEY_DAILY_SLOT = 'last_daily_slot';
const KEY_FULL_AT = 'last_full_at';
/** A full review that completed this recently stands in for the scheduled one (no second 3M-token run). */
const FULL_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const DAILY_HOUR = 8;
/** Longest after-review (release proposal) or worker kick may take before the review lane is freed anyway. */
const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000;

const pad = (n: number): string => String(n).padStart(2, '0');
const dayOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * How often a project is reviewed. `every2h` (the configured project's default): light every 2 h 08:00–20:00, full
 * nightly 02:00–07:59. The others (onboarded projects, from workflow.json): one light review at 10:00 every day, on
 * weekdays or on Mondays, and a full review in the Sunday night window.
 */
export type ReviewCadence = 'every2h' | 'daily' | 'weekdays' | 'weekly';
export const isReviewCadence = (v: unknown): v is ReviewCadence =>
  v === 'every2h' || v === 'daily' || v === 'weekdays' || v === 'weekly';
const LIGHT_HOUR = 10;
const WEEKLY_FULL_COOLDOWN_MS = 6 * 24 * 60 * 60 * 1000;

/** What (if anything) is due at `now` (local time) for a project reviewed at `cadence`. */
export function dueJob(now: Date, s: SchedulerState, cadence: ReviewCadence = 'every2h'): DueJob | null {
  if (s.pausedUntil !== null && s.pausedUntil > now.getTime()) return null;
  const hour = now.getHours();
  const weekday = now.getDay();
  if (hour >= FULL_FROM && hour <= FULL_TO && (cadence === 'every2h' || weekday === 0)) {
    const slot = `full-${dayOf(now)}`;
    const cooldown = cadence === 'every2h' ? FULL_COOLDOWN_MS : WEEKLY_FULL_COOLDOWN_MS;
    if (s.lastFullAt !== null && now.getTime() - s.lastFullAt < cooldown) return null;
    return s.lastFullSlot === slot ? null : { type: 'full', slot };
  }
  if (cadence !== 'every2h') {
    const day = cadence === 'daily' || (cadence === 'weekdays' && weekday >= 1 && weekday <= 5) || (cadence === 'weekly' && weekday === 1);
    if (!day || hour !== LIGHT_HOUR) return null;
    const slot = `light-${dayOf(now)}-${pad(hour)}`;
    return s.lastLightSlot === slot ? null : { type: 'light', slot };
  }
  if (hour >= LIGHT_FROM && hour <= LIGHT_TO && hour % 2 === 0) {
    const slot = `light-${dayOf(now)}-${pad(hour)}`;
    return s.lastLightSlot === slot ? null : { type: 'light', slot };
  }
  return null;
}

/** The daily summary slot due at `now` (local hour 8, once per day), or null. */
export function dueDaily(now: Date, lastDailySlot: string | null): string | null {
  if (now.getHours() !== DAILY_HOUR) return null;
  const slot = `daily-${dayOf(now)}`;
  return lastDailySlot === slot ? null : slot;
}

export interface SchedulerOptions {
  tickMs?: number;
  /** Injectable for tests. */
  runReview?: typeof runReview;
  /** Redacts logged error text. */
  redactor?: Redactor;
  /** Default console.error. */
  log?: (line: string) => void;
  /** Called after every review outcome (also skipped/paused/failed) with the stored numeric pause, if any. */
  afterReview?: (outcome: ReviewOutcome, pausedUntil: number | null) => Promise<void>;
  /** Called after every review attempt, after `afterReview` (kicks the worker queue). */
  onReviewDone?: () => void;
  /** Sends the daily summary for `day` (YYYY-MM-DD); runs alongside reviews, never waits for the run lock. */
  dailySummary?: (day: string, now: Date) => Promise<void>;
  /** Timeout for after-review and the worker kick (default 10 min); a step that hangs longer is logged and left behind. */
  stepTimeoutMs?: number;
  /** Review schedule (default every2h). */
  cadence?: ReviewCadence;
  /**
   * Hub-wide review turn (several projects): a release when this project may review now, else null (try next tick).
   * `owner` is a dashboard button: it waits only for a review already running elsewhere.
   */
  reviewTurn?: (by: 'schedule' | 'owner') => (() => void) | null;
}

/** runNow's answer; a busy one says why (the review in flight here, or who holds the run lock). */
export type RunNowResult = { status: 'started' | 'paused' } | { status: 'busy'; reason: string };

/** Mirrors the orchestrator: a non-numeric stored value counts as a 5 h pause from now. */
function readPausedUntil(deps: ReviewDeps): number | null {
  const stored = deps.store.getState(KEY_PAUSED);
  if (stored === null) return null;
  const n = Number(stored);
  if (Number.isFinite(n)) return n;
  const until = deps.now() + DEFAULT_PAUSE_MS;
  deps.store.setState(KEY_PAUSED, String(until));
  return until;
}

const storedNumber = (stored: string | null): number | null => {
  const n = Number(stored);
  return stored !== null && stored.trim() !== '' && Number.isFinite(n) ? n : null;
};

/** The stored numeric pause (ms), or null when absent or not a number. */
export function storedPause(state: { getState(key: string): string | null }): number | null {
  return storedNumber(state.getState(KEY_PAUSED));
}

/** Whether a scheduled review is due at `now`, read without side effects (the worker yields the run lock to it). */
export function reviewDue(state: { getState(key: string): string | null }, now: Date, cadence: ReviewCadence = 'every2h'): boolean {
  return dueJob(now, {
    lastFullSlot: state.getState(KEY_FULL_SLOT),
    lastLightSlot: state.getState(KEY_LIGHT_SLOT),
    pausedUntil: storedPause(state),
    lastFullAt: storedNumber(state.getState(KEY_FULL_AT)),
  }, cadence) !== null;
}

function readState(deps: ReviewDeps): SchedulerState {
  return {
    lastFullSlot: deps.store.getState(KEY_FULL_SLOT),
    lastLightSlot: deps.store.getState(KEY_LIGHT_SLOT),
    pausedUntil: readPausedUntil(deps),
    lastFullAt: storedNumber(deps.store.getState(KEY_FULL_AT)),
  };
}

/** runReview skipped because another review holds the run lock: retry on the next tick. */
const lockBusy = (o: ReviewOutcome): boolean => o.status === 'skipped' && o.runId === null;

function recordSlot(deps: ReviewDeps, job: DueJob, outcome: ReviewOutcome | null): void {
  if (job.type === 'light') deps.store.setState(KEY_LIGHT_SLOT, job.slot);
  else if (outcome === null || (outcome.status !== 'paused' && !lockBusy(outcome))) deps.store.setState(KEY_FULL_SLOT, job.slot);
}

interface Logs {
  log: (line: string) => void;
  redact: (err: unknown) => string;
  /** Runs `fn`, logging (redacted) instead of throwing. */
  guarded: (what: string, fn: () => unknown) => Promise<void>;
}

function makeLogs(opts: SchedulerOptions): Logs {
  const log = opts.log ?? ((line: string) => console.error(line));
  const redact = (err: unknown): string => {
    const text = err instanceof Error ? err.message : String(err);
    return opts.redactor ? opts.redactor.text(text) : text;
  };
  const stepMs = opts.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const guarded = async (what: string, fn: () => unknown): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${String(stepMs)} ms`)), stepMs);
      timer.unref();
    });
    try {
      await Promise.race([Promise.resolve().then(fn), timeout]);
    } catch (err) {
      log(`scheduler: ${what}: ${redact(err)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  return { log, redact, guarded };
}

interface Lane {
  busy(): boolean;
  /** What is in flight ("light review (dashboard light) since <iso>"), or null when idle. */
  current(): string | null;
  /** Runs `work`; the lane is freed when it settles, also when it throws. */
  start(work: () => Promise<void>, label: string): void;
  wait(): Promise<void>;
}

/** At most one piece of work in flight per lane. */
function lane(now: () => number): Lane {
  let inFlight: Promise<void> | null = null;
  let label: string | null = null;
  return {
    busy: () => inFlight !== null,
    current: () => (inFlight ? label : null),
    start(work, what) {
      const p: Promise<void> = Promise.resolve()
        .then(work)
        .catch(() => undefined)
        .finally(() => {
          if (inFlight === p) {
            inFlight = null;
            label = null;
          }
        });
      inFlight = p;
      label = `${what} since ${new Date(now()).toISOString()}`;
    },
    wait: async () => { if (inFlight) await inFlight; },
  };
}

/** Mirror the review lane in hub_state, so a dashboard in its own process can tell a review is in progress. */
function markReviewLane(deps: ReviewDeps, logs: Logs, value: string): void {
  try {
    deps.store.setState(REVIEW_RUNNING_KEY, value);
  } catch (err) {
    logs.log(`scheduler: could not record the review lane: ${logs.redact(err)}`);
  }
}

/** Runs one review job, logging when it starts and ends (with the outcome) so a stuck lane shows in the log. */
async function runJob(
  deps: ReviewDeps, opts: SchedulerOptions, logs: Logs, type: DueJob['type'], due: DueJob | null,
): Promise<void> {
  const trigger = due ? `schedule ${type}` : `dashboard ${type}`;
  const startedAt = Date.now();
  logs.log(`scheduler: ${type} review job started (${trigger})`);
  let outcome: ReviewOutcome | null = null;
  try {
    outcome = await reviewSteps(deps, opts, logs, type, due);
  } finally {
    const runId = outcome?.runId ? ` run ${outcome.runId}` : '';
    const secs = String(Math.round((Date.now() - startedAt) / 1000));
    logs.log(`scheduler: ${type} review job ended (${trigger}): ${outcome?.status ?? 'no outcome'}${runId} after ${secs} s`);
  }
}

/** Runs one review, records the slot (scheduled jobs only), then after-review and the worker kick. */
async function reviewSteps(
  deps: ReviewDeps, opts: SchedulerOptions, logs: Logs, type: DueJob['type'], due: DueJob | null,
): Promise<ReviewOutcome | null> {
  const run = opts.runReview ?? runReview;
  let outcome: ReviewOutcome | null = null;
  try {
    outcome = due ? await run(deps, type, `schedule ${type}`) : await run(deps, type, `dashboard ${type}`, { force: true });
  } catch (err) {
    logs.log(`scheduler: ${type} review failed: ${logs.redact(err)}`);
  }
  const done = outcome;
  if (due) await logs.guarded('could not record slot', () => recordSlot(deps, due, done));
  if (type === 'full' && (done?.status === 'ok' || done?.status === 'partial')) {
    await logs.guarded('could not record the full review', () => deps.store.setState(KEY_FULL_AT, String(deps.now())));
  }
  const after = opts.afterReview;
  if (done && after) await logs.guarded('after-review failed', () => after(done, storedPause(deps.store)));
  await logs.guarded('worker kick failed', () => opts.onReviewDone?.());
  return done;
}

/** The due review job (if any). */
function reviewDueNow(deps: ReviewDeps, opts: SchedulerOptions, logs: Logs): DueJob | null {
  try {
    return dueJob(new Date(deps.now()), readState(deps), opts.cadence);
  } catch (err) {
    logs.log(`scheduler: tick failed: ${logs.redact(err)}`);
    return null;
  }
}

/** The daily summary (if due now) as work; the slot is recorded before sending, so it fires once. */
function dailyWork(deps: ReviewDeps, opts: SchedulerOptions, logs: Logs): (() => Promise<void>) | null {
  const send = opts.dailySummary;
  if (!send) return null;
  const now = new Date(deps.now());
  try {
    const slot = dueDaily(now, deps.store.getState(KEY_DAILY_SLOT));
    if (!slot) return null;
    deps.store.setState(KEY_DAILY_SLOT, slot);
  } catch (err) {
    logs.log(`scheduler: daily tick failed: ${logs.redact(err)}`);
    return null;
  }
  return () => logs.guarded('daily summary failed', () => send(dayOf(now), now));
}

/**
 * Reviews (one at a time) and the daily summary run in separate lanes: the summary never waits for
 * or blocks a review, and needs no run lock.
 */
export interface Scheduler {
  stop(): Promise<void>;
  /**
   * Start a review now (dashboard button): busy, with the reason, while a review runs in this process or another
   * process holds the run lock, else started. Forced (light runs even with no new commit) and records no schedule slot.
   */
  runNow(type: DueJob['type']): RunNowResult;
}

export function startScheduler(deps: ReviewDeps, opts: SchedulerOptions = {}): Scheduler {
  const logs = makeLogs(opts);
  const reviews = lane(deps.now);
  const daily = lane(deps.now);
  let stopped = false;
  // Clear a lane mark left by a hub serve that stopped mid-review.
  markReviewLane(deps, logs, '');

  /** Runs a review job in the review lane, mirrored in hub_state while it runs. */
  const startReview = (type: DueJob['type'], due: DueJob | null, turn: () => void = () => undefined): void => {
    const trigger = due ? `schedule ${type}` : `dashboard ${type}`;
    markReviewLane(deps, logs, JSON.stringify({ type, trigger, at: new Date(deps.now()).toISOString() }));
    reviews.start(async () => {
      try {
        await runJob(deps, opts, logs, type, due);
      } finally {
        turn();
        markReviewLane(deps, logs, '');
      }
    }, `${type} review (${trigger})`);
  };

  const tick = (): void => {
    if (stopped) return;
    if (!daily.busy()) {
      const work = dailyWork(deps, opts, logs);
      if (work) daily.start(work, 'daily summary');
    }
    if (!reviews.busy()) {
      const job = reviewDueNow(deps, opts, logs);
      if (job) {
        const turn = opts.reviewTurn ? opts.reviewTurn('schedule') : () => undefined;
        if (turn) startReview(job.type, job, turn);
      }
    }
  };

  const timer = setInterval(tick, opts.tickMs ?? DEFAULT_TICK_MS);
  timer.unref();
  tick();
  return {
    runNow(type) {
      if (stopped) return { status: 'busy', reason: 'hub serve is stopping' };
      const current = reviews.current();
      if (current) return { status: 'busy', reason: `${current} is still running` };
      const pause = storedPause(deps.store);
      if (pause !== null && pause > deps.now()) return { status: 'paused' };
      // Probe only: the review takes the lock itself. A lock taken in between makes it return 'skipped'.
      const probe = acquireRunLock(deps.config.dataDir);
      if (!probe) {
        const holder = runLockHolder(deps.config.dataDir);
        const who = holder ? `pid ${String(holder.pid)}${holder.at ? ` since ${holder.at}` : ''}` : 'this process';
        return { status: 'busy', reason: `run lock held by ${who}` };
      }
      probe.release();
      const turn = opts.reviewTurn ? opts.reviewTurn('owner') : () => undefined;
      if (!turn) return { status: 'busy', reason: "another project's review is running" };
      startReview(type, null, turn);
      return { status: 'started' };
    },
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await Promise.all([reviews.wait(), daily.wait()]);
    },
  };
}
