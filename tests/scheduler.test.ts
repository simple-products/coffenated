import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acquireRunLock } from '../src/runLock.js';
import type { ReviewDeps, ReviewOutcome } from '../src/reporter/run.js';
import { dueDaily, dueJob, startScheduler, type SchedulerState } from '../src/scheduler.js';
import { createRedactor } from '../src/redact.js';

const none: SchedulerState = { lastFullSlot: null, lastLightSlot: null, pausedUntil: null, lastFullAt: null };
const at = (h: number, m = 0): Date => new Date(2026, 5, 10, h, m);

describe('dueJob', () => {
  it('full at 02:00 when last full slot was yesterday', () => {
    expect(dueJob(at(2), { ...none, lastFullSlot: 'full-2026-06-09' })).toEqual({ type: 'full', slot: 'full-2026-06-10' });
  });
  it('full at 07:59 with no full slot tonight', () => {
    expect(dueJob(at(7, 59), none)).toEqual({ type: 'full', slot: 'full-2026-06-10' });
  });
  it('not due again once tonight is recorded', () => {
    expect(dueJob(at(4), { ...none, lastFullSlot: 'full-2026-06-10' })).toBeNull();
  });
  it('light, not full, at 08:00', () => {
    expect(dueJob(at(8), none)).toEqual({ type: 'light', slot: 'light-2026-06-10-08' });
  });
  it('nothing at 09:30 or 21:00 or 01:00', () => {
    expect(dueJob(at(9, 30), none)).toBeNull();
    expect(dueJob(at(21), none)).toBeNull();
    expect(dueJob(at(1), none)).toBeNull();
  });
  it('light at 10:00 unless the slot is recorded', () => {
    expect(dueJob(at(10), none)).toEqual({ type: 'light', slot: 'light-2026-06-10-10' });
    expect(dueJob(at(10), { ...none, lastLightSlot: 'light-2026-06-10-10' })).toBeNull();
  });
  it('nothing while paused', () => {
    const s = { ...none, pausedUntil: at(10).getTime() + 1000 };
    expect(dueJob(at(10), s)).toBeNull();
    expect(dueJob(at(3), { ...none, pausedUntil: at(3).getTime() + 1000 })).toBeNull();
  });
  it('skips the scheduled full when a full review finished in the last 12 hours (a manual one, say)', () => {
    const H = 3_600_000;
    expect(dueJob(at(2), { ...none, lastFullAt: at(1, 30).getTime() })).toBeNull();
    expect(dueJob(at(2), { ...none, lastFullAt: at(2).getTime() - 13 * H })).toEqual({ type: 'full', slot: 'full-2026-06-10' });
    expect(dueJob(at(10), { ...none, lastFullAt: at(9).getTime() })).toEqual({ type: 'light', slot: 'light-2026-06-10-10' });
  });
  it('an expired pause does not block', () => {
    expect(dueJob(at(10), { ...none, pausedUntil: at(9).getTime() })).not.toBeNull();
  });
});

function fakeDeps(nowDate: Date, initial: Record<string, string> = {}) {
  const state = new Map(Object.entries(initial));
  const store = { getState: (k: string) => state.get(k) ?? null, setState: (k: string, v: string) => void state.set(k, v) };
  const deps = { store, now: () => nowDate.getTime() } as unknown as ReviewDeps;
  return { deps, state };
}

const outcome = (status: ReviewOutcome['status']): ReviewOutcome => ({ runId: 'r1', status, summary: 's' });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet = (): void => undefined;

