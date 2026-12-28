import { describe, it, expect } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import {
  fitLines, helpText, MAX_REPLY, openReplies, parseCommand, queueText, statusText,
} from '../src/telegram/commands.js';
import { HALT_KEY } from '../src/workers/halt.js';

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const runId = trace.createRun('full', 't');
  let n = 0;
  const finding = (severity: 'critical' | 'high' | 'medium' | 'low', title = `card ${n}`) => cards.createForFinding({
    id: `f${n}`, runId, moduleId: `m${n % 5}`, severity, title, detail: 'detail text',
    agent: 'security', fingerprint: `fp${n++}`, status: 'open', firstSeenAt: 'x', lastSeenAt: 'x',
  })!;
  const kv = new Map<string, string>();
  const state = { getState: (k: string) => kv.get(k) ?? null };
  return { trace, cards, finding, kv, state };
}

describe('parseCommand', () => {
  it('reads commands, bot suffixes and arguments; plain text is not a command', () => {
    expect(parseCommand('/status')).toBe('status');
    expect(parseCommand(' /Queue@epix_bot now')).toBe('queue');
    expect(parseCommand('/open')).toBe('open');
    expect(parseCommand('/help')).toBe('help');
    expect(parseCommand('/start')).toBe('unknown');
    expect(parseCommand('/statusx')).toBe('unknown');
    expect(parseCommand('hello')).toBeNull();
    expect(parseCommand(undefined)).toBeNull();
  });

  it('help lists every command', () => {
    const t = helpText();
    for (const c of ['/status', '/queue', '/open', '/help']) expect(t).toContain(c);
  });
});

describe('statusText', () => {
  it('shows a running worker, running cards with elapsed time, queue, today and integration', () => {
    const s = setup();
    const run = s.finding('high', 'Fix the login');
    s.cards.decide(run.id, 'approve', 'dashboard');
    s.cards.markRunning(run.id, s.trace.createRun('worker', 'card'), 'hub/x');
    const done = s.finding('high', 'Done one');
    s.cards.decide(done.id, 'approve', 'dashboard');
    s.cards.markRunning(done.id, s.trace.createRun('worker', 'card'), 'hub/y');
    s.cards.finish(done.id, 'done', 'branch hub/y · checks passed · integrated');
    const failed = s.finding('high', 'Failed one');
    s.cards.decide(failed.id, 'approve', 'dashboard');
    s.cards.markRunning(failed.id, s.trace.createRun('worker', 'card'), 'hub/z');
    s.cards.finish(failed.id, 'failed', 'no');
    s.finding('medium');
    const queued = s.finding('critical');
    s.cards.decide(queued.id, 'approve', 'dashboard');
    const now = new Date(Date.now() + 25 * 60_000);
    const t = statusText({
      cards: s.cards, state: s.state,
      integration: { commits: 3, oldestAt: new Date(now.getTime() - 5 * 3_600_000).toISOString() },
    }, now);
    expect(t).toContain('Worker: running');
    expect(t).toContain('Running (1):');
    expect(t).toMatch(new RegExp(`${run.id.slice(0, 8)} · 2[45] min · Fix the login`));
    expect(t).toContain('Approved queue: 2 (1 auto-approved)');
    expect(t).toContain('Today: 1 done · 1 failed');
    expect(t).toContain('3 commits ahead, oldest 5 h 0 min old');
  });

  it('shows a halt with its reason and since, and unknown git', () => {
    const s = setup();
    s.kv.set(HALT_KEY, JSON.stringify({ at: new Date(2026, 11, 2, 9, 5).toISOString(), failures: 3, reason: 'login expired' }));
    const t = statusText({ cards: s.cards, state: s.state, integration: null }, new Date(2026, 11, 2, 10));
    expect(t).toContain('Worker: halted since 2026-12-02 09:05 after 3 failures in a row: login expired');
    expect(t).toContain('Running: none');
    expect(t).toContain('Today: 0 done · 0 failed');
    expect(t).toContain('unknown (git unavailable)');
  });

  it('says nothing is waiting when hub/integration equals main', () => {
    const s = setup();
    const t = statusText({ cards: s.cards, state: s.state, integration: { commits: 0, oldestAt: '' } }, new Date());
    expect(t).toContain('hub/integration vs main: nothing waiting');
  });

  it("adds today's delivery headline when given (unknown without git), and no line when omitted", () => {
    const s = setup();
    const base = { cards: s.cards, state: s.state, integration: { commits: 2, oldestAt: '' } };
    const t = statusText({ ...base, delivery: { commits: 4, merges: 1, openMrs: 2, aheadOfMain: 2 } }, new Date());
    expect(t).toContain('Delivery today: 4 commits · 1 merge · 2 open MRs · integration 2 ahead of main');
    expect(statusText({ ...base, delivery: null }, new Date())).toContain('Delivery today: unknown (git unavailable)');
    expect(statusText(base, new Date())).not.toContain('Delivery');
  });
});

describe('queueText', () => {
  it('lists the next 10 in nextApproved order with +N more', () => {
    const s = setup();
    const low = s.finding('low', 'low one');
    const mediums = Array.from({ length: 10 }, (_, i) => s.finding('medium', `medium ${i}`));
    const owner = s.finding('high', 'owner approved');
    s.cards.decide(owner.id, 'approve', 'dashboard');
    const t = queueText(s.cards);
    const lines = t.split('\n');
    expect(lines[0]).toBe('Queue · next 10 of 12 approved');
    expect(lines[1]).toBe(`1. ${owner.id.slice(0, 8)} · high · owner approved`);
    expect(lines[2]).toContain(mediums[0]!.id.slice(0, 8));
    expect(t).not.toContain(low.id.slice(0, 8));
    expect(lines.at(-1)).toBe('+2 more');
  });

  it('says when the queue is empty', () => {
    expect(queueText(setup().cards)).toBe('Queue: empty');
  });
});

describe('openReplies', () => {
  it('one message per open card, oldest first, with the Approve/Reject/Details keyboard', () => {
    const s = setup();
    const a = s.finding('high', 'first');
    const b = s.finding('critical', 'second');
    const r = openReplies(s.cards, (id) => `Module ${id}`);
    expect(r).toHaveLength(2);
    expect(r[0]!.text).toContain('first');
    expect(r[0]!.text).toContain(`Module ${a.moduleId}`);
    expect(r[1]!.buttons).toEqual([[
      { text: 'Approve', data: `a:${b.id}` }, { text: 'Reject', data: `r:${b.id}` }, { text: 'Details', data: `d:${b.id}` },
    ]]);
  });

  it('says so when nothing is open', () => {
    expect(openReplies(setup().cards)).toEqual([{ text: 'No open cards awaiting you.' }]);
  });
});

describe('fitLines', () => {
  it('truncates a long list with +N more under the limit', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `• line ${i} ${'x'.repeat(40)}`);
    const t = fitLines('head', lines);
    expect(t.length).toBeLessThanOrEqual(MAX_REPLY);
    const shown = t.split('\n').filter((l) => l.startsWith('•')).length;
    expect(t.endsWith(`+${500 - shown} more`)).toBe(true);
  });

  it('keeps a short list whole', () => {
    expect(fitLines('h', ['a', 'b'])).toBe('h\na\nb');
  });
});
