import { describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { createRedactor } from '../src/redact.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTeamReads } from '../src/store/teamReads.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';

const NOW = Date.parse('2026-11-02T12:00:00.000Z');
const H = 3_600_000;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const FROM = iso(24 * H);

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const cards = createCardStore(db, r);
  const team = createTeamReads(db);
  const run = (type: 'full' | 'worker', status = 'ok') => {
    const id = trace.createRun(type, type === 'full' ? 'schedule full' : 'card x');
    db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id);
    return id;
  };
  /** A message `ago` ms before NOW. */
  const msg = (runId: string, from: string, to: string, body: string, ago: number) => {
    const id = trace.addMessage({ runId, fromAgent: from, toAgent: to, body, parentId: null });
    db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(iso(ago), id);
    return id;
  };
  /** An agent call by `role` started `ago` ms before NOW, with a status and counted tokens. */
  const call = (runId: string, role: string, ago: number, status: string, tokens = 0) => {
    const req = msg(runId, 'reporter', role, 'go', ago);
    const id = trace.createInvocation({ runId, role, requestMessageId: req, systemPrompt: 's' });
    db.prepare('UPDATE invocations SET started_at = ?, status = ?, input_tokens = ? WHERE id = ?').run(iso(ago), status, tokens, id);
  };
  return { db, review, cards, team, run, msg, call };
}

describe('messageLinks', () => {
  it('counts messages per direction in the window, without self-messages', () => {
    const s = setup();
    const r = s.run('full');
    s.msg(r, 'reporter', 'security', 'a', 2 * H);
    s.msg(r, 'reporter', 'security', 'b', H);
    s.msg(r, 'security', 'reporter', 'c', H / 2);
    s.msg(r, 'reporter', 'reporter', 'note', H);
    s.msg(r, 'reporter', 'qa', 'old', 30 * H);
    expect(s.team.messageLinks(FROM)).toEqual([
      { from: 'reporter', to: 'security', count: 2, lastAt: iso(H) },
      { from: 'security', to: 'reporter', count: 1, lastAt: iso(H / 2) },
    ]);
  });
});

describe('recentMessages', () => {
  it('keeps the newest per direction, newest first, with the run type', () => {
    const s = setup();
    const r = s.run('worker');
    for (let k = 1; k <= 4; k += 1) s.msg(r, 'reporter', 'fixer', `m${k}`, (10 - k) * H);
    s.msg(r, 'fixer', 'reporter', 'reply', H);
    const out = s.team.recentMessages(FROM, 2);
    expect(out.map((m) => [m.from, m.to, m.body])).toEqual([
      ['fixer', 'reporter', 'reply'], ['reporter', 'fixer', 'm4'], ['reporter', 'fixer', 'm3'],
    ]);
    expect(out[0]).toMatchObject({ runId: r, runType: 'worker', at: iso(H) });
  });
});

describe('agentCalls', () => {
  it('sums calls, tokens and failures per role; active needs both the call and its run running', () => {
    const s = setup();
    const done = s.run('full');
    s.call(done, 'security', 2 * H, 'ok', 100);
    s.call(done, 'security', H, 'max_turns', 50);
    s.call(done, 'qa', H, 'running'); // left running by an interrupted run: not active
    const live = s.run('worker', 'running');
    s.call(live, 'fixer', 30 * H, 'running', 10); // started before the window but still running
    s.call(done, 'docs', 30 * H, 'ok', 999); // outside the window
    expect(s.team.agentCalls(FROM)).toEqual([
      { role: 'fixer', calls: 1, tokens: 10, failures: 0, active: true },
      { role: 'qa', calls: 1, tokens: 0, failures: 0, active: false },
      { role: 'security', calls: 2, tokens: 150, failures: 1, active: false },
    ]);
  });
});

describe('cardsRaised', () => {
  it('names the agent whose finding became each card created in the window', () => {
    const s = setup();
    const r = s.run('full');
    s.review.upsertFinding({ runId: r, moduleId: 'invoices', severity: 'high', title: 'Open route', detail: 'd', agent: 'security', fingerprint: 'f1' });
    const card = s.cards.createForFinding(s.review.openFindings()[0]!)!;
    s.db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(iso(H), card.id);
    expect(s.team.cardsRaised(FROM)).toEqual([
      { agent: 'security', cardId: card.id, title: 'Open route', status: 'open', at: iso(H) },
    ]);
    expect(s.team.cardsRaised(iso(H / 2))).toEqual([]);
  });
});

describe('messageTimes and callTimes', () => {
  it('lists every message in the window oldest first, without bodies, capped', () => {
    const s = setup();
    const r = s.run('full');
    s.msg(r, 'reporter', 'qa', 'secret-free body', 3 * H);
    s.msg(r, 'qa', 'reporter', 'reply', 2 * H);
    s.msg(r, 'reporter', 'reporter', 'self', H);
    s.msg(r, 'reporter', 'qa', 'old', 30 * H);
    expect(s.team.messageTimes(FROM, 10)).toEqual([
      { at: iso(3 * H), from: 'reporter', to: 'qa' }, { at: iso(2 * H), from: 'qa', to: 'reporter' },
    ]);
    expect(s.team.messageTimes(FROM, 1)).toHaveLength(1);
  });

  it('lists agent calls overlapping the window with their end (the run end for a stale running call)', () => {
    const s = setup();
    const done = s.run('full');
    s.call(done, 'security', 2 * H, 'ok', 100);
    s.db.prepare("UPDATE invocations SET finished_at = ? WHERE role = 'security'").run(iso(H));
    s.call(done, 'qa', H, 'running');
    s.db.prepare('UPDATE runs SET finished_at = ? WHERE id = ?').run(iso(H / 2), done);
    const live = s.run('worker', 'running');
    s.call(live, 'fixer', 30 * H, 'running', 10);
    s.call(done, 'docs', 30 * H, 'ok', 5); // ended long before the window
    s.db.prepare("UPDATE invocations SET finished_at = ? WHERE role = 'docs'").run(iso(29 * H));
    expect(s.team.callTimes(FROM)).toEqual([
      { role: 'fixer', start: iso(30 * H), end: null, tokens: 10 },
      { role: 'security', start: iso(2 * H), end: iso(H), tokens: 100 },
      { role: 'qa', start: iso(H), end: iso(H / 2), tokens: 0 },
    ]);
  });
});
