import { describe, it, expect } from 'vitest';
import { parseAgentReply } from '../src/reporter/agentOutput.js';
import type { ReviewerRow } from '../src/reporter/reviewers.js';

const domain: ReviewerRow = {
  role: 'billing-flow', dimension: 'domain', modules: ['billing', 'pricing'],
  cadence: 'full', unverified: ['pricing'],
};
const architect: ReviewerRow = { role: 'architect', dimension: null, modules: ['billing'], cadence: 'full', unverified: [] };
const po: ReviewerRow = {
  role: 'product-owner', dimension: null, modules: ['billing', 'search'], cadence: 'weekly', unverified: [],
};

const finding = (key: string, severity = 'high') => ({ key, severity, title: `t ${key}`, detail: 'd' });
const fence = (o: unknown): string => '```json\n' + JSON.stringify(o) + '\n```';

describe('parseAgentReply', () => {
  it('parses a valid fenced reply', () => {
    const text = 'Here you go:\n' + fence({
      modules: [{ moduleId: 'billing', score: 72, reasons: 'ok', findings: [finding('bb-rounding-no-inclination-correction')] }],
    });
    const r = parseAgentReply(text, domain);
    expect(r).toEqual({
      ok: true,
      dropped: [],
      modules: [{ moduleId: 'billing', score: 72, reasons: 'ok', findings: [finding('bb-rounding-no-inclination-correction')] }],
    });
  });

  it('takes the last fence when there are two', () => {
    const first = fence({ modules: [{ moduleId: 'billing', score: 10, reasons: 'draft' }] });
    const last = fence({ modules: [{ moduleId: 'billing', score: 80, reasons: 'final' }] });
    const r = parseAgentReply(`${first}\nthinking\n${last}`, domain);
    expect(r.ok && r.modules[0]?.score).toBe(80);
    expect(r.ok && r.modules[0]?.findings).toEqual([]);
  });

  it('parses an unfenced whole-text reply', () => {
    const r = parseAgentReply(JSON.stringify({ modules: [{ moduleId: 'billing', findings: [] }] }), architect);
    expect(r).toEqual({ ok: true, dropped: [], modules: [{ moduleId: 'billing', score: null, reasons: '', findings: [] }] });
  });

  it('fails a domain reply missing score', () => {
    const r = parseAgentReply(fence({ modules: [{ moduleId: 'billing', reasons: 'x', findings: [] }] }), domain);
    expect(r.ok).toBe(false);
  });

  it.each([
    ['non-integer score', { moduleId: 'billing', score: 7.5, reasons: 'x' }],
    ['score over 100', { moduleId: 'billing', score: 101, reasons: 'x' }],
    ['empty reasons with score', { moduleId: 'billing', score: 50, reasons: '' }],
  ])('fails a domain reply with %s', (_n, m) => {
    expect(parseAgentReply(fence({ modules: [m] }), domain).ok).toBe(false);
  });

  it('fails a score from a row without a dimension', () => {
    const r = parseAgentReply(fence({ modules: [{ moduleId: 'billing', score: 50, reasons: 'x' }] }), architect);
    expect(r.ok).toBe(false);
  });

  it('drops an unassigned moduleId', () => {
    const r = parseAgentReply(fence({
      modules: [{ moduleId: 'billing', score: 60, reasons: 'x' }, { moduleId: 'search', score: 50, reasons: 'y' }],
    }), domain);
    expect(r.ok && r.dropped).toEqual(['search']);
    expect(r.ok && r.modules.map((m) => m.moduleId)).toEqual(['billing']);
  });

  it('fails duplicate moduleIds', () => {
    const m = { moduleId: 'billing', score: 60, reasons: 'x' };
    expect(parseAgentReply(fence({ modules: [m, m] }), domain).ok).toBe(false);
  });

  it.each(['Bad-Key', 'a--b', '-a', 'a_b', 'x'.repeat(61)])('fails a bad key %s', (key) => {
    const r = parseAgentReply(fence({ modules: [{ moduleId: 'billing', score: 1, reasons: 'x', findings: [finding(key)] }] }), domain);
    expect(r.ok).toBe(false);
  });

  it('fails an unknown severity', () => {
    const r = parseAgentReply(fence({ modules: [{ moduleId: 'billing', score: 1, reasons: 'x', findings: [finding('a', 'blocker')] }] }), domain);
    expect(r.ok).toBe(false);
  });

  it('caps product-owner at 3 findings with severity at most medium', () => {
    const r = parseAgentReply(fence({
      modules: [
        { moduleId: 'billing', findings: [finding('a', 'critical'), finding('b', 'low')] },
        { moduleId: 'search', findings: [finding('c', 'high'), finding('d', 'high'), finding('e', 'medium')] },
      ],
    }), po);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const all = r.modules.flatMap((m) => m.findings);
    expect(all.map((f) => [f.key, f.severity])).toEqual([['a', 'medium'], ['b', 'low'], ['c', 'medium']]);
  });

  it('fails prose with no JSON', () => {
    const r = parseAgentReply('I reviewed the module and it looks fine.', domain);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.length).toBeGreaterThan(0);
  });
});
