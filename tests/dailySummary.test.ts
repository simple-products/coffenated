import { describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore, PROJECT_MODULE_ID } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { writeIncidents, type Incident } from '../src/supervisor/incidents.js';
import { buildDailySummary, duration } from '../src/telegram/dailySummary.js';

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const cards = createCardStore(db, r);
  const ops = createOpsReads(db);
  return { db, trace, review, cards, ops, d: { review, ops, cards } };
}

describe('buildDailySummary', () => {
  it('is deterministic and covers every field with API-equivalent wording', () => {
    const s = setup();
    const r1 = s.trace.createRun('full', 't');
    s.review.recordScore({ runId: r1, moduleId: PROJECT_MODULE_ID, dimension: 'overall', score: 60, reasons: '' });
    const r2 = s.trace.createRun('full', 't');
    s.review.recordScore({ runId: r2, moduleId: PROJECT_MODULE_ID, dimension: 'overall', score: 64, reasons: '' });
    for (const [fp, sev] of [['a', 'critical'], ['b', 'high'], ['c', 'high'], ['d', 'low']] as const) {
      s.review.upsertFinding({ runId: r2, moduleId: 'm', severity: sev, title: fp, detail: 'd', agent: 'security', fingerprint: fp });
    }
    s.cards.createForFinding(s.review.openFindings()[0]!);
    const now = new Date();
    const text = buildDailySummary(s.d, now);
    expect(text).toBe(buildDailySummary(s.d, now));
    expect(text).toContain('Overall score: 64 (+4)');
    expect(text).toContain('Open findings: critical 1 · high 2 · medium 0 · low 1');
    expect(text).toContain('Cards: 1 open · 0 queued · last 24 h 0 done, 0 failed');
    expect(text).toMatch(/Hub tokens \(24 h\): 0 · ≈ \$0\.00 API-equivalent · not billed/);
    expect(text).toContain('Plan usage: no reading yet');
    expect(text).toMatch(/Last review: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(text).not.toMatch(/spent|cost/i);
  });

  it('handles an empty hub', () => {
    const s = setup();
    const text = buildDailySummary(s.d, new Date(2026, 9, 29, 8));
    expect(text.split('\n')[0]).toBe('Hub daily · 2026-10-29');
    expect(text).toContain('Overall score: no score yet');
    expect(text).toContain('Last review: none yet');
    expect(text).toContain('API-equivalent · not billed');
    expect(text).not.toMatch(/spent|cost/i);
    expect(text.split('\n').at(-1)).toBe('Incidents (24 h): none');
    expect(buildDailySummary({ ...s.d, store: s.trace }, new Date(2026, 9, 29, 8))).toContain('Incidents (24 h): none');
  });

  it('adds the last-24 h delivery headline after the cards line when given', () => {
    const s = setup();
    const at = new Date(2026, 9, 29, 8);
    const lines = buildDailySummary({ ...s.d, delivery: { commits: 12, merges: 3, openMrs: 1, aheadOfMain: 5 } }, at).split('\n');
    const i = lines.findIndex((l) => l.startsWith('Cards:'));
    expect(lines[i + 1]).toBe('Delivery (24 h): 12 commits · 3 merges · 1 open MR · integration 5 ahead of main');
    expect(buildDailySummary({ ...s.d, delivery: null }, at)).toContain('Delivery (24 h): unknown (git unavailable)');
    expect(buildDailySummary(s.d, at)).not.toContain('Delivery');
  });

  it('lists the last 24 h of supervisor incidents with time to detect and time to fix', () => {
    const s = setup();
    const now = new Date(2026, 11, 2, 8, 0);
    const at = (h: number, m = 0): string => new Date(2026, 11, 1, h, m).toISOString();
    const incidents: Incident[] = [
      // Resolved before the window: left out.
      { kind: 'stalled', subject: 'queue', text: 't', startedAt: null, since: new Date(2026, 10, 30, 9).toISOString(), resolvedAt: at(7) },
      { kind: 'halted', subject: 'worker', text: 't', startedAt: at(1, 55), since: at(1, 58), resolvedAt: at(9, 21) },
      { kind: 'repeatedFailure', subject: 'infra:npm ci timed out SECRETISH', text: 't', startedAt: at(12), since: at(12, 5), resolvedAt: at(12, 50) },
      { kind: 'serveDown', subject: 'dashboard', text: 't', startedAt: null, since: at(23, 30), resolvedAt: null },
    ];
    writeIncidents(s.trace, incidents);
    const lines = buildDailySummary({ ...s.d, store: s.trace }, now).split('\n');
    const from = lines.indexOf('Incidents (24 h): 3 (1 open)');
    expect(from).toBeGreaterThan(0);
    expect(lines.slice(from + 1)).toEqual([
      '· Worker halted (worker): seen 01:58, detected in 3 min, fixed in 7 h 23 min',
      '· Repeated failure (infra): seen 12:05, detected in 5 min, fixed in 45 min',
      '· Hub down (dashboard): seen 23:30, onset unknown, still open (8 h 30 min)',
    ]);
    expect(lines.join('\n')).not.toContain('SECRETISH');
  });

  it('shows at most 10 incident lines, the newest', () => {
    const s = setup();
    const now = new Date(2026, 11, 2, 8, 0);
    writeIncidents(s.trace, Array.from({ length: 12 }, (_, n): Incident => ({
      kind: 'stuckCard', subject: `card${n}`, text: 't', startedAt: null,
      since: new Date(2026, 11, 1, 10 + n).toISOString(), resolvedAt: new Date(2026, 11, 1, 10 + n, 30).toISOString(),
    })));
    const text = buildDailySummary({ ...s.d, store: s.trace }, now);
    expect(text).toContain('Incidents (24 h): 12\n· … 2 earlier\n· Card stuck (card2)');
    expect(text).toMatch(/Card stuck \(card11\): seen 21:00, onset unknown, fixed in 30 min$/);
  });

  it('formats durations', () => {
    expect(duration(0)).toBe('0 min');
    expect(duration(119 * 60_000)).toBe('119 min');
    expect(duration(125 * 60_000)).toBe('2 h 05 min');
    expect(duration(50 * 3_600_000)).toBe('2 d 2 h');
    expect(duration(-5)).toBe('0 min');
  });

  it('counts tokens, plan usage and cards finished in the last 24 h', () => {
    const s = setup();
    const runId = s.trace.createRun('worker', 'card');
    const msg = s.trace.addMessage({ runId, fromAgent: 'system', toAgent: 'fixer', body: 'x', parentId: null });
    const inv = s.trace.createInvocation({ runId, role: 'fixer', requestMessageId: msg, systemPrompt: 'p' });
    s.trace.finishInvocation(inv, {
      status: 'ok', text: 'ok', toolCalls: [], usage: { input: 1000, output: 200, cacheCreation: 34, cacheRead: 9999 },
      costUsd: 1.234, durationMs: 1, numTurns: 1, sessionId: null, model: null,
      planUsage: [{ window: 'five_hour', utilization: 0.42, status: 'allowed', resetsAt: 1 },
        { window: 'seven_day', utilization: 0.1, status: 'allowed', resetsAt: 2 }],
      limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
    }, msg);
    s.review.upsertFinding({ runId, moduleId: 'm', severity: 'high', title: 't', detail: 'd', agent: 'qa', fingerprint: 'q' });
    const c = s.cards.createForFinding(s.review.openFindings()[0]!)!;
    s.cards.decide(c.id, 'approve', 'dashboard');
    s.cards.markRunning(c.id, runId, 'hub/x');
    s.cards.finish(c.id, 'failed', 'checks failed');
    s.trace.finishRun(runId, 'failed', 'checks failed');
    const text = buildDailySummary(s.d, new Date(Date.now() + 60_000));
    expect(text).toContain('Hub tokens (24 h): 1,234 · ≈ $1.23 API-equivalent · not billed');
    expect(text).toContain('Plan usage: 5 h 42% · 7 d 10%');
    expect(text).toContain('last 24 h 0 done, 1 failed');
    const later = buildDailySummary(s.d, new Date(Date.now() + 2 * 86_400_000));
    expect(later).toContain('last 24 h 0 done, 0 failed');
    expect(later).toContain('Hub tokens (24 h): 0 ·');
  });
});
