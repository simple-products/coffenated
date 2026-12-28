/**
 * Link between `hub serve` (scheduler and worker queue) and a `hub dashboard` running as its own process, through
 * hub_state in the shared SQLite file: serve writes a heartbeat, checks for approved cards and runs a review the
 * dashboard asked for, every few seconds. Restarting the dashboard then never interrupts a worker.
 */
export const HEARTBEAT_KEY = 'serve_heartbeat';
export const REVIEW_REQUEST_KEY = 'review_request';
/** Set by hub serve's scheduler while its review lane runs a job (JSON { type, trigger, at }), '' when idle. */
export const REVIEW_RUNNING_KEY = 'review_running';
export const LINK_POLL_MS = 5_000;
/** A heartbeat older than this means no hub serve is running. */
export const STALE_MS = 30_000;
/** The scheduler's usage-pause key (ms until which reviews and workers wait). */
const PAUSE_STATE_KEY = 'paused_until';

export interface LinkState {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

export type ReviewType = 'light' | 'full';

export function serveAlive(state: LinkState, nowMs: number): boolean {
  const at = Date.parse(state.getState(HEARTBEAT_KEY) ?? '');
  return Number.isFinite(at) && nowMs - at < STALE_MS;
}

/** A dashboard review start: started, or why not (busy carries the reason). */
export type ReviewStart = { status: 'started' | 'paused' | 'no_service' } | { status: 'busy'; reason: string };

/** Why hub serve's review lane is busy, from its hub_state mark, or null when it is idle. */
export function reviewLaneBusy(state: LinkState): string | null {
  const raw = state.getState(REVIEW_RUNNING_KEY);
  if (!raw) return null;
  try {
    const { type, trigger, at } = JSON.parse(raw) as { type?: unknown; trigger?: unknown; at?: unknown };
    return `${String(type)} review (${String(trigger)}) since ${String(at)} is still running`;
  } catch {
    return 'a review is still running';
  }
}

/**
 * From the dashboard: leave a review request for hub serve. `busy()` gives the reason a review is going now (a review
 * run, never a worker: reviews run alongside workers), or null.
 */
export function requestReview(
  state: LinkState, type: ReviewType, nowMs: number, busy: () => string | null,
): ReviewStart {
  if (!serveAlive(state, nowMs)) return { status: 'no_service' };
  const pause = Number(state.getState(PAUSE_STATE_KEY) ?? '');
  if (Number.isFinite(pause) && pause > nowMs) return { status: 'paused' };
  const reason = busy() ?? reviewLaneBusy(state);
  if (reason) return { status: 'busy', reason };
  if (state.getState(REVIEW_REQUEST_KEY)) return { status: 'busy', reason: 'an earlier review request is waiting for hub serve' };
  state.setState(REVIEW_REQUEST_KEY, JSON.stringify({ type, at: new Date(nowMs).toISOString() }));
  return { status: 'started' };
}

function takeRequest(state: LinkState): ReviewType | null {
  const raw = state.getState(REVIEW_REQUEST_KEY);
  if (!raw) return null;
  state.setState(REVIEW_REQUEST_KEY, '');
  try {
    const type = (JSON.parse(raw) as { type?: unknown }).type;
    return type === 'light' || type === 'full' ? type : null;
  } catch {
    return null;
  }
}

export interface ServeLinkHooks {
  /** Start the next approved card if the worker queue is idle (cheap when there is none). */
  kick(): void;
  runNow(type: ReviewType): ReviewStart;
  log(line: string): void;
}

export interface ServeLink {
  /** Stop beating and clear the heartbeat, so a dashboard shows the worker as gone at once. */
  stop(): void;
}

/** In hub serve: beat now and every `pollMs`. */
export function startServeLink(state: LinkState, hooks: ServeLinkHooks, opts: { pollMs?: number; now?: () => number } = {}): ServeLink {
  const now = opts.now ?? Date.now;
  const beat = (): void => {
    try {
      state.setState(HEARTBEAT_KEY, new Date(now()).toISOString());
      const type = takeRequest(state);
      if (type) {
        const r = hooks.runNow(type);
        hooks.log(`dashboard asked for a ${type} review: ${r.status}${'reason' in r ? ` (${r.reason})` : ''}`);
      }
      hooks.kick();
    } catch (err) {
      hooks.log(`serve link: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  beat();
  const timer = setInterval(beat, opts.pollMs ?? LINK_POLL_MS);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      try {
        state.setState(HEARTBEAT_KEY, '');
      } catch {
        // the store may already be closed; a stale heartbeat expires on its own
      }
    },
  };
}
