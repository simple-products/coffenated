import type { DatabaseSync } from 'node:sqlite';

/**
 * How the hub shares its capacity between projects (docs/onboarding.md, "Resources by priority"):
 * - worker slots: weighted fair queuing. When a slot is free, the project that wants one with the lowest
 *   (tokens spent in the last 24 h + an estimate for its running cards) / priority weight gets it.
 * - reviews: one at a time hub-wide; among projects with a review due, the highest weight goes first.
 * - a project turned off (`hub project disable`) and a project at its daily token cap get neither; under subscription pressure (a plan window at or above
 *   PRESSURE_AT) only projects of weight PRESSURE_MIN_WEIGHT or more (P0, P1) start new work.
 */

/** Tokens counted against a project: input + output + cache creation (cache reads are nearly free). */
export const COUNTED_TOKENS_SQL = 'i.input_tokens + i.output_tokens + i.cache_creation_tokens';
/** Assumed cost of a card still running, so a project with cards in flight does not grab every free slot. */
export const RUNNING_CARD_ESTIMATE = 200_000;
export const PRESSURE_AT = 0.8;
export const PRESSURE_MIN_WEIGHT = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A want older than this without a retry is forgotten (its queue went idle without saying so). */
const WANT_TTL_MS = 10 * 60_000;

export interface ProjectShare {
  id: string;
  weight: number;
  /** Tokens per rolling 24 h; null = no cap. */
  dailyTokenCap: number | null;
  /** Turned off by the owner: no reviews, worker slots or node leases (an owner-started review still runs). */
  off?: boolean;
}

export interface CapacityReads {
  /** Tokens counted against `projectId` since `sinceIso`. */
  spentSince(projectId: string, sinceIso: string): number;
  /** The highest plan utilization (0–1) sampled in the last hour, or null. */
  planPressure(nowMs: number): number | null;
}

export function createCapacityReads(db: DatabaseSync): CapacityReads {
  const spent = db.prepare(
    `SELECT COALESCE(SUM(${COUNTED_TOKENS_SQL}), 0) AS n FROM invocations i JOIN runs r ON r.id = i.run_id
     WHERE r.project_id = ? AND i.started_at >= ?`,
  );
  const pressure = db.prepare(
    `SELECT MAX(p.utilization) AS u FROM plan_usage p WHERE p.recorded_at >= ?
       AND p.id = (SELECT MAX(q.id) FROM plan_usage q WHERE q.window = p.window)`,
  );
  return {
    spentSince: (projectId, sinceIso) => Number((spent.get(projectId, sinceIso) as { n: number }).n),
    planPressure: (nowMs) => {
      const u = (pressure.get(new Date(nowMs - 60 * 60_000).toISOString()) as { u: number | null }).u;
      return u === null ? null : Number(u);
    },
  };
}

/** Why a project may not start new work now, or null when it may. */
export type Blocked = 'off' | 'cap' | 'pressure' | null;

export interface Capacity {
  /** A project's share; `kick` re-checks its approved cards (its worker queue's kick). */
  register(share: ProjectShare, kick: () => void): void;
  /** Change a project's share (priority or cap edited). */
  update(share: ProjectShare): void;
  /** Ask for a worker slot for a card that is ready: a release function when granted, else null (retry when kicked). */
  tryAcquire(projectId: string): (() => void) | null;
  /** The project has no card ready: forget its want. */
  unwant(projectId: string): void;
  /** Whether the project may start new work at all (cap, pressure). */
  blocked(projectId: string): Blocked;
  /**
   * Ask to start a review: a release when granted. `due` lists the projects with a review due now (by id). The owner
   * (a dashboard button) waits only for a review already running, never for a cap or another project's turn.
   */
  tryReview(projectId: string, due: () => string[], owner?: boolean): (() => void) | null;
  /** `ids` ordered for the next piece of work: lowest spend for weight first (worker nodes take cards in this order). */
  rank(projectIds: string[]): string[];
  /** For the dashboard: each project's share, spend, running cards and whether it waits. */
  snapshot(): CapacitySnapshot;
}

export interface CapacitySnapshot {
  slots: number;
  running: number;
  pressure: number | null;
  reviewing: string | null;
  projects: (ProjectShare & { spent24h: number; running: number; wants: boolean; blocked: Blocked })[];
}

