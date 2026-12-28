/**
 * Tier 1 bookkeeping in hub_state (`supervisor_fixes`), so retry limits hold across runs and a crashed run never
 * repeats an action: every action is recorded before it runs.
 */

export const FIX_LEDGER_KEY = 'supervisor_fixes';

export type FixKind = 'requeue' | 'rerun' | 'resume' | 'kickstart' | 'podman' | 'prewarm';

export interface FixLedger {
  /** Action → ISO times it was tried (for the per-hour limits). */
  tries: Partial<Record<FixKind, string[]>>;
  /** Failed card id → the card that retries it ('' while it is being created). */
  requeued: Record<string, string>;
  /** Retry card id → the first failed card of its chain and which attempt it is. */
  chain: Record<string, { root: string; attempt: number }>;
  /** Halts (their `at`) already resumed. */
  resumed: string[];
}

interface StateRW {
  getState(key: string): string | null;
  setState(key: string, value: string): void;
}

const DAY_MS = 24 * 60 * 60_000;
const KEEP_IDS = 500;
const KEEP_HALTS = 50;

const empty = (): FixLedger => ({ tries: {}, requeued: {}, chain: {}, resumed: [] });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function readFixLedger(state: Pick<StateRW, 'getState'>): FixLedger {
  try {
    const raw = state.getState(FIX_LEDGER_KEY);
    if (!raw) return empty();
    const v = JSON.parse(raw) as unknown;
    if (!isObj(v)) return empty();
    const tries: FixLedger['tries'] = {};
    if (isObj(v.tries)) for (const [k, t] of Object.entries(v.tries)) tries[k as FixKind] = strings(t);
    const requeued: Record<string, string> = {};
    if (isObj(v.requeued)) for (const [k, id] of Object.entries(v.requeued)) if (typeof id === 'string') requeued[k] = id;
    const chain: FixLedger['chain'] = {};
    if (isObj(v.chain)) {
      for (const [k, c] of Object.entries(v.chain)) {
        if (isObj(c) && typeof c.root === 'string' && typeof c.attempt === 'number') chain[k] = { root: c.root, attempt: c.attempt };
      }
    }
    return { tries, requeued, chain, resumed: strings(v.resumed) };
  } catch {
    return empty();
  }
}

const lastKeys = <T>(o: Record<string, T>, n: number): Record<string, T> => Object.fromEntries(Object.entries(o).slice(-n));

/** Writes the ledger, dropping tries older than a day and all but the newest ids. */
export function writeFixLedger(state: Pick<StateRW, 'setState'>, l: FixLedger, nowMs: number): void {
  const tries: FixLedger['tries'] = {};
  for (const [k, t] of Object.entries(l.tries)) {
    const kept = (t ?? []).filter((at) => nowMs - Date.parse(at) < DAY_MS);
    if (kept.length > 0) tries[k as FixKind] = kept;
  }
  state.setState(FIX_LEDGER_KEY, JSON.stringify({
    tries, requeued: lastKeys(l.requeued, KEEP_IDS), chain: lastKeys(l.chain, KEEP_IDS), resumed: l.resumed.slice(-KEEP_HALTS),
  }));
}

/** At most `max` tries of `kind` in the last `windowMin`, and none in the last `gapMin`. */
export function mayTry(l: FixLedger, kind: FixKind, nowMs: number, limit: { max: number; windowMin: number; gapMin?: number }): boolean {
  const ages = (l.tries[kind] ?? []).map((at) => nowMs - Date.parse(at)).filter(Number.isFinite);
  if (ages.some((a) => a < (limit.gapMin ?? 0) * 60_000)) return false;
  return ages.filter((a) => a < limit.windowMin * 60_000).length < limit.max;
}

export function recordTry(l: FixLedger, kind: FixKind, nowMs: number): void {
  l.tries[kind] = [...(l.tries[kind] ?? []), new Date(nowMs).toISOString()];
}
