import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/store/traceStore.js';
import { createProductivityReads, isPeriod } from '../src/productivity/reads.js';
import { createProductivityWrites } from '../src/productivity/store.js';
import { parseNumstat } from '../src/productivity/size.js';

const NOW = new Date('2026-12-04T12:00:00.000Z');

function seed() {
  const db = openDatabase(':memory:');
  const add = (id: string, minutes: number, extra: { result?: string; node?: string; project?: string } = {}): void => {
    const start = Date.parse('2026-12-03T10:00:00.000Z');
    db.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at,
         decided_at, run_id, result, runner, started_at, finished_at, project_id, node_id)
       VALUES (?, 'fix', 'm1', ?, ?, 'd', 'high', 'fixer', 'done', 'x', ?, ?, ?, 'hub', ?, ?, ?, ?)`,
    ).run(id, `fp-${id}`, `card ${id}`, new Date(start - 600_000).toISOString(), `run-${id}`, extra.result ?? null,
      new Date(start).toISOString(), new Date(start + minutes * 60_000).toISOString(), extra.project ?? 'example', extra.node ?? 'local');
    db.prepare(`INSERT INTO runs (id, type, trigger, status, started_at) VALUES (?, 'worker', 't', 'ok', 'x')`).run(`run-${id}`);
  };
  return { db, add };
}

describe('productivity reads', () => {
  it('combines timing, stored size, result-line fallback and recorded phases', () => {
    const { db, add } = seed();
    add('a', 20, { result: 'branch x · 3 files changed, 90 insertions(+), 10 deletions(-)' });
    add('b', 40);
    createProductivityWrites(db).saveSize('b', parseNumstat('150\t50\tsrc/a.ts'), { points: 7, version: 1 });
    createProductivityWrites(db).recordPhase({
      runId: 'run-b', cardId: 'b', phase: 'checks', startedAt: '2026-12-03T10:05:00.000Z', endedAt: '2026-12-03T10:35:00.000Z',
    });
    const p = createProductivityReads(db).build({ period: '7d' }, NOW);
    expect(p.totals).toMatchObject({ cards: 2, done: 2, withSize: 2 });
    expect(p.scatter.map((s) => [s.id, s.lines, s.complexity])).toEqual([['a', 100, null], ['b', 200, 7]]);
    expect(p.phases).toEqual([{ phase: 'checks', avgMin: 30, cards: 1 }]);
    expect(p.recordedCards).toBe(1);
    expect(p.series[0]).toMatchObject({ t: '2026-12-03', cards: 2 });
  });

  it('gives one card its timeline, size and comparison with similar-sized cards', () => {
    const { db, add } = seed();
    const w = createProductivityWrites(db);
    for (const [id, min] of [['p1', 10], ['p2', 12], ['p3', 14], ['t', 30]] as const) {
      add(id, min);
      w.saveSize(id, parseNumstat('60\t40\tsrc/a.ts'), { points: 1, version: 1 });
    }
    w.recordPhase({ runId: 'run-t', cardId: 't', phase: 'agent', startedAt: '2026-12-03T10:01:00.000Z', endedAt: '2026-12-03T10:11:00.000Z' });
    w.recordPhase({ runId: 'run-t', cardId: 't', phase: 'checks', startedAt: '2026-12-03T10:11:00.000Z', endedAt: '2026-12-03T10:26:00.000Z' });
    const reads = createProductivityReads(db);
    const d = reads.cardDetail('run-t');
    expect(d).toMatchObject({ cardId: 't', minutes: 30, size: { lines: 100, complexity: 1 } });
    expect(d?.phases.map((p) => [p.phase, p.seconds])).toEqual([['agent', 600], ['checks', 900]]);
    expect(d?.unaccountedSeconds).toBe(300);
    expect(d?.band).toMatchObject({ label: '50 to 200 changed lines', cards: 3, medianMinutes: 12, ratio: 2.5 });
    expect(reads.cardDetail('t')?.cardId).toBe('t');
    expect(reads.cardDetail('nope')).toBeNull();
  });

  it('filters by project and node and excludes cards outside the period', () => {
    const { db, add } = seed();
    add('a', 10, { node: 'mac' });
    add('b', 10, { node: 'pc', project: 'other' });
    const reads = createProductivityReads(db);
    expect(reads.build({ period: '30d', node: 'mac' }, NOW).totals.cards).toBe(1);
    expect(reads.build({ period: '30d', project: 'other' }, NOW).totals.cards).toBe(1);
    expect(reads.build({ period: '24h' }, new Date('2026-12-10T00:00:00Z')).totals.cards).toBe(0);
  });

  it('returns host samples averaged by hour', () => {
    const { db } = seed();
    const w = createProductivityWrites(db);
    w.sampleHost({ at: '2026-12-04T10:00:00.000Z', load1: 2, memFreeMb: 100, swapUsedMb: 10, running: 0 });
    w.sampleHost({ at: '2026-12-04T10:01:00.000Z', load1: 4, memFreeMb: 200, swapUsedMb: 30, running: 1 });
    const p = createProductivityReads(db).build({ period: '24h' }, NOW);
    expect(p.host).toEqual([{ at: '2026-12-04T10:00:00.000Z', load1: 3, memFreeMb: 150, swapUsedMb: 20 }]);
  });

  it('validates the period', () => {
    expect(isPeriod('7d')).toBe(true);
    expect(isPeriod('1y')).toBe(false);
    expect(isPeriod(null)).toBe(false);
  });
});
