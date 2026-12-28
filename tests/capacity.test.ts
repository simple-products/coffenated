import { describe, expect, it, vi } from 'vitest';
import { createCapacity, RUNNING_CARD_ESTIMATE, type CapacityReads } from '../src/projects/capacity.js';
import { dueJob, type SchedulerState } from '../src/scheduler.js';

function reads(spent: Record<string, number>, pressure: number | null = null): CapacityReads & { spent: Record<string, number>; pressure: number | null } {
  const r = {
    spent, pressure,
    spentSince: (id: string) => r.spent[id] ?? 0,
    planPressure: () => r.pressure,
  };
  return r;
}

const flush = (): Promise<void> => new Promise((res) => setImmediate(res));

describe('worker capacity', () => {
  it('a project that is alone in asking gets a free slot at once; a full hub refuses', () => {
    const cap = createCapacity({ slots: 1, reads: reads({ big: 800_000, small: 300_000 }), now: () => 0 });
    cap.register({ id: 'big', weight: 8, dailyTokenCap: null }, () => undefined);
    cap.register({ id: 'small', weight: 1, dailyTokenCap: null }, () => undefined);
    const s = cap.tryAcquire('small');
    expect(s).not.toBeNull();
    expect(cap.tryAcquire('big')).toBeNull();
    s?.();
    s?.(); // a second release is ignored
    expect(cap.snapshot().running).toBe(0);
  });

  it('when both want, the lower score wins and the other is kicked after the release', async () => {
    const r = reads({ big: 800_000, small: 300_000 });
    const cap = createCapacity({ slots: 1, reads: r, now: () => 0 });
    const kickBig = vi.fn();
    const kickSmall = vi.fn();
    cap.register({ id: 'big', weight: 8, dailyTokenCap: null }, kickBig);
    cap.register({ id: 'small', weight: 1, dailyTokenCap: null }, kickSmall);
    const hold = cap.tryAcquire('small');
    expect(hold).not.toBeNull();
    expect(cap.tryAcquire('big')).toBeNull(); // slot busy: big now wants
    hold?.();
    await flush();
    expect(kickBig).toHaveBeenCalled();
    expect(cap.tryAcquire('small')).toBeNull(); // big (100k) is ahead of small (300k + running)
    await flush();
    const b = cap.tryAcquire('big');
    expect(b).not.toBeNull();
    expect(cap.snapshot()).toMatchObject({ slots: 1, running: 1 });
    expect(RUNNING_CARD_ESTIMATE).toBeGreaterThan(0);
  });

  it('a project at its daily cap gets no slot and no review; an unmanaged id is never held back', () => {
    const r = reads({ capped: 1_000_000 });
    const cap = createCapacity({ slots: 2, reads: r, now: () => 0 });
    cap.register({ id: 'capped', weight: 8, dailyTokenCap: 500_000 }, () => undefined);
    expect(cap.blocked('capped')).toBe('cap');
    expect(cap.tryAcquire('capped')).toBeNull();
    expect(cap.tryReview('capped', () => ['capped'])).toBeNull();
    expect(cap.tryReview('capped', () => [], true)).not.toBeNull(); // the owner's button is not capped
    expect(cap.tryAcquire('other')).not.toBeNull();
  });

  it('under subscription pressure only P0/P1 start work, and only when projects share the hub', () => {
    const r = reads({}, 0.9);
    const alone = createCapacity({ slots: 1, reads: r, now: () => 0 });
    alone.register({ id: 'solo', weight: 2, dailyTokenCap: null }, () => undefined);
    expect(alone.blocked('solo')).toBeNull();
    const shared = createCapacity({ slots: 2, reads: r, now: () => 0 });
    shared.register({ id: 'low', weight: 1, dailyTokenCap: null }, () => undefined);
    shared.register({ id: 'high', weight: 4, dailyTokenCap: null }, () => undefined);
    expect(shared.blocked('low')).toBe('pressure');
    expect(shared.blocked('high')).toBeNull();
    r.pressure = 0.5;
    expect(shared.blocked('low')).toBeNull();
  });

  it('a project turned off gets no slot and no scheduled review; the owner can still start a review; on again works', () => {
    const cap = createCapacity({ slots: 2, reads: reads({}), now: () => 0 });
    cap.register({ id: 'example', weight: 2, dailyTokenCap: null, off: true }, () => undefined);
    cap.register({ id: 'site', weight: 2, dailyTokenCap: null }, () => undefined);
    expect(cap.blocked('example')).toBe('off');
    expect(cap.tryAcquire('example')).toBeNull();
    expect(cap.tryReview('example', () => ['example'])).toBeNull();
    expect(cap.tryReview('site', () => ['example', 'site'])).not.toBeNull(); // an off project is never ahead
    const owner = createCapacity({ slots: 1, reads: reads({}), now: () => 0 });
    owner.register({ id: 'example', weight: 2, dailyTokenCap: null, off: true }, () => undefined);
    expect(owner.tryReview('example', () => [], true)).not.toBeNull();
    cap.update({ id: 'example', weight: 2, dailyTokenCap: null, off: false });
    expect(cap.blocked('example')).toBeNull();
    expect(cap.tryAcquire('example')).not.toBeNull();
  });

  it('one review at a time; the highest-weight project with a review due goes first', () => {
    const cap = createCapacity({ slots: 1, reads: reads({}), now: () => 0 });
    cap.register({ id: 'a', weight: 2, dailyTokenCap: null }, () => undefined);
    cap.register({ id: 'b', weight: 8, dailyTokenCap: null }, () => undefined);
    expect(cap.tryReview('a', () => ['a', 'b'])).toBeNull();
    const rb = cap.tryReview('b', () => ['a', 'b']);
    expect(rb).not.toBeNull();
    expect(cap.tryReview('a', () => ['a'])).toBeNull(); // b is reviewing
    expect(cap.snapshot().reviewing).toBe('b');
    rb?.();
    expect(cap.tryReview('a', () => ['a'])).not.toBeNull();
  });
});

