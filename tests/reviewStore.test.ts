import { describe, it, expect } from 'vitest';
import { createRedactor } from '../src/redact.js';
import { openDatabase, createTraceStore } from '../src/store/traceStore.js';
import { METRIC_KEYS, PROJECT_MODULE_ID, createReviewStore } from '../src/store/reviewStore.js';

const SECRET = 's3cretvalue1';
const r = createRedactor([SECRET]);

function setup() {
  const db = openDatabase(':memory:');
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  return { db, trace, review, run: () => trace.createRun('full', 't') };
}

const finding = (runId: string, over: Record<string, string> = {}) => ({
  runId, moduleId: 'billing', severity: 'low' as const, title: 't', detail: 'd',
  agent: 'qa', fingerprint: 'fp1', ...over,
});

describe('reviewStore', () => {
  it('rejects scores that are out of range or not integers', () => {
    const { review, run } = setup();
    const runId = run();
    const base = { runId, moduleId: 'billing', dimension: 'tests' as const, reasons: '' };
    expect(() => review.recordScore({ ...base, score: 101 })).toThrow(RangeError);
    expect(() => review.recordScore({ ...base, score: 2.5 })).toThrow(RangeError);
    expect(() => review.recordScore({ ...base, score: -1 })).toThrow(RangeError);
  });

  it('returns empty state on an empty store', () => {
    const { review } = setup();
    expect(review.latestScores()).toEqual({ current: [], previous: [] });
    expect(review.latestMetrics()).toEqual([]);
    expect(review.openFindings()).toEqual([]);
    expect(review.lastReviewAt()).toBeNull();
  });

  it('splits latest scores into current and previous runs', () => {
    const { review, run } = setup();
    const [a, b, c] = [run(), run(), run()];
    const s = (runId: string, score: number) =>
      review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score, reasons: 'r' });
    s(a, 10); s(b, 20); s(b, 25); s(c, 30);
    const { current, previous } = review.latestScores();
    expect(current.map((x) => x.score)).toEqual([30]);
    expect(previous.map((x) => x.score).sort()).toEqual([20, 25]);
    expect(review.lastReviewAt()).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('lastFullReviewAt follows only scores written by full runs', () => {
    const { db, trace, review } = setup();
    const score = (runId: string, at: string) => {
      review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score: 50, reasons: 'r' });
      db.prepare('UPDATE scores SET created_at = ? WHERE run_id = ?').run(at, runId);
    };
    score(trace.createRun('light', 't'), '2026-10-01T00:00:00.000Z');
    expect(review.lastFullReviewAt()).toBeNull();
    score(trace.createRun('full', 't'), '2026-10-02T00:00:00.000Z');
    score(trace.createRun('light', 't'), '2026-10-03T00:00:00.000Z');
    expect(review.lastFullReviewAt()).toBe('2026-10-02T00:00:00.000Z');
    expect(review.lastReviewAt()).toBe('2026-10-03T00:00:00.000Z');
  });

  it('returns metrics from the newest run that wrote metrics', () => {
    const { review, run } = setup();
    const [a, b] = [run(), run()];
    review.recordMetric({ runId: a, key: 'routes_built', value: 1 });
    review.recordMetric({ runId: b, key: 'routes_built', value: 2 });
    review.recordMetric({ runId: b, key: 'routes_total', value: 3 });
    run();
    expect(review.latestMetrics().map((m) => [m.key, m.value]).sort()).toEqual([['routes_built', 2], ['routes_total', 3]]);
  });

  it('upserts findings by fingerprint keeping firstSeenAt', async () => {
    const { review, run } = setup();
    const [a, b] = [run(), run()];
    review.upsertFinding(finding(a));
    const first = review.openFindings()[0]!;
    await new Promise((res) => setTimeout(res, 5));
    review.upsertFinding(finding(b, { severity: 'high', detail: 'new' }));
    const rows = review.openFindings();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: b, severity: 'high', detail: 'new', firstSeenAt: first.firstSeenAt });
    expect(rows[0]!.lastSeenAt > first.lastSeenAt).toBe(true);
  });

  it('reopens a resolved finding when seen again', () => {
    const { review, run } = setup();
    const [a, b, c] = [run(), run(), run()];
    review.upsertFinding(finding(a));
    review.resolveFindingsNotSeen(b, ['billing'], ['qa']);
    expect(review.openFindings()).toHaveLength(0);
    review.upsertFinding(finding(c));
    expect(review.openFindings()).toHaveLength(1);
  });

  it('stamps resolved_at and the resolving run id, and clears both when the fingerprint is reported again', () => {
    const { db, review, run } = setup();
    const [a, b, c] = [run(), run(), run()];
    const row = () => db.prepare('SELECT status, resolved_at, resolved_run_id FROM findings').get() as
      { status: string; resolved_at: string | null; resolved_run_id: string | null };
    review.upsertFinding(finding(a));
    expect(row()).toEqual({ status: 'open', resolved_at: null, resolved_run_id: null });
    review.resolveFindingsNotSeen(b, ['billing'], ['qa']);
    expect(row()).toMatchObject({ status: 'resolved', resolved_run_id: b });
    expect(row().resolved_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    review.upsertFinding(finding(c));
    expect(row()).toEqual({ status: 'open', resolved_at: null, resolved_run_id: null });
    expect(review.openFindings()[0]).toMatchObject({ runId: c, status: 'open' });
  });

  it('resolves a fully reviewed module whatever the agent, keeping the agents not asked', () => {
    const { db, review, run } = setup();
    const [a, b] = [run(), run()];
    review.upsertFinding(finding(a, { fingerprint: 'architect:hex', agent: 'architect' }));
    review.upsertFinding(finding(a, { fingerprint: 'product-owner:nav', agent: 'product-owner' }));
    review.upsertFinding(finding(a, { fingerprint: 'qa:other-module', moduleId: 'search' }));
    review.upsertFinding(finding(b, { fingerprint: 'qa:seen' }));
    expect(review.resolveModuleFindingsNotSeen(b, [], [])).toBe(0);
    expect(review.resolveModuleFindingsNotSeen(b, ['billing'], ['product-owner'])).toBe(1);
    expect(review.openFindings().map((f) => f.fingerprint).sort())
      .toEqual(['product-owner:nav', 'qa:other-module', 'qa:seen']);
    expect(db.prepare("SELECT resolved_run_id FROM findings WHERE fingerprint = 'architect:hex'").get())
      .toEqual({ resolved_run_id: b });
    expect(review.resolveModuleFindingsNotSeen(b, ['billing'], [])).toBe(1);
    expect(review.openFindings({ moduleId: 'billing' }).map((f) => f.fingerprint)).toEqual(['qa:seen']);
  });

  it('resolves only unseen findings in the given modules', () => {
    const { review, run } = setup();
    const [a, b] = [run(), run()];
    review.upsertFinding(finding(a, { fingerprint: 'old' }));
    review.upsertFinding(finding(a, { fingerprint: 'other', moduleId: 'search' }));
    review.upsertFinding(finding(b, { fingerprint: 'seen' }));
    expect(review.resolveFindingsNotSeen(b, ['billing'], ['qa'])).toBe(1);
    expect(review.openFindings().map((f) => f.fingerprint).sort()).toEqual(['other', 'seen']);
    expect(review.resolveFindingsNotSeen(b, [], ['qa'])).toBe(0);
  });

  it('resolves only findings raised by the given agents', () => {
    const { review, run } = setup();
    const [a, b] = [run(), run()];
    review.upsertFinding(finding(a, { fingerprint: 'qa:x' }));
    review.upsertFinding(finding(a, { fingerprint: 'product-owner:y', agent: 'product-owner' }));
    expect(review.resolveFindingsNotSeen(b, ['billing'], [])).toBe(0);
    expect(review.resolveFindingsNotSeen(b, ['billing'], ['qa', 'security'])).toBe(1);
    expect(review.openFindings().map((f) => f.agent)).toEqual(['product-owner']);
  });

  it('orders findings by severity and honors limit and moduleId', () => {
    const { review, run } = setup();
    const a = run();
    review.upsertFinding(finding(a, { fingerprint: '1', severity: 'low' }));
    review.upsertFinding(finding(a, { fingerprint: '2', severity: 'critical' }));
    review.upsertFinding(finding(a, { fingerprint: '3', severity: 'high' }));
    review.upsertFinding(finding(a, { fingerprint: '4', severity: 'medium', moduleId: 'search' }));
    expect(review.openFindings().map((f) => f.severity)).toEqual(['critical', 'high', 'medium', 'low']);
    expect(review.openFindings({ limit: 2 })).toHaveLength(2);
    expect(review.openFindings({ moduleId: 'search' })).toHaveLength(1);
  });

  it('keeps the same fingerprint in two modules as separate findings', () => {
    const { review, run } = setup();
    const a = run();
    review.upsertFinding(finding(a, { moduleId: 'billing' }));
    review.upsertFinding(finding(a, { moduleId: 'search' }));
    const rows = review.openFindings();
    expect(rows).toHaveLength(2);
    expect(rows.map((f) => f.moduleId).sort()).toEqual(['billing', 'search']);
  });

  it('updates the title when module and fingerprint match', () => {
    const { review, run } = setup();
    review.upsertFinding(finding(run(), { title: 'old' }));
    review.upsertFinding(finding(run(), { title: 'new' }));
    const rows = review.openFindings();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe('new');
  });

  it('rolls back writes when a transaction throws, and returns the result otherwise', () => {
    const { review, run } = setup();
    const runId = run();
    expect(() =>
      review.transaction(() => {
        review.upsertFinding(finding(runId));
        review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score: 50, reasons: '' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(review.openFindings()).toEqual([]);
    expect(review.latestScores().current).toEqual([]);
    expect(review.transaction(() => 7)).toBe(7);
  });

  it('rejects an unknown score dimension', () => {
    const { review, run } = setup();
    const base = { runId: run(), moduleId: 'billing', reasons: '', score: 50 };
    expect(() => review.recordScore({ ...base, dimension: 'bogus' as 'tests' })).toThrow(RangeError);
  });

  it('exports the Plan 2 contract constants', () => {
    expect(PROJECT_MODULE_ID).toBe('project');
    expect([...METRIC_KEYS]).toEqual(['routes_built', 'routes_total', 'tests_passed', 'tests_failed']);
  });

  it('rejects unknown metric keys and non-finite values', () => {
    const { review, run } = setup();
    const runId = run();
    expect(() => review.recordMetric({ runId, key: 'loc', value: 1 })).toThrow(RangeError);
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => review.recordMetric({ runId, key: 'routes_built', value })).toThrow(RangeError);
    }
    expect(review.latestMetrics()).toEqual([]);
  });

  it('rejects an async transaction callback and rolls back its sync writes', async () => {
    const { review, run } = setup();
    const runId = run();
    const cb = async (): Promise<void> => {
      review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score: 50, reasons: '' });
      await Promise.resolve();
    };
    expect(() => review.transaction(cb as unknown as () => void)).toThrow(TypeError);
    expect(() => review.transaction(cb as unknown as () => void)).toThrow('transaction callback must be synchronous');
    await Promise.resolve();
    expect(review.latestScores().current).toEqual([]);
    expect(review.transaction(() => 1)).toBe(1); // the connection is not left inside a transaction
  });

  it('stores secrets redacted', () => {
    const { review, run, db } = setup();
    const runId = run();
    review.upsertFinding(finding(runId, { detail: `leak ${SECRET}`, title: `t ${SECRET}` }));
    review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score: 50, reasons: `r ${SECRET}` });
    const f = review.openFindings()[0]!;
    expect(f.detail).not.toContain(SECRET);
    expect(f.title).not.toContain(SECRET);
    expect(review.latestScores().current[0]!.reasons).not.toContain(SECRET);
    const raw = db.prepare('SELECT detail FROM findings').get() as { detail: string };
    expect(raw.detail).not.toContain(SECRET);
  });
});