describe('startScheduler', () => {
  it('runs at most one review at a time and stop waits for it', async () => {
    const { deps, state } = fakeDeps(at(10));
    let release: (o: ReviewOutcome) => void = quiet;
    const run = vi.fn(() => new Promise<ReviewOutcome>((r) => { release = r; }));
    const s = startScheduler(deps, { tickMs: 5, runReview: run, log: quiet });
    await sleep(40);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(deps, 'light', 'schedule light');
    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    await sleep(20);
    expect(stopped).toBe(false);
    release(outcome('ok'));
    await stopping;
    expect(state.get('last_light_slot')).toBe('light-2026-06-10-10');
  });

  it('records the light slot even when skipped, so it is not retried', async () => {
    const { deps, state } = fakeDeps(at(12));
    const run = vi.fn(async () => outcome('skipped'));
    const s = startScheduler(deps, { tickMs: 5, runReview: run, log: quiet });
    await sleep(40);
    await s.stop();
    expect(run).toHaveBeenCalledTimes(1);
    expect(state.get('last_light_slot')).toBe('light-2026-06-10-12');
  });

  it('records the full slot after a failed full, but not after a paused one', async () => {
    const a = fakeDeps(at(3));
    const sa = startScheduler(a.deps, { tickMs: 5, runReview: async () => outcome('failed'), log: quiet });
    await sleep(30);
    await sa.stop();
    expect(a.state.get('last_full_slot')).toBe('full-2026-06-10');
    const b = fakeDeps(at(3));
    const sb = startScheduler(b.deps, { tickMs: 5, runReview: async () => outcome('paused'), log: quiet });
    await sleep(30);
    await sb.stop();
    expect(b.state.has('last_full_slot')).toBe(false);
  });

  it('does not burn the full slot when the run lock is busy; retries next tick', async () => {
    const { deps, state } = fakeDeps(at(3));
    const busy: ReviewOutcome = { runId: null, status: 'skipped', summary: 'another review is running' };
    const run = vi.fn(async () => busy);
    const s = startScheduler(deps, { tickMs: 5, runReview: run, log: quiet });
    await sleep(60);
    await s.stop();
    expect(run.mock.calls.length).toBeGreaterThan(1);
    expect(state.has('last_full_slot')).toBe(false);
  });

  it('does not run while paused_until is in the future', async () => {
    const { deps } = fakeDeps(at(10), { paused_until: String(at(10).getTime() + 60_000) });
    const run = vi.fn(async () => outcome('ok'));
    const s = startScheduler(deps, { tickMs: 5, runReview: run, log: quiet });
    await sleep(30);
    await s.stop();
    expect(run).not.toHaveBeenCalled();
  });

  it('logs redacted errors and keeps going', async () => {
    const { deps } = fakeDeps(at(10));
    const logs: string[] = [];
    const run = vi.fn(async (): Promise<ReviewOutcome> => { throw new Error('boom super-secret-token-12345'); });
    const s = startScheduler(deps, {
      tickMs: 5, runReview: run, log: (l) => logs.push(l), redactor: createRedactor(['super-secret-token-12345']),
    });
    await sleep(30);
    await s.stop();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('super-secret-token-12345');
  });
});

describe('dueDaily', () => {
  it('is due once at local hour 8 per day', () => {
    expect(dueDaily(at(8), null)).toBe('daily-2026-06-10');
    expect(dueDaily(at(8, 59), 'daily-2026-06-09')).toBe('daily-2026-06-10');
    expect(dueDaily(at(8, 30), 'daily-2026-06-10')).toBeNull();
    expect(dueDaily(at(7, 59), null)).toBeNull();
    expect(dueDaily(at(9), null)).toBeNull();
  });
});

