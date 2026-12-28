import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/store/traceStore.js';
import { createPhaseRecorder } from '../src/productivity/phases.js';
import { createProductivityWrites } from '../src/productivity/store.js';
import { parseNumstat } from '../src/productivity/size.js';

const rows = (db: ReturnType<typeof openDatabase>, sql: string): Record<string, unknown>[] =>
  db.prepare(sql).all() as Record<string, unknown>[];

describe('migrations v12 and v13', () => {
  it('seed project example and default old rows to example / local', () => {
    const db = openDatabase(':memory:');
    expect(rows(db, 'SELECT id, name FROM projects')).toEqual([{ id: 'example', name: 'Example' }]);
    db.exec(`INSERT INTO runs (id, type, trigger, status, started_at) VALUES ('r1', 'worker', 't', 'ok', 'x')`);
    expect(rows(db, 'SELECT project_id, node_id FROM runs')).toEqual([{ project_id: 'example', node_id: 'local' }]);
  });
});

describe('productivity writes', () => {
  it('records phases through the recorder, including failures', async () => {
    const db = openDatabase(':memory:');
    const w = createProductivityWrites(db);
    let t = 1_000;
    const rec = createPhaseRecorder(w, { runId: 'r', cardId: 'c' }, () => (t += 500));
    await expect(rec.time('agent', async () => 'ok')).resolves.toBe('ok');
    await expect(rec.time('checks', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    const got = rows(db, 'SELECT phase, status, started_at, ended_at FROM phase_timings ORDER BY id');
    expect(got.map((r) => [r.phase, r.status])).toEqual([['agent', 'ok'], ['checks', 'failed']]);
    expect(new Date(got[0]?.ended_at as string).getTime() - new Date(got[0]?.started_at as string).getTime()).toBe(500);
  });

  it('never throws when a write fails', () => {
    const db = openDatabase(':memory:');
    const w = createProductivityWrites(db);
    db.exec('DROP TABLE phase_timings');
    expect(() => w.recordPhase({ runId: 'r', cardId: 'c', phase: 'setup', startedAt: 'a', endedAt: 'b' })).not.toThrow();
  });

  it('upserts size and complexity per card', () => {
    const db = openDatabase(':memory:');
    const w = createProductivityWrites(db);
    const size = parseNumstat('10\t2\tsrc/a.ts');
    w.saveSize('c1', size, { points: 4, version: 1 });
    w.saveSize('c1', parseNumstat('20\t5\tsrc/a.ts'), null, 'result-line');
    const r = rows(db, 'SELECT added, removed, complexity, source FROM card_size');
    expect(r).toEqual([{ added: 20, removed: 5, complexity: null, source: 'result-line' }]);
  });

  it('samples and prunes the host', () => {
    const db = openDatabase(':memory:');
    const w = createProductivityWrites(db);
    w.sampleHost({ at: '2026-01-01T00:00:00.000Z', load1: 2, memFreeMb: 500, swapUsedMb: 10, running: 1 });
    w.sampleHost({ at: '2026-03-01T00:00:00.000Z', load1: 3, memFreeMb: 400, swapUsedMb: 20, running: 0 });
    w.pruneHostSamples('2026-02-01T00:00:00.000Z');
    expect(rows(db, 'SELECT at FROM host_samples').map((r) => r.at)).toEqual(['2026-03-01T00:00:00.000Z']);
  });
});

describe('backfill', () => {
  it('stores result-line sizes once, for recent done hub cards only', async () => {
    const { backfillSizes } = await import('../src/productivity/backfill.js');
    const db = openDatabase(':memory:');
    const add = (id: string, finished: string, result: string, status = 'done'): void => {
      db.prepare(
        `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at, finished_at, result, runner)
         VALUES (?, 'fix', 'm', ?, 't', 'd', 'high', 'fixer', ?, 'x', ?, ?, 'hub')`).run(id, `fp${id}`, status, finished, result);
    };
    add('new', '2026-12-03T00:00:00.000Z', 'branch b · 3 files changed, 90 insertions(+), 10 deletions(-)');
    add('old', '2026-01-03T00:00:00.000Z', '1 file changed, 5 insertions(+)');
    add('nostat', '2026-12-03T00:00:00.000Z', 'no changes');
    add('bad', '2026-12-03T00:00:00.000Z', '2 files changed, 4 insertions(+)', 'failed');
    const now = new Date('2026-12-04T00:00:00.000Z');
    expect(backfillSizes(db, now)).toBe(1);
    expect(backfillSizes(db, now)).toBe(0);
    expect(rows(db, 'SELECT card_id, files, added, removed, source FROM card_size')).toEqual([
      { card_id: 'new', files: 3, added: 90, removed: 10, source: 'result-line' },
    ]);
  });
});