export function createCapacity(opts: { slots: number; reads: CapacityReads; now: () => number }): Capacity {
  const shares = new Map<string, ProjectShare>();
  const kicks = new Map<string, () => void>();
  const running = new Map<string, number>();
  const wants = new Map<string, number>();
  let reviewing: string | null = null;
  const slots = Math.max(1, opts.slots);

  const spent24h = (id: string): number => opts.reads.spentSince(id, new Date(opts.now() - DAY_MS).toISOString());
  const totalRunning = (): number => [...running.values()].reduce((a, b) => a + b, 0);
  const blocked = (id: string): Blocked => {
    const s = shares.get(id);
    if (!s) return null;
    if (s.off) return 'off';
    if (s.dailyTokenCap !== null && spent24h(id) >= s.dailyTokenCap) return 'cap';
    const p = opts.reads.planPressure(opts.now());
    // Yielding only makes sense with another project to yield to.
    if (shares.size > 1 && p !== null && p >= PRESSURE_AT && s.weight < PRESSURE_MIN_WEIGHT) return 'pressure';
    return null;
  };
  const score = (id: string): number =>
    (spent24h(id) + (running.get(id) ?? 0) * RUNNING_CARD_ESTIMATE) / (shares.get(id)?.weight ?? 1);
  const liveWants = (): string[] => {
    const cutoff = opts.now() - WANT_TTL_MS;
    for (const [id, at] of wants) if (at < cutoff) wants.delete(id);
    return [...wants.keys()].filter((id) => blocked(id) === null);
  };
  /** The wanting project next in line: lowest score, then fewest running, then highest weight, then id. */
  const nextInLine = (): string | null => {
    const ids = liveWants();
    if (ids.length === 0) return null;
    return ids.map((id) => ({ id, s: score(id), r: running.get(id) ?? 0, w: shares.get(id)?.weight ?? 1 }))
      .sort((a, b) => a.s - b.s || a.r - b.r || b.w - a.w || a.id.localeCompare(b.id))[0]?.id ?? null;
  };
  const kickWaiting = (): void => {
    for (const id of liveWants()) setImmediate(() => kicks.get(id)?.());
  };

  return {
    register(share, kick) {
      shares.set(share.id, share);
      kicks.set(share.id, kick);
    },
    update(share) {
      shares.set(share.id, share);
    },
    tryAcquire(id) {
      if (!shares.has(id)) return () => undefined; // not managed: never held back
      if (blocked(id) !== null) {
        wants.delete(id);
        return null;
      }
      wants.set(id, opts.now());
      if (totalRunning() >= slots) return null;
      const next = nextInLine();
      if (next !== id) {
        if (next) setImmediate(() => kicks.get(next)?.());
        return null;
      }
      wants.delete(id);
      running.set(id, (running.get(id) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        running.set(id, Math.max(0, (running.get(id) ?? 1) - 1));
        kickWaiting();
      };
    },
    unwant(id) {
      wants.delete(id);
    },
    blocked,
    tryReview(id, due, owner = false) {
      if (reviewing !== null) return null;
      if (owner) {
        reviewing = id;
        return () => { if (reviewing === id) reviewing = null; };
      }
      if (blocked(id) !== null) return null;
      const w = shares.get(id)?.weight ?? 1;
      const ahead = due().some((other) => other !== id && blocked(other) === null
        && ((shares.get(other)?.weight ?? 1) > w || ((shares.get(other)?.weight ?? 1) === w && other < id)));
      if (ahead) return null;
      reviewing = id;
      return () => {
        if (reviewing === id) reviewing = null;
      };
    },
    rank(ids) {
      return ids.map((id) => ({ id, s: score(id), w: shares.get(id)?.weight ?? 1 }))
        .sort((a, b) => a.s - b.s || b.w - a.w || a.id.localeCompare(b.id)).map((x) => x.id);
    },
    snapshot() {
      return {
        slots, running: totalRunning(), pressure: opts.reads.planPressure(opts.now()), reviewing,
        projects: [...shares.values()].map((s) => ({
          ...s, spent24h: spent24h(s.id), running: running.get(s.id) ?? 0, wants: wants.has(s.id), blocked: blocked(s.id),
        })),
      };
    },
  };
}
