import { describe, expect, it } from 'vitest';
import { axisTicks, packLane, timeScale, timelineRefresh } from '../dashboard/public/assets/timelineLayout.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 2, 0, 0);

describe('timeScale', () => {
  it('maps the window onto [x0, x1] and clamps outside times', () => {
    const x = timeScale(T0, T0 + 10 * H, 100, 1100);
    expect(x(T0)).toBe(100);
    expect(x(T0 + 5 * H)).toBe(600);
    expect(x(T0 - H)).toBe(100);
    expect(x(T0 + 20 * H)).toBe(1100);
  });
});

describe('packLane', () => {
  const job = (id: string, startH: number, endH: number | null) => ({
    id, startedAt: new Date(T0 + startH * H).toISOString(), finishedAt: endH === null ? null : new Date(T0 + endH * H).toISOString(),
  });

  it('stacks overlapping jobs into sub-rows and reuses a row once it is free', () => {
    const rows = packLane([job('a', 0, 2), job('b', 1, 3), job('c', 2, 4), job('d', 3.5, null)], T0, T0 + 10 * H);
    expect(rows.map((r) => r.map((j) => j.id))).toEqual([['a', 'c'], ['b', 'd']]);
  });

  it('runs a running job to the window end and marks jobs that began before the window', () => {
    const rows = packLane([job('old', -5, 1), job('live', 2, null)], T0, T0 + 10 * H);
    const [old, live] = rows[0]!;
    expect(old).toMatchObject({ id: 'old', clippedStart: true, startMs: T0 - 5 * H, endMs: T0 + H });
    expect(live).toMatchObject({ id: 'live', clippedStart: false, endMs: T0 + 10 * H, running: true });
  });

  it('treats an end before its start (clock skew) as a zero-length job', () => {
    const j = packLane([job('skew', 3, 2)], T0, T0 + 10 * H)[0]?.[0];
    expect(j?.endMs).toBe(j?.startMs);
  });
});

describe('axisTicks', () => {
  it('ticks every 3 hours on whole local hours for a day, and at local midnights for a week', () => {
    const day = axisTicks(T0 + 30 * 60_000, T0 + 24 * H + 30 * 60_000, 24);
    expect(day.length).toBeGreaterThanOrEqual(7);
    expect(day.length).toBeLessThanOrEqual(9);
    for (const t of day) {
      expect(new Date(t.ms).getMinutes()).toBe(0);
      expect(new Date(t.ms).getHours() % 3).toBe(0);
      expect(t.label).toMatch(/^\d{2}:00$/);
    }
    const six = axisTicks(T0 + 10 * 60_000, T0 + 6 * H + 10 * 60_000, 6);
    expect(six.length).toBe(6);
    for (const t of six) expect(new Date(t.ms).getMinutes()).toBe(0);
    const week = axisTicks(T0, T0 + 168 * H, 168);
    expect(week.length).toBeGreaterThanOrEqual(6);
    for (const t of week) {
      expect(new Date(t.ms).getHours()).toBe(0);
      expect(t.label).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
    }
  });
});

describe('timelineRefresh', () => {
  const now = (running: number, tasks: number, waiting: number) => ({
    running: Array(running).fill({}), tasks: Array(tasks).fill({}), waiting: Array(waiting).fill({}),
  });
  it('refreshes while a run or a Claude task is running, not for waiting cards alone', () => {
    expect(timelineRefresh(false, now(1, 0, 0))).toEqual({ live: true, refresh: true });
    expect(timelineRefresh(false, now(0, 1, 0))).toEqual({ live: true, refresh: true });
    expect(timelineRefresh(false, now(0, 0, 3))).toEqual({ live: false, refresh: false });
  });
  it('refreshes once more when the last job ends, so bars stop showing as running', () => {
    expect(timelineRefresh(true, now(0, 0, 0))).toEqual({ live: false, refresh: true });
    expect(timelineRefresh(false, null)).toEqual({ live: false, refresh: false });
  });
});
