import type { Phase, ProductivityWrites } from './store.js';

export interface PhaseContext {
  runId: string;
  cardId: string;
  projectId?: string;
  nodeId?: string;
}

export interface PhaseRecorder {
  /** Time `fn` as `phase`; a throw is recorded as failed and rethrown unchanged. */
  time<T>(phase: Phase, fn: () => Promise<T>, attempt?: number): Promise<T>;
  /** Record a phase whose start and end are already known (queue time). */
  span(phase: Phase, startedAt: string, endedAt: string): void;
}

export function createPhaseRecorder(
  writes: Pick<ProductivityWrites, 'recordPhase'>, ctx: PhaseContext, now: () => number = Date.now,
): PhaseRecorder {
  const base = { runId: ctx.runId, cardId: ctx.cardId, ...(ctx.projectId ? { projectId: ctx.projectId } : {}), ...(ctx.nodeId ? { nodeId: ctx.nodeId } : {}) };
  return {
    async time(phase, fn, attempt = 1) {
      const start = now();
      let status: 'ok' | 'failed' = 'ok';
      try {
        return await fn();
      } catch (err) {
        status = 'failed';
        throw err;
      } finally {
        writes.recordPhase({ ...base, phase, attempt, startedAt: new Date(start).toISOString(), endedAt: new Date(now()).toISOString(), status });
      }
    },
    span(phase, startedAt, endedAt) {
      writes.recordPhase({ ...base, phase, startedAt, endedAt });
    },
  };
}
