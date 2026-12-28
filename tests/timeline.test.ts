import { describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import type { PayloadDeps } from '../src/dashboard/payloads.js';
import { buildTimeline } from '../src/dashboard/timeline.js';
import type { ModuleDef } from '../src/modules.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { HubConfig, RunBudget } from '../src/types.js';

const NOW = new Date('2026-11-02T12:00:00.000Z');
const H = 3_600_000;
const iso = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const budget = (timeoutMs: number) => ({ maxTokensPerRun: 1, maxTokensPerAgent: 1, timeoutMs }) as RunBudget;
const budgets = { smoke: budget(120_000), light: budget(900_000), full: budget(3_600_000), worker: budget(3_600_000) };
const MODULES: ModuleDef[] = [
  { id: 'billing', name: 'Billing', frontendPaths: [], backendPaths: [], docsPaths: [] },
  { id: 'search', name: 'Search', frontendPaths: [], backendPaths: [], docsPaths: [] },
];

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const deps: PayloadDeps = {
    config: { budgets } as unknown as HubConfig, review: createReviewStore(db, r), ops: createOpsReads(db),
    trace, modules: MODULES, cards,
  };
  /** A run from `startAgo` to `endAgo` (null = still running). */
  const run = (type: 'light' | 'full' | 'worker' | 'smoke', trigger: string, startAgo: number, endAgo: number | null, status = 'ok') => {
    const id = trace.createRun(type, trigger);
    db.prepare('UPDATE runs SET started_at = ?, status = ?, finished_at = ? WHERE id = ?')
      .run(iso(startAgo), endAgo === null ? 'running' : status, endAgo === null ? null : iso(endAgo), id);
    return id;
  };
  const build = (hours = 24) => buildTimeline(deps, NOW, hours);
  return { db, cards, run, build };
}

