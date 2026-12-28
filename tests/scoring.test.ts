import { describe, expect, it } from 'vitest';
import { docsScore, overallScore, projectScores, securityScore, testsScore } from '../src/reporter/scoring.js';

describe('scoring', () => {
  it('securityScore', () => {
    expect(securityScore(['high', 'medium', 'low'])).toBe(70);
    expect(securityScore(['critical', 'critical', 'critical'])).toBe(0);
    expect(securityScore([])).toBe(100);
  });
  it('testsScore', () => {
    expect(testsScore({ referenced: 1, total: 2 }, 90, 10)).toBe(45);
    expect(testsScore({ referenced: 0, total: 0 }, 5, 0)).toBe(0);
    expect(testsScore({ referenced: 2, total: 2 }, 0, 0)).toBe(0);
  });
  it('docsScore', () => {
    const p = { requirements: true, plan: true, spec: false };
    expect(docsScore(p, 80)).toBe(73);
    expect(docsScore(p, null)).toBe(67);
  });
  it('overallScore', () => {
    expect(overallScore([80, null, 60])).toBe(70);
    expect(overallScore([null])).toBeNull();
  });
  it('projectScores', () => {
    const r = projectScores(
      new Map([
        ['a', { domain: 80, tests: 60, overall: 1 }],
        ['b', { domain: 60 }],
      ]),
    );
    expect(r).toEqual({ domain: 70, tests: 60, overall: 65 });
    expect(projectScores(new Map())).toEqual({});
  });
});