describe('review cadence', () => {
  const none: SchedulerState = { lastFullSlot: null, lastLightSlot: null, pausedUntil: null, lastFullAt: null };
  const at = (iso: string): Date => new Date(iso);

  it('every2h keeps the old schedule', () => {
    expect(dueJob(at('2026-12-07T10:00:00'), none)).toMatchObject({ type: 'light' });
    expect(dueJob(at('2026-12-07T11:00:00'), none)).toBeNull();
    expect(dueJob(at('2026-12-07T03:00:00'), none)).toMatchObject({ type: 'full' });
  });

  it('daily, weekdays and weekly: one light at 10:00 on their days; full only on Sunday night', () => {
    // 2026-12-07 is a Monday, 2026-12-12 a Saturday, 2026-12-13 a Sunday.
    expect(dueJob(at('2026-12-12T10:30:00'), none, 'daily')).toMatchObject({ type: 'light' });
    expect(dueJob(at('2026-12-12T12:00:00'), none, 'daily')).toBeNull();
    expect(dueJob(at('2026-12-12T10:00:00'), none, 'weekdays')).toBeNull();
    expect(dueJob(at('2026-12-08T10:00:00'), none, 'weekdays')).toMatchObject({ type: 'light' });
    expect(dueJob(at('2026-12-08T10:00:00'), none, 'weekly')).toBeNull();
    expect(dueJob(at('2026-12-07T10:00:00'), none, 'weekly')).toMatchObject({ type: 'light' });
    expect(dueJob(at('2026-12-07T03:00:00'), none, 'daily')).toBeNull();
    expect(dueJob(at('2026-12-13T03:00:00'), none, 'weekly')).toMatchObject({ type: 'full' });
    const recent = { ...none, lastFullAt: at('2026-12-10T03:00:00').getTime() };
    expect(dueJob(at('2026-12-13T03:00:00'), recent, 'weekly')).toBeNull();
  });
});