describe('startScheduler hooks', () => {
  it('calls afterReview with the outcome and stored pause, then onReviewDone, for every outcome', async () => {
    for (const status of ['ok', 'skipped', 'failed', 'paused'] as const) {
      const { deps } = fakeDeps(at(10));
      const events: string[] = [];
      const run = vi.fn(async () => {
        if (status === 'paused') deps.store.setState('paused_until', '777');
        return outcome(status);
      });
      const s = startScheduler(deps, {
        tickMs: 1000, runReview: run, log: quiet,
        afterReview: async (o, p) => { events.push(`after ${o.status} ${p}`); },
        onReviewDone: () => events.push('kick'),
      });
      await sleep(20);
      await s.stop();
      expect(events).toEqual([`after ${status} ${status === 'paused' ? 777 : null}`, 'kick']);
    }
  });

  it('kicks even when the review throws, and survives a throwing afterReview', async () => {
    const { deps } = fakeDeps(at(10));
    const events: string[] = [];
    const s = startScheduler(deps, {
      tickMs: 1000, log: quiet,
      runReview: async () => { throw new Error('x'); },
      afterReview: async () => { events.push('after'); },
      onReviewDone: () => events.push('kick'),
    });
    await sleep(20);
    await s.stop();
    expect(events).toEqual(['kick']);
    const b = fakeDeps(at(10));
    const sb = startScheduler(b.deps, {
      tickMs: 1000, log: quiet, runReview: async () => outcome('ok'),
      afterReview: async () => { throw new Error('nope'); },
      onReviewDone: () => events.push('kick2'),
    });
    await sleep(20);
    await sb.stop();
    expect(events).toContain('kick2');
  });

  it('fires the daily summary job once at 08:00, alongside a running review', async () => {
    const { deps, state } = fakeDeps(at(8, 0));
    const sent: string[] = [];
    let release: (o: ReviewOutcome) => void = quiet;
    const run = vi.fn(() => new Promise<ReviewOutcome>((r) => { release = r; }));
    const s = startScheduler(deps, {
      tickMs: 5, runReview: run, log: quiet,
      dailySummary: async (day) => { sent.push(day); },
    });
    await sleep(40);
    expect(sent).toEqual(['2026-06-10']);
    expect(state.get('last_daily_slot')).toBe('daily-2026-06-10');
    release(outcome('ok'));
    await s.stop();
    expect(sent).toHaveLength(1);
  });

  it('does not fire the daily summary outside hour 8 or when already sent today', async () => {
    const sent: string[] = [];
    const a = fakeDeps(at(9));
    const sa = startScheduler(a.deps, { tickMs: 5, runReview: async () => outcome('ok'), log: quiet, dailySummary: async (d) => { sent.push(d); } });
    await sleep(20);
    await sa.stop();
    const b = fakeDeps(at(8, 30), { last_daily_slot: 'daily-2026-06-10' });
    const sb = startScheduler(b.deps, { tickMs: 5, runReview: async () => outcome('ok'), log: quiet, dailySummary: async (d) => { sent.push(d); } });
    await sleep(20);
    await sb.stop();
    expect(sent).toEqual([]);
  });

  it('sends the daily summary even while paused', async () => {
    const { deps } = fakeDeps(at(8), { paused_until: String(at(8).getTime() + 60_000) });
    const sent: string[] = [];
    const s = startScheduler(deps, { tickMs: 5, runReview: async () => outcome('ok'), log: quiet, dailySummary: async (d) => { sent.push(d); } });
    await sleep(20);
    await s.stop();
    expect(sent).toEqual(['2026-06-10']);
  });
});

