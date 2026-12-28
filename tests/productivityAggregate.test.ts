import { describe, expect, it } from 'vitest';
import {
  bucketFor, bucketLabel, dominantPhase, groupBy, median, outliersOf, phaseTotals, seriesOf, sinceFor, totalsOf,
  type CardRow, type PhaseRow,
} from '../src/productivity/aggregate.js';

const card = (id: string, minutes: number, over: Partial<CardRow> = {}): CardRow => ({
  id, title: `t ${id}`, moduleId: 'm1', role: 'fixer', status: 'done', projectId: 'example', nodeId: 'local',
  decidedAt: '2026-12-01T00:00:00.000Z', startedAt: '2026-12-01T10:00:00.000Z',
  finishedAt: new Date(Date.parse('2026-12-01T10:00:00.000Z') + minutes * 60_000).toISOString(),
  agentMs: Math.round(minutes * 60_000 * 0.4), lines: 100, complexity: null, ...over,
});

describe('periods and buckets', () => {
  it('maps periods to buckets and window starts', () => {
    expect(bucketFor('24h')).toBe('hour');
    expect(bucketFor('30d')).toBe('day');
    expect(bucketFor('all')).toBe('week');
    const now = new Date('2026-12-04T12:00:00Z');
    expect(sinceFor('7d', now).toISOString()).toBe('2026-11-27T12:00:00.000Z');
    expect(sinceFor('all', now).getTime()).toBe(0);
  });

  it('labels hour, day and ISO week (Monday)', () => {
    expect(bucketLabel('2026-12-04T09:30:00Z', 'hour')).toBe('2026-12-04T09');
    expect(bucketLabel('2026-12-04T09:30:00Z', 'day')).toBe('2026-12-04');
    expect(bucketLabel('2026-12-04T09:30:00Z', 'week')).toBe('2026-11-30');
    expect(bucketLabel('2026-12-06T09:30:00Z', 'week')).toBe('2026-11-30');
  });
});

describe('totals, series and groups', () => {
  const cards = [card('a', 10), card('b', 30, { status: 'failed' }), card('c', 20, { moduleId: 'm2', lines: 5 })];

  it('summarizes time, failures and the per-100-line rate (small changes excluded)', () => {
    const t = totalsOf(cards);
    expect(t).toMatchObject({ cards: 3, done: 2, failed: 1, avgMin: 20, medianMin: 20, withSize: 3 });
    expect(t.minPer100).toBe(20);
    expect(t.avgAgentMin).toBe(8);
    expect(t.avgOtherMin).toBe(12);
  });

  it('builds a day series', () => {
    const s = seriesOf(cards, 'day');
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ t: '2026-12-01', cards: 3, failed: 1 });
  });

  it('groups by module sorted by card count', () => {
    const g = groupBy(cards, (c) => c.moduleId);
    expect(g.map((x) => [x.key, x.cards])).toEqual([['m1', 2], ['m2', 1]]);
    expect(median([1, 3, 2, 10])).toBe(2.5);
  });

  it('returns nulls and zeros for no cards', () => {
    expect(totalsOf([])).toMatchObject({ cards: 0, avgMin: 0, minPer100: null });
  });
});

describe('phases and outliers', () => {
  const cards = [card('a', 10), card('b', 12), card('c', 11), card('slow', 120)];
  const phases: PhaseRow[] = [
    { cardId: 'slow', phase: 'checks', ms: 90 * 60_000 }, { cardId: 'slow', phase: 'agent', ms: 20 * 60_000 },
    { cardId: 'a', phase: 'agent', ms: 4 * 60_000 },
  ];

  it('averages recorded phases and counts recorded cards', () => {
    const p = phaseTotals(cards, phases);
    expect(p.recordedCards).toBe(2);
    expect(p.phases.find((x) => x.phase === 'agent')).toEqual({ phase: 'agent', avgMin: 12, cards: 2 });
  });

  it('names the dominant phase, falling back to agent versus other', () => {
    expect(dominantPhase(cards[3] as CardRow, phases)).toEqual({ phase: 'checks', minutes: 90 });
    expect(dominantPhase(cards[0] as CardRow, [])).toEqual({ phase: 'not agent', minutes: 6 });
  });

  it('lists the slowest card per size first, with its ratio to the median', () => {
    const o = outliersOf(cards, phases);
    expect(o[0]).toMatchObject({ id: 'slow', dominant: { phase: 'checks' } });
    expect(o[0]?.ratio).toBeGreaterThan(5);
    expect(outliersOf([], [])).toEqual([]);
  });
});

describe('alertOf', () => {
  const NOW = new Date('2026-12-04T12:00:00.000Z');
  const day = 86_400_000;
  const card = (id: string, daysAgo: number, minutes: number, lines = 100): import('../src/productivity/aggregate.js').CardRow => ({
    id, title: id, moduleId: 'm', role: 'fixer', status: 'done', projectId: 'example', nodeId: 'local', decidedAt: null,
    startedAt: new Date(NOW.getTime() - daysAgo * day - minutes * 60_000).toISOString(),
    finishedAt: new Date(NOW.getTime() - daysAgo * day).toISOString(), agentMs: 0, lines, complexity: null,
  });
  const many = (prefix: string, from: number, minutes: number) =>
    Array.from({ length: 12 }, (_, i) => card(`${prefix}${i}`, from + (i % 5) * 0.2, minutes));

  it('raises slow when this week is 1.5x the previous four', async () => {
    const { alertOf } = await import('../src/productivity/aggregate.js');
    const cards = [...many('n', 1, 30), ...many('a', 8, 10), ...many('b', 15, 10), ...many('c', 22, 10)];
    expect(alertOf(cards, [], NOW)).toMatchObject({ level: 'slow', ratio: 3, baseline: 10, current: 30 });
  });

  it('stays ok at the usual pace, flags a high rerun rate, and says unknown with too little data', async () => {
    const { alertOf } = await import('../src/productivity/aggregate.js');
    const base = [...many('a', 8, 10), ...many('b', 15, 10)];
    const recent = many('n', 1, 10);
    expect(alertOf([...recent, ...base], [], NOW).level).toBe('ok');
    const phases = recent.flatMap((c, i) => [{ cardId: c.id, phase: 'agent', ms: 1 }, ...(i < 4 ? [{ cardId: c.id, phase: 'rerun', ms: 1 }] : [])]);
    expect(alertOf([...recent, ...base], phases, NOW)).toMatchObject({ level: 'reruns', rerunRate: 0.33 });
    expect(alertOf(recent, [], NOW).level).toBe('unknown');
  });
});
