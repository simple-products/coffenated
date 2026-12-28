import { describe, expect, it } from 'vitest';
import { aheadText, fmtSpan, funnelSteps, linesText, PERIODS } from '../dashboard/public/assets/deliveryView.js';

describe('deliveryView', () => {
  it('offers today, 7 days, 30 days and all', () => {
    expect(PERIODS.map((p) => p.key)).toEqual(['today', '7d', '30d', 'all']);
  });

  it('formats spans, lines and the integration gap', () => {
    expect([fmtSpan(null), fmtSpan(-1), fmtSpan(45 * 60_000), fmtSpan(5 * 3_600_000 + 600_000), fmtSpan(76 * 3_600_000)])
      .toEqual(['—', '—', '45 min', '5 h 10 min', '3 d 4 h']);
    expect(linesText(1204, 310)).toBe('+1,204 / −310 lines');
    const now = Date.parse('2026-11-25T12:00:00Z');
    expect(aheadText({ commits: null, oldestAt: null }, now)).toBe('unknown (git unavailable)');
    expect(aheadText({ commits: 0, oldestAt: null }, now)).toBe('main is up to date');
    expect(aheadText({ commits: 3, oldestAt: '2026-11-25T09:00:00Z' }, now)).toBe('3 commits ahead, oldest 3 h 0 min');
  });

  it('funnel steps carry each share of the approved cards', () => {
    expect(funnelSteps({ approved: 4, done: 3, integrated: 2, onMain: 1 }).map((s) => [s.label, s.count, s.pct]))
      .toEqual([['Approved', 4, 100], ['Done', 3, 75], ['Integrated', 2, 50], ['On main', 1, 25]]);
    expect(funnelSteps({ approved: 0, done: 0, integrated: 0, onMain: 0 })[0]?.pct).toBeNull();
  });
});
