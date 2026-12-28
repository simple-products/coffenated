import { describe, expect, it } from 'vitest';
import {
  fmtAxisMinutes, fmtBucket, fmtMinutes, linePath, niceAxis, niceMinutesAxis, pctText, scaleLinear,
} from '../dashboard/public/assets/productivityLayout.js';

describe('niceAxis', () => {
  it('rounds the top up to a tidy step and starts at 0', () => {
    expect(niceAxis(33.7)).toEqual({ max: 40, ticks: [0, 10, 20, 30, 40] });
    expect(niceAxis(6.3).max).toBeGreaterThanOrEqual(6.3);
    expect(niceAxis(0)).toEqual({ max: 1, ticks: [0, 1] });
    expect(niceAxis(Number.NaN).max).toBe(1);
  });
});

describe('niceMinutesAxis', () => {
  it('uses steps that read as minutes and hours', () => {
    expect(niceMinutesAxis(100)).toEqual({ max: 120, ticks: [0, 30, 60, 90, 120] });
    expect(niceMinutesAxis(33.7)).toEqual({ max: 40, ticks: [0, 10, 20, 30, 40] });
    expect(niceMinutesAxis(6)).toEqual({ max: 6, ticks: [0, 2, 4, 6] });
    expect(niceMinutesAxis(0)).toEqual({ max: 1, ticks: [0, 1] });
  });
});

describe('scale and path', () => {
  it('scales linearly and survives an empty domain', () => {
    const x = scaleLinear(0, 10, 100, 200);
    expect(x(5)).toBe(150);
    expect(scaleLinear(3, 3, 0, 10)(3)).toBe(0);
  });

  it('breaks the line at gaps', () => {
    const x = scaleLinear(0, 3, 0, 30);
    const y = scaleLinear(0, 10, 100, 0);
    expect(linePath([{ x: 0, y: 0 }, { x: 1, y: 10 }, { x: 2, y: null }, { x: 3, y: 5 }], x, y))
      .toBe('M0.0,100.0L10.0,0.0M30.0,50.0');
  });
});

describe('text', () => {
  it('formats minutes, buckets and shares', () => {
    expect(fmtMinutes(0.5)).toBe('30 s');
    expect(fmtMinutes(6.34)).toBe('6.3 min');
    expect(fmtMinutes(33.7)).toBe('34 min');
    expect(fmtMinutes(120)).toBe('2 h');
    expect(fmtMinutes(null)).toBe('—');
    expect(fmtAxisMinutes(0)).toBe('0');
    expect(fmtAxisMinutes(30)).toBe('30 min');
    expect(fmtAxisMinutes(60)).toBe('1 h');
    expect(fmtAxisMinutes(90)).toBe('1.5 h');
    expect(fmtBucket('2026-12-04T09', 'hour')).toBe('09:00');
    expect(fmtBucket('2026-12-04', 'day')).toBe('Dec 4');
    expect(fmtBucket('2026-11-30', 'week')).toBe('week of Nov 30');
    expect(pctText(1, 4)).toBe('25%');
    expect(pctText(1, 0)).toBe('—');
  });
});
