// Worker halt: after HALT_AFTER failed cards in a row the queue stops taking cards until the owner resumes it.

/** After this many failed cards in a row the queue halts (a broken login or a full disk fails every card). */
export const HALT_AFTER = 3;
/** A halt clears itself after this long, so a passing cause (a sleeping Mac, a dropped network) needs no Resume. */
export const HALT_RETRY_MS = 60 * 60 * 1000;
/** hub_state key: JSON { at, failures, reason } while halted; empty or missing when running. Cleared to resume. */
export const HALT_KEY = 'worker_halt';

export interface WorkerHalt { at: string; failures: number; reason: string }

/** The current halt, or null. */
export function workerHalt(state: { getState(key: string): string | null }): WorkerHalt | null {
  const raw = state.getState(HALT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as WorkerHalt;
  } catch {
    return { at: '', failures: HALT_AFTER, reason: raw };
  }
}

/** Resume: clear the halt (the queue picks up the next approved card on its next check). */
export function clearHalt(state: { setState(key: string, value: string): void }): void {
  state.setState(HALT_KEY, '');
}