describe('buildTimeline', () => {
  it('puts reviews in the reviews lane and worker runs in their card module lane, in module order', () => {
    const s = setup();
    const search = s.cards.createTask({ title: 'Fix slices', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'search' });
    const fac = s.cards.createTask({ title: 'Fix writes', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'billing' });
    s.run('full', 'schedule full', 5 * H, 4 * H);
    s.run('worker', `card ${search.id}`, 3 * H, 2 * H);
    s.run('worker', `card ${fac.id}`, 2 * H, H, 'failed');
    const t = s.build();
    expect(t.lanes).toEqual([
      { id: 'reviews', name: 'Reviews (whole project)' }, { id: 'billing', name: 'Billing' }, { id: 'search', name: 'Search' },
    ]);
    expect(t.jobs.map((j) => [j.lane, j.kind, j.title, j.status])).toEqual([
      ['reviews', 'review', 'Full review', 'ok'],
      ['search', 'worker', 'Fix slices', 'ok'],
      ['billing', 'worker', 'Fix writes', 'failed'],
    ]);
    expect(t.jobs[1]?.cardId).toBe(search.id);
  });

  it('carries the card worker role on worker jobs (researcher → "web" badge); reviews have none', () => {
    const s = setup();
    const research = s.cards.createTask({
      title: 'Market scan', detail: '', runner: 'hub', source: 'owner', status: 'approved', role: 'researcher',
    });
    const fix = s.cards.createTask({ title: 'Fix', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    s.run('full', 'schedule full', 5 * H, 4 * H);
    s.run('worker', `card ${research.id}`, 3 * H, 2 * H);
    s.run('worker', `card ${fix.id}`, 2 * H, H);
    expect(s.build().jobs.map((j) => [j.title, j.workerRole])).toEqual([
      ['Full review', null], ['Market scan', 'researcher'], ['Fix', 'fixer'],
    ]);
  });

  it('keeps only jobs that overlap the window; running jobs have no end', () => {
    const s = setup();
    s.run('light', 'old', 30 * H, 29 * H);
    s.run('light', 'straddles', 25 * H, 23 * H);
    s.run('full', 'live', H, null);
    const t = s.build(24);
    expect(t.from).toBe(iso(24 * H));
    expect(t.to).toBe(NOW.toISOString());
    expect(t.jobs.map((j) => [j.trigger, j.finishedAt])).toEqual([['straddles', iso(23 * H)], ['live', null]]);
    expect(t.totals).toMatchObject({ jobs: 2, running: 1, busyMs: 2 * H });
  });

  it('shows Claude-session tasks from start to finish in their module lane, with the stale flag', () => {
    const s = setup();
    const live = s.cards.createTask({ title: 'Round 10', detail: '', runner: 'claude', source: 'claude', status: 'running' });
    s.db.prepare('UPDATE approvals SET created_at = ?, decided_at = ?, started_at = ? WHERE id = ?').run(iso(30 * H), iso(30 * H), iso(30 * H), live.id);
    const done = s.cards.createTask({ title: 'Docs', detail: '', runner: 'claude', source: 'owner', status: 'approved', moduleId: 'search' });
    s.cards.claim(done.id);
    s.cards.finishTask(done.id, 'done', 'ok');
    s.db.prepare('UPDATE approvals SET started_at = ?, finished_at = ? WHERE id = ?').run(iso(3 * H), iso(2 * H), done.id);
    s.cards.createTask({ title: 'Never started', detail: '', runner: 'claude', source: 'claude', status: 'open' });
    const t = s.build();
    expect(t.jobs.map((j) => [j.lane, j.kind, j.title, j.status, j.stale])).toEqual([
      ['project', 'task', 'Round 10', 'running', true],
      ['search', 'task', 'Docs', 'done', false],
    ]);
    expect(t.lanes.map((l) => l.id)).toEqual(['search', 'project']);
    expect(t.lanes.find((l) => l.id === 'project')?.name).toBe('Whole project');
    expect(t.totals.stalled).toBe(1);
  });

  it('flags a silent running run as stuck and counts it as stalled', () => {
    const s = setup();
    s.run('full', 'silent', 4 * H, null);
    const t = s.build();
    expect(t.jobs[0]).toMatchObject({ stuck: true, status: 'running' });
    expect(t.totals.stalled).toBe(1);
  });

  it('never shows a worker run as running when its card is already failed or done', () => {
    const s = setup();
    const failed = s.cards.createTask({ title: 'Ghost', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'billing' });
    const done = s.cards.createTask({ title: 'Early end', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'search' });
    const live = s.cards.createTask({ title: 'Live', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'search' });
    s.run('worker', `card ${failed.id}`, 3 * H, null); // the stopped foreground run: row left running
    s.run('worker', `card ${done.id}`, 2 * H, null);
    s.run('worker', `card ${live.id}`, H, null);
    s.cards.finish(failed.id, 'failed', 'ENOTEMPTY');
    s.db.prepare('UPDATE approvals SET finished_at = ? WHERE id = ?').run(iso(150 * 60_000), failed.id);
    s.cards.finish(done.id, 'done', 'branch hub/early · checks passed · integrated');
    s.db.prepare('UPDATE approvals SET finished_at = ? WHERE id = ?').run(iso(3 * H), done.id); // before its run began
    s.db.prepare("UPDATE approvals SET status = 'running' WHERE id = ?").run(live.id);
    const t = s.build();
    expect(t.jobs.map((j) => [j.title, j.status, j.finishedAt, j.stuck])).toEqual([
      ['Ghost', 'failed', iso(150 * 60_000), false],
      ['Early end', 'done', iso(2 * H), false],
      ['Live', 'running', null, false],
    ]);
    expect(t.totals).toMatchObject({ running: 1, stalled: 0 });
  });

  it('skips a worker run whose card no longer exists, and accepts a 7-day window', () => {
    const s = setup();
    s.run('worker', 'card deadbeef', 2 * H, H);
    s.run('light', 'week', 100 * H, 99 * H);
    expect(s.build(24).jobs).toEqual([]);
    expect(s.build(168).jobs.map((j) => j.trigger)).toEqual(['week']);
  });
});
