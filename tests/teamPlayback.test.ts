import { describe, expect, it } from 'vitest';
import { fmtPlayTime, recentFlows, stateAt, usageSeries } from '../dashboard/public/assets/teamPlayback.js';

const T0 = Date.parse('2026-11-02T00:00:00.000Z');
const M = 60_000;
const at = (min: number) => new Date(T0 + min * M).toISOString();
const PB = {
  from: at(0), to: at(100), hours: 24, truncated: false,
  flows: [
    { link: 'schedule~reporter', at: at(5), dir: 'f' as const },
    { link: 'reporter~qa', at: at(10), dir: 'f' as const },
    { link: 'reporter~qa', at: at(30), dir: 'b' as const },
    { link: 'board~fixer', at: at(60), dir: 'f' as const },
  ],
  calls: [
    { node: 'qa', start: at(10), end: at(30), tokens: 1000 },
    { node: 'fixer', start: at(60), end: null, tokens: 500 },
  ],
};

describe('stateAt', () => {
  it('counts flows and calls up to the playhead; tokens land when a call ends', () => {
    const s = stateAt(PB, T0 + 20 * M);
    expect(s.links).toEqual({ 'schedule~reporter': { forward: 1, back: 0 }, 'reporter~qa': { forward: 1, back: 0 } });
    expect(s.nodes.qa).toEqual({ calls: 1, tokens: 0, active: true });
    expect(s.nodes.reporter).toEqual({ calls: 0, tokens: 0, active: true });
    expect(s.tokens).toBe(0);
  });

  it('ends a call at its end; an open call is active until the window ends and adds its tokens only then', () => {
    const mid = stateAt(PB, T0 + 70 * M);
    expect(mid.links['reporter~qa']).toEqual({ forward: 1, back: 1 });
    expect(mid.nodes.qa).toEqual({ calls: 1, tokens: 1000, active: false });
    expect(mid.nodes.fixer).toEqual({ calls: 1, tokens: 0, active: true });
    expect(mid.tokens).toBe(1000);
    const end = stateAt(PB, T0 + 100 * M);
    expect(end.nodes.fixer?.tokens).toBe(500);
    expect(end.tokens).toBe(1500);
  });

  it('is empty before anything happened, with nobody active', () => {
    const s = stateAt(PB, T0);
    expect(s.links).toEqual({});
    expect(s.nodes.reporter?.active ?? false).toBe(false);
  });
});

describe('recentFlows', () => {
  it('returns the flows in (t - span, t], newest first', () => {
    expect(recentFlows(PB, T0 + 30 * M, 25 * M).map((f) => f.at)).toEqual([at(30), at(10)]);
    expect(recentFlows(PB, T0 + 9 * M, 4 * M)).toEqual([]);
  });
});

describe('usageSeries', () => {
  it('gives cumulative tokens at the end of each step, open calls counted at the window end', () => {
    expect(usageSeries(PB, 4).map((p) => [Math.round((p.ms - T0) / M), p.tokens])).toEqual([[0, 0], [25, 0], [50, 1000], [75, 1000], [100, 1500]]);
  });
});

describe('fmtPlayTime', () => {
  it('shows the clock, with the weekday for a 7-day window', () => {
    const ms = new Date(2026, 10, 2, 14, 5).getTime();
    expect(fmtPlayTime(ms, 24)).toBe('14:05');
    expect(fmtPlayTime(ms, 168)).toBe('Mon 14:05');
  });
});
