import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HEARTBEAT_KEY, REVIEW_REQUEST_KEY, REVIEW_RUNNING_KEY, requestReview, reviewLaneBusy, serveAlive, startServeLink, STALE_MS,
} from '../src/serveLink.js';

function memState(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { getState: (k: string) => m.get(k) ?? null, setState: (k: string, v: string) => { m.set(k, v); }, m };
}
const NOW = Date.parse('2026-11-02T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

afterEach(() => { vi.useRealTimers(); });

describe('serveAlive', () => {
  it('is true only while the heartbeat is fresher than STALE_MS', () => {
    expect(serveAlive(memState(), NOW)).toBe(false);
    expect(serveAlive(memState({ [HEARTBEAT_KEY]: '' }), NOW)).toBe(false);
    expect(serveAlive(memState({ [HEARTBEAT_KEY]: iso(NOW - 1000) }), NOW)).toBe(true);
    expect(serveAlive(memState({ [HEARTBEAT_KEY]: iso(NOW - STALE_MS - 1) }), NOW)).toBe(false);
    expect(serveAlive(memState({ [HEARTBEAT_KEY]: 'junk' }), NOW)).toBe(false);
  });
});

describe('requestReview', () => {
  const alive = () => memState({ [HEARTBEAT_KEY]: iso(NOW) });
  it('says no_service without a live hub serve, busy (why) while a review runs or a request waits, else leaves a request', () => {
    expect(requestReview(memState(), 'full', NOW, () => null)).toEqual({ status: 'no_service' });
    expect(requestReview(alive(), 'full', NOW, () => 'light review run r1 is still running'))
      .toEqual({ status: 'busy', reason: 'light review run r1 is still running' });
    const paused = alive();
    paused.setState('paused_until', String(NOW + 60_000));
    expect(requestReview(paused, 'full', NOW, () => null)).toEqual({ status: 'paused' });
    expect(paused.m.get(REVIEW_REQUEST_KEY)).toBeUndefined();
    const s = alive();
    expect(requestReview(s, 'light', NOW, () => null)).toEqual({ status: 'started' });
    expect(JSON.parse(s.m.get(REVIEW_REQUEST_KEY)!)).toEqual({ type: 'light', at: iso(NOW) });
    expect(requestReview(s, 'full', NOW, () => null))
      .toEqual({ status: 'busy', reason: 'an earlier review request is waiting for hub serve' });
  });

  it("is busy while hub serve's review lane runs a job that has no run row (yet)", () => {
    const s = alive();
    s.setState(REVIEW_RUNNING_KEY, JSON.stringify({ type: 'light', trigger: 'dashboard light', at: iso(NOW) }));
    expect(reviewLaneBusy(s)).toBe(`light review (dashboard light) since ${iso(NOW)} is still running`);
    expect(requestReview(s, 'full', NOW, () => null))
      .toEqual({ status: 'busy', reason: `light review (dashboard light) since ${iso(NOW)} is still running` });
    s.setState(REVIEW_RUNNING_KEY, '');
    expect(reviewLaneBusy(s)).toBeNull();
    expect(requestReview(s, 'full', NOW, () => null)).toEqual({ status: 'started' });
  });
});

describe('startServeLink', () => {
  it('beats, kicks the worker queue and runs a waiting review request once; stop clears the heartbeat', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const s = memState({ [REVIEW_REQUEST_KEY]: JSON.stringify({ type: 'full', at: iso(NOW) }) });
    const kick = vi.fn();
    const runNow = vi.fn(() => ({ status: 'busy' as const, reason: 'run lock held by pid 42' }));
    const log = vi.fn();
    const link = startServeLink(s, { kick, runNow, log }, { pollMs: 1000 });
    expect(s.m.get(HEARTBEAT_KEY)).toBe(iso(NOW));
    expect(kick).toHaveBeenCalledTimes(1);
    expect(runNow).toHaveBeenCalledWith('full');
    expect(s.m.get(REVIEW_REQUEST_KEY)).toBe('');
    expect(log).toHaveBeenCalledWith('dashboard asked for a full review: busy (run lock held by pid 42)');
    vi.advanceTimersByTime(1000);
    expect(kick).toHaveBeenCalledTimes(2);
    expect(runNow).toHaveBeenCalledTimes(1);
    expect(s.m.get(HEARTBEAT_KEY)).toBe(iso(NOW + 1000));
    link.stop();
    expect(s.m.get(HEARTBEAT_KEY)).toBe('');
    vi.advanceTimersByTime(5000);
    expect(kick).toHaveBeenCalledTimes(2);
  });

  it('drops a malformed request and logs a failing beat instead of throwing', () => {
    vi.useFakeTimers();
    const s = memState({ [REVIEW_REQUEST_KEY]: '{"type":"rm -rf"}' });
    const runNow = vi.fn(() => ({ status: 'started' as const }));
    const log = vi.fn();
    const link = startServeLink(s, { kick: () => { throw new Error('db busy'); }, runNow, log }, { pollMs: 1000 });
    expect(runNow).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('serve link: db busy');
    link.stop();
  });
});
