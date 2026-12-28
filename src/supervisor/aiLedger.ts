/**
 * Tier 2 bookkeeping in hub_state (`supervisor_ai`): the AI supervisor runs (for the one-at-a-time and per-day limits,
 * and one run per incident) and the fix waiting to ship at the next boundary. Written before each step acts, so a
 * crashed supervisor never starts a second run for the same incident or ships twice.
 */

export const AI_LEDGER_KEY = 'supervisor_ai';

export type AiRunOutcome = 'ready' | 'owner' | 'no-fix' | 'failed' | 'crashed';

export interface AiRunRecord {
  /** The supervisor card the run reports on. */
  cardId: string;
  /** `kind|subject@since` of the alert it was started for. */
  incident: string;
  startedAt: string;
  /** Set by the run when it ends (or by the reaper when it never did). */
  finishedAt: string | null;
  outcome: AiRunOutcome | null;
}

/** A fix whose diff is tighten-only and whose checks passed: shipped once no hub card runs. */
export interface PendingShip {
  cardId: string;
  branch: string;
  /** The run's worktree (under `<dataDir>/worktrees/`) and its git admin dir, for the push. */
  dir: string;
  gitDir: string;
  sha: string;
  readyAt: string;
  /** When the supervisor halted the queue to reach a boundary; null until it has. */
  heldAt: string | null;
  /** The halt was the supervisor's own (else an incident's halt was already there). */
  heldByUs: boolean;
}

export interface AiLedger {
  runs: AiRunRecord[];
  ship: PendingShip | null;
}

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const KEEP_RUNS = 100;
const OUTCOMES: readonly AiRunOutcome[] = ['ready', 'owner', 'no-fix', 'failed', 'crashed'];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';

function readRun(v: unknown): AiRunRecord | null {
  if (!isObj(v) || !str(v.cardId) || !str(v.incident) || !str(v.startedAt)) return null;
  return {
    cardId: v.cardId, incident: v.incident, startedAt: v.startedAt,
    finishedAt: str(v.finishedAt) ? v.finishedAt : null,
    outcome: (OUTCOMES as readonly unknown[]).includes(v.outcome) ? (v.outcome as AiRunOutcome) : null,
  };
}

function readShip(v: unknown): PendingShip | null {
  if (!isObj(v)) return null;
  const keys = ['cardId', 'branch', 'dir', 'gitDir', 'sha', 'readyAt'] as const;
  if (!keys.every((k) => str(v[k]))) return null;
  return {
    cardId: v.cardId as string, branch: v.branch as string, dir: v.dir as string, gitDir: v.gitDir as string,
    sha: v.sha as string, readyAt: v.readyAt as string, heldAt: str(v.heldAt) ? v.heldAt : null, heldByUs: v.heldByUs === true,
  };
}

/** The stored record; anything unreadable reads as empty. */
export function readAiLedger(state: Pick<StateRW, 'getState'>): AiLedger {
  try {
    const raw = state.getState(AI_LEDGER_KEY);
    if (!raw) return { runs: [], ship: null };
    const v = JSON.parse(raw) as unknown;
    if (!isObj(v)) return { runs: [], ship: null };
    const runs = Array.isArray(v.runs) ? v.runs.map(readRun).filter((r): r is AiRunRecord => r !== null) : [];
    return { runs, ship: readShip(v.ship) };
  } catch {
    return { runs: [], ship: null };
  }
}

export function writeAiLedger(state: Pick<StateRW, 'setState'>, l: AiLedger): void {
  state.setState(AI_LEDGER_KEY, JSON.stringify({ runs: l.runs.slice(-KEEP_RUNS), ship: l.ship }));
}

/** Marks the card's run finished (no-op when it is unknown or already finished). */
export function finishAiRun(state: StateRW, cardId: string, outcome: AiRunOutcome, nowMs: number): void {
  const l = readAiLedger(state);
  const run = l.runs.find((r) => r.cardId === cardId);
  if (!run || run.finishedAt !== null) return;
  run.finishedAt = new Date(nowMs).toISOString();
  run.outcome = outcome;
  writeAiLedger(state, l);
}