describe('runNow', () => {
  const withDataDir = (deps: ReviewDeps): ReviewDeps =>
    ({ ...deps, config: { dataDir: mkdtempSync(path.join(tmpdir(), 'hub-runnow-')) } }) as unknown as ReviewDeps;

  it('starts a forced review with a dashboard trigger, then runs after-review and the worker kick', async () => {
    const deps = withDataDir(fakeDeps(at(9, 30)).deps);
    const run = vi.fn(async () => outcome('ok'));
    const after = vi.fn(async () => undefined);
    const done = vi.fn();
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, afterReview: after, onReviewDone: done, log: quiet });
    expect(s.runNow('light')).toEqual({ status: 'started' });
    await sleep(20);
    expect(run).toHaveBeenCalledWith(deps, 'light', 'dashboard light', { force: true });
    expect(after).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
    await s.stop();
  });

  it('is busy while a review is in flight, naming it, and mirrors the lane in hub_state', async () => {
    const { deps: base, state } = fakeDeps(at(9, 30), { review_running: '{"type":"full"}' });
    const deps = withDataDir(base);
    let release: (o: ReviewOutcome) => void = quiet;
    const run = vi.fn(() => new Promise<ReviewOutcome>((r) => { release = r; }));
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, log: quiet });
    expect(state.get('review_running')).toBe(''); // a mark left by an earlier serve is cleared
    expect(s.runNow('full')).toEqual({ status: 'started' });
    expect(JSON.parse(state.get('review_running') ?? '')).toEqual({
      type: 'full', trigger: 'dashboard full', at: at(9, 30).toISOString(),
    });
    expect(s.runNow('light')).toEqual({
      status: 'busy', reason: `full review (dashboard full) since ${at(9, 30).toISOString()} is still running`,
    });
    await sleep(5);
    release(outcome('ok'));
    await s.stop();
    expect(run).toHaveBeenCalledTimes(1);
    expect(state.get('review_running')).toBe('');
  });

  it('a hanging after-review times out and frees the lane, logging when the job starts and ends', async () => {
    const deps = withDataDir(fakeDeps(at(9, 30)).deps);
    const run = vi.fn(async () => outcome('ok'));
    const after = vi.fn(() => new Promise<void>(() => undefined)); // never settles
    const done = vi.fn(() => new Promise<void>(() => undefined)); // never settles either
    const lines: string[] = [];
    const s = startScheduler(deps, {
      tickMs: 1000, runReview: run, afterReview: after, onReviewDone: done as unknown as () => void,
      stepTimeoutMs: 20, log: (l) => lines.push(l),
    });
    expect(s.runNow('light')).toEqual({ status: 'started' });
    expect(s.runNow('light').status).toBe('busy');
    await sleep(80);
    expect(after).toHaveBeenCalledTimes(1);
    expect(lines).toContain('scheduler: light review job started (dashboard light)');
    expect(lines).toContain('scheduler: after-review failed: timed out after 20 ms');
    expect(lines).toContain('scheduler: worker kick failed: timed out after 20 ms');
    expect(lines.some((l) => l.startsWith('scheduler: light review job ended (dashboard light): ok run r1'))).toBe(true);
    expect(s.runNow('light')).toEqual({ status: 'started' });
    await sleep(80);
    await s.stop();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a review that throws still frees the lane', async () => {
    const deps = withDataDir(fakeDeps(at(9, 30)).deps);
    const run = vi.fn(async (): Promise<ReviewOutcome> => { throw new Error('boom'); });
    const lines: string[] = [];
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, log: (l) => lines.push(l) });
    expect(s.runNow('light')).toEqual({ status: 'started' });
    await sleep(10);
    expect(lines).toContain('scheduler: light review failed: boom');
    expect(lines.some((l) => l.startsWith('scheduler: light review job ended (dashboard light): no outcome'))).toBe(true);
    expect(s.runNow('light')).toEqual({ status: 'started' });
    await s.stop();
  });

  it('says paused (and starts nothing) during a usage pause', async () => {
    const deps = withDataDir(fakeDeps(at(9, 30), { paused_until: String(at(12).getTime()) }).deps);
    const run = vi.fn(async () => outcome('ok'));
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, log: quiet });
    expect(s.runNow('full')).toEqual({ status: 'paused' });
    await s.stop();
    expect(run).not.toHaveBeenCalled();
  });

  it('a finished manual full review is remembered, so the scheduled full that night is skipped', async () => {
    const { deps: base, state } = fakeDeps(at(1, 30));
    const deps = withDataDir(base);
    const run = vi.fn(async () => outcome('ok'));
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, log: quiet });
    expect(s.runNow('full')).toEqual({ status: 'started' });
    await sleep(20);
    await s.stop();
    expect(state.get('last_full_at')).toBe(String(at(1, 30).getTime()));
  });

  it('is busy while another process holds the run lock, naming the holder pid', async () => {
    const deps = withDataDir(fakeDeps(at(9, 30)).deps);
    const lock = acquireRunLock((deps.config as { dataDir: string }).dataDir);
    const run = vi.fn(async () => outcome('ok'));
    const s = startScheduler(deps, { tickMs: 1000, runReview: run, log: quiet });
    const r = s.runNow('light');
    expect(r.status).toBe('busy');
    expect('reason' in r ? r.reason : '').toMatch(new RegExp(`^run lock held by pid ${String(process.pid)} since \\d{4}-`));
    lock?.release();
    await s.stop();
    expect(run).not.toHaveBeenCalled();
  });
});
