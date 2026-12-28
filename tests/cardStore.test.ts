import { describe, it, expect } from 'vitest';
import {
  createCardStore, createNotificationStore, INTERRUPTED_RESULT, MAX_OPEN_CLAUDE_PROPOSALS, TaskInputError,
} from '../src/approvals/cardStore.js';
import type { BranchIntegration } from '../src/approvals/cardDeps.js';
import { createRedactor } from '../src/redact.js';
import { createReviewStore, type FindingRow } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';

const SECRET = 's3cretvalue1';
const r = createRedactor([SECRET]);

function setup() {
  const db = openDatabase(':memory:');
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const runId = trace.createRun('full', 't');
  const cards = createCardStore(db, r);
  const notes = createNotificationStore(db);
  const finding = (over: Partial<FindingRow> = {}): FindingRow => ({
    id: 'f', runId, moduleId: 'billing', severity: 'high', title: 't', detail: 'd',
    agent: 'security', fingerprint: 'fp1', status: 'open', firstSeenAt: 'x', lastSeenAt: 'x', ...over,
  });
  const raise = (fp: string, agent = 'security') =>
    review.upsertFinding({ runId, moduleId: 'billing', severity: 'high', title: 't', detail: 'd', agent, fingerprint: fp });
  return { db, cards, notes, review, runId, finding, raise, trace };
}

describe('cardStore', () => {
  it('creates 10 open cards then queues the rest', () => {
    const { cards, finding } = setup();
    for (let i = 0; i < 12; i++) cards.createForFinding(finding({ fingerprint: `fp${i}` }));
    expect(cards.list({ statuses: ['open'] })).toHaveLength(10);
    expect(cards.list({ statuses: ['queued'] })).toHaveLength(2);
  });

  it('uses 8 hex char ids and redacts title and detail', () => {
    const { cards, finding } = setup();
    const c = cards.createForFinding(finding({ title: `k ${SECRET}`, detail: `d ${SECRET}` }));
    expect(c?.id).toMatch(/^[0-9a-f]{8}$/);
    expect(c?.title).not.toContain(SECRET);
    expect(c?.detail).not.toContain(SECRET);
  });

  it('auto-approves medium and low findings; they take no open slot and run after owner-approved cards', () => {
    const { cards, finding } = setup();
    const low = cards.createForFinding(finding({ severity: 'low', fingerprint: 'l1' }))!;
    const med = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'm1' }))!;
    expect(low).toMatchObject({ status: 'approved', decidedVia: 'auto', severity: 'low' });
    expect(med).toMatchObject({ status: 'approved', decidedVia: 'auto', severity: 'medium' });
    expect(low.decidedAt).not.toBeNull();
    for (let i = 0; i < 10; i++) cards.createForFinding(finding({ fingerprint: `h${i}` }));
    expect(cards.list({ statuses: ['open'] })).toHaveLength(10);
    expect(cards.nextApproved()).toBeNull();
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(med.id);
    const owner = cards.list({ statuses: ['open'] })[0]!;
    cards.decide(owner.id, 'approve', 'dashboard');
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(owner.id);
    expect(cards.nextApproved()?.id).toBe(owner.id);
  });

  it('nextApproved skips cards and modules another worker slot is running', () => {
    const { cards, finding } = setup();
    const a = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'a', moduleId: 'invoices' }))!;
    const b = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'b', moduleId: 'invoices' }))!;
    const c = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'c', moduleId: 'racks' }))!;
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(a.id);
    expect(cards.nextApproved({ includeAuto: true, excludeIds: [a.id] })?.id).toBe(b.id);
    expect(cards.nextApproved({ includeAuto: true, excludeIds: [a.id], excludeModules: ['invoices'] })?.id).toBe(c.id);
    expect(cards.nextApproved({ includeAuto: true, excludeModules: ['invoices', 'racks'] })).toBeNull();
  });

  it('lets the owner skip an auto-approved card before it starts, but not a running one', () => {
    const { cards, finding } = setup();
    const a = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'm1' }))!;
    const b = cards.createForFinding(finding({ severity: 'medium', fingerprint: 'm2' }))!;
    expect(cards.decide(a.id, 'approve', 'dashboard')).toEqual({ ok: false, reason: 'already_decided' });
    expect(cards.decide(a.id, 'reject', 'dashboard')).toMatchObject({ ok: true, card: { status: 'rejected', decidedVia: 'dashboard' } });
    cards.markRunning(b.id, 'r1', 'br');
    expect(cards.decide(b.id, 'reject', 'dashboard')).toEqual({ ok: false, reason: 'already_decided' });
  });

  it('obsoletes an auto-approved card whose finding was resolved before it ran', () => {
    const { cards, review, runId, db } = setup();
    review.upsertFinding({ runId, moduleId: 'billing', severity: 'medium', title: 't', detail: 'd', agent: 'security', fingerprint: 'm1' });
    const [f] = review.openFindings();
    const c = cards.createForFinding(f!)!;
    const owner = cards.createForFinding({ ...f!, severity: 'high', fingerprint: 'h1' })!;
    cards.decide(owner.id, 'approve', 'dashboard');
    db.exec("UPDATE findings SET status = 'resolved'");
    expect(cards.obsoleteResolved().map((x) => x.id)).toEqual([c.id]);
  });

  it('returns null after rejected (and after done); creates again after obsolete', () => {
    const { cards, finding, db } = setup();
    const c = cards.createForFinding(finding());
    expect(c).not.toBeNull();
    expect(cards.createForFinding(finding())).toBeNull();
    cards.decide(c!.id, 'reject', 'dashboard');
    expect(cards.createForFinding(finding())).toBeNull();
    const d = cards.createForFinding(finding({ fingerprint: 'fp2' }))!;
    cards.decide(d.id, 'approve', 'telegram');
    cards.markRunning(d.id, 'r1', 'b');
    cards.finish(d.id, 'done', 'ok');
    expect(cards.createForFinding(finding({ fingerprint: 'fp2' }))).toBeNull();
    db.prepare("UPDATE approvals SET status = 'obsolete' WHERE id = ?").run(c!.id);
    expect(cards.createForFinding(finding())).not.toBeNull();
  });

  it('decide: approve then approve gives already_decided; unknown gives not_found; queued gives not_open', () => {
    const { cards, finding } = setup();
    const c = cards.createForFinding(finding())!;
    const first = cards.decide(c.id, 'approve', 'telegram');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.card.status).toBe('approved');
      expect(first.card.decidedVia).toBe('telegram');
      expect(first.card.decidedAt).not.toBeNull();
    }
    expect(cards.decide(c.id, 'approve', 'telegram')).toEqual({ ok: false, reason: 'already_decided' });
    expect(cards.decide(c.id, 'reject', 'dashboard')).toEqual({ ok: false, reason: 'already_decided' });
    expect(cards.decide('nope', 'approve', 'telegram')).toEqual({ ok: false, reason: 'not_found' });
    for (let i = 0; i < 11; i++) cards.createForFinding(finding({ fingerprint: `q${i}` }));
    const queued = cards.list({ statuses: ['queued'] })[0]!;
    expect(cards.decide(queued.id, 'approve', 'dashboard')).toEqual({ ok: false, reason: 'not_open' });
  });

  it('obsoleteResolved marks cards whose finding is no longer open', () => {
    const { cards, finding, raise, review, trace } = setup();
    raise('fp1'); raise('fp2');
    const a = cards.createForFinding(finding({ fingerprint: 'fp1' }))!;
    const b = cards.createForFinding(finding({ fingerprint: 'fp2' }))!;
    expect(cards.obsoleteResolved()).toEqual([]);
    review.resolveFindingsNotSeen(trace.createRun('full', 't2'), ['billing'], ['security']);
    const out = cards.obsoleteResolved();
    expect(out.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
    expect(out[0]!.status).toBe('obsolete');
    expect(out[0]!.decidedAt).toBeNull();
  });

  it('obsoleteResolved leaves approved cards alone', () => {
    const { cards, finding } = setup();
    const c = cards.createForFinding(finding())!;
    cards.decide(c.id, 'approve', 'telegram');
    expect(cards.obsoleteResolved()).toEqual([]);
    expect(cards.get(c.id)?.status).toBe('approved');
  });

  it('promoteQueued promotes the oldest queued card after one is rejected', () => {
    const { cards, finding } = setup();
    for (let i = 0; i < 12; i++) cards.createForFinding(finding({ fingerprint: `fp${i}` }));
    expect(cards.promoteQueued()).toEqual([]);
    const open = cards.list({ statuses: ['open'] });
    cards.decide(open[0]!.id, 'reject', 'dashboard');
    const promoted = cards.promoteQueued();
    expect(promoted.map((c) => c.fingerprint)).toEqual(['fp10']);
    expect(promoted[0]!.status).toBe('open');
  });

  it('maps agent to kind and worker role', () => {
    const { cards, finding } = setup();
    const m = (agent: string, fp: string) => {
      const c = cards.createForFinding(finding({ agent, fingerprint: fp }))!;
      return [c.kind, c.workerRole];
    };
    expect(m('qa', 'a')).toEqual(['tests', 'tester']);
    expect(m('checks:backend-tests', 'b')).toEqual(['tests', 'tester']);
    expect(m('docs', 'c')).toEqual(['docs', 'documenter']);
    expect(m('security', 'd')).toEqual(['fix', 'fixer']);
    expect(m('checks:frontend-lint', 'e')).toEqual(['fix', 'fixer']);
  });

  it('owner tasks in different modules fill two worker slots; two whole-project tasks run one at a time', () => {
    const { cards } = setup();
    const task = { detail: '', runner: 'hub', source: 'owner', status: 'approved' } as const;
    const search = cards.createTask({ ...task, title: 'S', moduleId: 'search' });
    const production = cards.createTask({ ...task, title: 'P', moduleId: 'production' });
    // Slot 1 takes the first; slot 2 is offered the other because its module is not the running one.
    const first = cards.nextApproved({ includeAuto: true });
    expect(first?.id).toBe(search.id);
    expect(cards.nextApproved({ includeAuto: true, excludeIds: [search.id], excludeModules: [search.moduleId] })?.id)
      .toBe(production.id);
    cards.markRunning(search.id, 'r1', 'hub/s');
    cards.markRunning(production.id, 'r2', 'hub/p');
    // Omitted moduleId: both land in "project", so the second waits while the first runs.
    const a = cards.createTask({ ...task, title: 'A' });
    const b = cards.createTask({ ...task, title: 'B' });
    expect([a.moduleId, b.moduleId]).toEqual(['project', 'project']);
    expect(cards.nextApproved({ includeAuto: true, excludeIds: [a.id], excludeModules: ['project'] })).toBeNull();
  });

  it('retryFailed puts a failed card back as approved, and leaves other statuses alone', () => {
    const { cards } = setup();
    const a = cards.createTask({ title: 'A', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'project' });
    cards.markRunning(a.id, 'run1', 'hub/a');
    cards.finish(a.id, 'failed', 'npm ci failed (timed out)');
    cards.retryFailed(a.id);
    expect(cards.get(a.id)).toMatchObject({ status: 'approved', result: null, branch: null, startedAt: null, finishedAt: null });
    cards.retryFailed(a.id);
    expect(cards.get(a.id)?.status).toBe('approved');
  });

  it('runs approved cards: nextApproved, markRunning, requeue, finish', () => {
    const { cards, finding } = setup();
    const a = cards.createForFinding(finding({ fingerprint: 'a' }))!;
    const b = cards.createForFinding(finding({ fingerprint: 'b' }))!;
    cards.decide(b.id, 'approve', 'dashboard');
    cards.decide(a.id, 'approve', 'dashboard');
    cards.markRunning(b.id, 'run1', 'hub/fix-b');
    expect(cards.get(b.id)).toMatchObject({ status: 'running', runId: 'run1', branch: 'hub/fix-b' });
    expect(cards.nextApproved()?.id).toBe(a.id);
    cards.requeue(b.id);
    expect(cards.get(b.id)).toMatchObject({ status: 'approved', runId: null, branch: null });
    cards.markRunning(b.id, 'run2', 'br');
    cards.finish(b.id, 'failed', `boom ${SECRET}`);
    const done = cards.get(b.id)!;
    expect(done.status).toBe('failed');
    expect(done.result).not.toContain(SECRET);
  });

  it('list filters by status and limit', () => {
    const { cards, finding } = setup();
    for (let i = 0; i < 3; i++) cards.createForFinding(finding({ fingerprint: `x${i}` }));
    expect(cards.list({ limit: 2 })).toHaveLength(2);
    expect(cards.list({ statuses: ['done'] })).toEqual([]);
    expect(cards.get('missing')).toBeNull();
  });
});

describe('notificationStore', () => {
  it('claim is true once then false', () => {
    const { notes } = setup();
    expect(notes.claim('card', 'abc')).toBe(true);
    expect(notes.claim('card', 'abc')).toBe(false);
    expect(notes.claim('card', 'other')).toBe(true);
    expect(notes.claim('digest', 'abc')).toBe(true);
  });

  it('markSent records sent_at only without an error', () => {
    const { notes, db } = setup();
    notes.claim('card', 'a');
    notes.markSent('card', 'a', 42, null);
    notes.claim('card', 'b');
    notes.markSent('card', 'b', null, 'boom');
    const row = (ref: string) =>
      db.prepare('SELECT * FROM notifications WHERE ref = ?').get(ref) as Record<string, unknown>;
    expect(row('a').sent_at).not.toBeNull();
    expect(row('a').telegram_message_id).toBe(42);
    expect(row('b').sent_at).toBeNull();
    expect(row('b').error).toBe('boom');
  });
});

describe('cardStore.failInterrupted', () => {
  it('turns running cards into failed with the interrupted result, leaving others alone', () => {
    const { cards, finding } = setup();
    const a = cards.createForFinding(finding({ fingerprint: 'i1' }))!;
    const b = cards.createForFinding(finding({ fingerprint: 'i2' }))!;
    cards.decide(a.id, 'approve', 'dashboard');
    cards.markRunning(a.id, 'r1', 'hub/a');
    const out = cards.failInterrupted();
    expect(out.map((c) => c.id)).toEqual([a.id]);
    expect(cards.get(a.id)).toMatchObject({ status: 'failed', result: INTERRUPTED_RESULT });
    expect(cards.get(b.id)?.status).toBe('open');
    expect(cards.failInterrupted()).toEqual([]);
  });
  describe('release cards', () => {
    const TARGET = 'a'.repeat(40);
    const rel = (version = '0.2.0', target = TARGET) =>
      ({ version, target, title: `Release v${version}`, detail: 'd' });

    it('createRelease creates an open release card', () => {
      const { cards } = setup();
      const c = cards.createRelease(rel())!;
      expect(c).toMatchObject({
        status: 'open', kind: 'release', severity: 'info', workerRole: 'release-manager',
        moduleId: 'project', fingerprint: `release:v0.2.0:${TARGET.slice(0, 12)}`,
        release: { version: '0.2.0', target: TARGET },
      });
      expect(cards.get(c.id)?.release).toEqual({ version: '0.2.0', target: TARGET });
    });

    it('returns null while another release card is active, and again once it is finished', () => {
      const { cards } = setup();
      const c = cards.createRelease(rel())!;
      expect(cards.createRelease(rel('0.3.0', 'b'.repeat(40)))).toBeNull();
      cards.decide(c.id, 'approve', 'dashboard');
      expect(cards.createRelease(rel('0.3.0', 'b'.repeat(40)))).toBeNull();
      cards.markRunning(c.id, 'r1', 'b');
      expect(cards.createRelease(rel('0.3.0', 'b'.repeat(40)))).toBeNull();
      cards.finish(c.id, 'done', 'ok');
      expect(cards.createRelease(rel('0.3.0', 'b'.repeat(40)))).not.toBeNull();
    });

    it('the open-card cap ignores release cards', () => {
      const { cards, finding } = setup();
      for (let i = 0; i < 10; i++) cards.createForFinding(finding({ fingerprint: `fp${i}` }));
      expect(cards.createRelease(rel())?.status).toBe('open');
      expect(cards.createForFinding(finding({ fingerprint: 'extra' }))?.status).toBe('queued');
      expect(cards.list({ statuses: ['open'] })).toHaveLength(11);
    });

    it('obsoleteResolved never obsoletes a release card', () => {
      const { cards } = setup();
      const c = cards.createRelease(rel())!;
      expect(cards.obsoleteResolved()).toEqual([]);
      expect(cards.get(c.id)?.status).toBe('open');
    });

    it('list filters by kinds', () => {
      const { cards, finding } = setup();
      cards.createForFinding(finding());
      const c = cards.createRelease(rel())!;
      expect(cards.list({ kinds: ['release'] }).map((x) => x.id)).toEqual([c.id]);
      expect(cards.list({ kinds: ['fix'] })).toHaveLength(1);
    });

    it('validates version and target', () => {
      const { cards } = setup();
      expect(() => cards.createRelease(rel('1.2'))).toThrow();
      expect(() => cards.createRelease(rel('v1.2.3'))).toThrow();
      expect(() => cards.createRelease(rel('0.2.0', 'abc'))).toThrow();
      expect(() => cards.createRelease(rel('0.2.0', 'A'.repeat(40)))).toThrow();
    });
  });
});

describe('task cards', () => {
  const owner = { title: 'Do X', detail: 'd', runner: 'claude' as const, source: 'owner' as const, status: 'approved' as const };

  it('creates an approved owner task on the project module with a task fingerprint', () => {
    const { cards } = setup();
    const c = cards.createTask(owner);
    expect(c).toMatchObject({
      kind: 'task', severity: 'info', workerRole: 'fixer', moduleId: 'project', source: 'owner',
      runner: 'claude', status: 'approved', fingerprint: `task:${c.id}`, lastNoteAt: null,
    });
  });

  it('stores the chosen worker role (researcher) and defaults to fixer', () => {
    const { cards } = setup();
    const r = cards.createTask({ ...owner, runner: 'hub', role: 'researcher' });
    expect(cards.get(r.id)?.workerRole).toBe('researcher');
    expect(cards.createTask({ ...owner, role: 'fixer' }).workerRole).toBe('fixer');
  });

  it('does not count task cards toward the open-card cap', () => {
    const { cards, finding } = setup();
    for (let i = 0; i < 10; i++) cards.createForFinding(finding({ fingerprint: `fp${i}` }));
    expect(cards.createTask({ ...owner, source: 'claude', status: 'open' }).status).toBe('open');
    expect(cards.createForFinding(finding({ fingerprint: 'fp10' }))?.status).toBe('queued');
  });

  it('refuses the 21st open Claude proposal but still accepts owner tasks', () => {
    const { cards } = setup();
    expect(MAX_OPEN_CLAUDE_PROPOSALS).toBe(20);
    for (let i = 0; i < 20; i++) cards.createTask({ ...owner, title: `p${i}`, source: 'claude', status: 'open' });
    expect(() => cards.createTask({ ...owner, source: 'claude', status: 'open' })).toThrow(/too many open proposals/);
    expect(() => cards.createTask({ ...owner, source: 'claude', status: 'open' })).toThrow(TaskInputError);
    expect(cards.createTask(owner).status).toBe('approved');
  });

  it('validates and redacts the title and detail', () => {
    const { cards } = setup();
    expect(() => cards.createTask({ ...owner, title: '   ' })).toThrow(TaskInputError);
    expect(() => cards.createTask({ ...owner, title: 'x'.repeat(121) })).toThrow(TaskInputError);
    expect(() => cards.createTask({ ...owner, detail: 'x'.repeat(4001) })).toThrow(TaskInputError);
    const c = cards.createTask({ ...owner, title: `  key ${SECRET}  `, detail: `uses ${SECRET}` });
    expect(c.title).not.toContain(SECRET);
    expect(c.title.startsWith('key ')).toBe(true);
    expect(c.detail).not.toContain(SECRET);
  });

  it('leaves task cards alone when obsoleting resolved findings', () => {
    const { cards } = setup();
    const c = cards.createTask({ ...owner, source: 'claude', status: 'open' });
    cards.obsoleteResolved();
    expect(cards.get(c.id)?.status).toBe('open');
  });

  it('never hands a Claude-runner card to the worker queue', () => {
    const { cards } = setup();
    cards.createTask(owner);
    expect(cards.nextApproved()).toBeNull();
    const hub = cards.createTask({ ...owner, runner: 'hub' });
    expect(cards.nextApproved()?.id).toBe(hub.id);
  });

  it('claims an approved Claude task once, and never a hub task', () => {
    const { cards } = setup();
    const c = cards.createTask(owner);
    expect(cards.claim(c.id)).toMatchObject({ ok: true, card: { status: 'running' } });
    expect(cards.claim(c.id)).toEqual({ ok: false, reason: 'already_decided' });
    const hub = cards.createTask({ ...owner, runner: 'hub' });
    expect(cards.claim(hub.id)).toEqual({ ok: false, reason: 'already_decided' });
    expect(cards.claim('nope')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('records redacted notes in order and exposes the newest note time', () => {
    const { cards } = setup();
    const c = cards.createTask({ ...owner, status: 'running' });
    cards.addNote(c.id, 'first');
    cards.addNote(c.id, `second ${SECRET}`);
    const notes = cards.notes(c.id);
    expect(notes.map((n) => n.text)).toEqual(['first', expect.not.stringContaining(SECRET)]);
    expect(cards.get(c.id)?.lastNoteAt).toBe(notes[1]?.at);
    cards.finishTask(c.id, 'done', 'r');
    expect(() => cards.addNote(c.id, 'late')).toThrow();
  });

  it('finishes a task with its result and branch', () => {
    const { cards } = setup();
    const c = cards.createTask({ ...owner, status: 'running' });
    cards.finishTask(c.id, 'done', 'r', 'feat/x');
    expect(cards.get(c.id)).toMatchObject({ status: 'done', result: 'r', branch: 'feat/x' });
  });
});

describe('review fixes: task lifecycle', () => {
  const task = { title: 'T', detail: '', source: 'claude' as const };

  it('failInterrupted leaves running Claude-session tasks alone and still fails hub-runner cards', () => {
    const { cards } = setup();
    const mine = cards.createTask({ ...task, runner: 'claude', status: 'running' });
    const hub = cards.createTask({ ...task, runner: 'hub', status: 'approved' });
    cards.markRunning(hub.id, 'run-x', 'hub/x');
    expect(cards.failInterrupted().map((c) => c.id)).toEqual([hub.id]);
    expect(cards.get(mine.id)?.status).toBe('running');
    cards.addNote(mine.id, 'still alive');
  });

  it('finishTask only ends a running Claude-session task', () => {
    const { cards } = setup();
    const proposal = cards.createTask({ ...task, runner: 'claude', status: 'open' });
    expect(() => cards.finishTask(proposal.id, 'done', 'r')).toThrow();
    const hub = cards.createTask({ ...task, runner: 'hub', status: 'approved' });
    cards.markRunning(hub.id, 'run-y', 'hub/y');
    expect(() => cards.finishTask(hub.id, 'done', 'r')).toThrow();
    expect(cards.get(proposal.id)?.status).toBe('open');
  });
});

describe('task and card timestamps', () => {
  const t = { title: 'T', detail: '', source: 'claude' as const };

  it('records started_at when a Claude task is claimed or started, and finished_at when it ends', () => {
    const { cards } = setup();
    const started = cards.createTask({ ...t, runner: 'claude', status: 'running' });
    expect(cards.get(started.id)?.startedAt).toEqual(expect.any(String));
    const approved = cards.createTask({ ...t, runner: 'claude', status: 'approved' });
    expect(cards.get(approved.id)?.startedAt).toBeNull();
    cards.claim(approved.id);
    expect(cards.get(approved.id)?.startedAt).toEqual(expect.any(String));
    expect(cards.get(approved.id)?.finishedAt).toBeNull();
    cards.finishTask(approved.id, 'done', 'ok');
    expect(cards.get(approved.id)?.finishedAt).toEqual(expect.any(String));
  });

  it('records hub card start and finish', () => {
    const { cards, finding } = setup();
    const c = cards.createForFinding(finding())!;
    cards.decide(c.id, 'approve', 'dashboard');
    cards.markRunning(c.id, 'run-1', 'hub/x');
    expect(cards.get(c.id)?.startedAt).toEqual(expect.any(String));
    cards.finish(c.id, 'done', 'r');
    expect(cards.get(c.id)?.finishedAt).toEqual(expect.any(String));
  });
});

describe('cardStore: done only once the branch is in hub/integration', () => {
  const INTEGRATED = 'branch hub/x · checks passed · 1 file changed · integrated';
  function running(git?: (branch: string) => BranchIntegration, branch: string | null = 'hub/x') {
    const db = openDatabase(':memory:');
    const cards = createCardStore(db, r, git ? { branchIntegration: git } : {});
    const c = cards.createTask({ title: 't', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    if (branch) cards.markRunning(c.id, 'run-1', branch);
    else db.prepare("UPDATE approvals SET status = 'running' WHERE id = ?").run(c.id);
    return { db, cards, id: c.id };
  }

  it('marks an integrated worker card done when git agrees', () => {
    const asked: string[] = [];
    const { cards, id } = running((b) => { asked.push(b); return 'merged'; });
    cards.finish(id, 'done', INTEGRATED);
    expect(cards.get(id)).toMatchObject({ status: 'done', result: INTEGRATED });
    expect(asked).toEqual(['hub/x']);
  });

  it('keeps a `not integrated (…)` result failed, its result unchanged', () => {
    const { cards, id } = running(() => 'merged');
    const result = 'branch hub/x · checks failed: lint (2 failed) · 1 file changed · not integrated (checks failed)';
    cards.finish(id, 'done', result);
    expect(cards.get(id)).toMatchObject({ status: 'failed', result });
  });

  it('refuses done when the result never says integrated', () => {
    const { cards, id } = running();
    cards.finish(id, 'done', 'branch hub/x · checks passed');
    expect(cards.get(id)).toMatchObject({
      status: 'failed', result: 'branch hub/x · checks passed · not integrated (the result does not say integrated)',
    });
  });

  it('refuses done for a worker card with no branch', () => {
    const { cards, id } = running(undefined, null);
    cards.finish(id, 'done', 'checks passed · integrated');
    expect(cards.get(id)).toMatchObject({ status: 'failed', result: 'checks passed · integrated · not integrated (no branch)' });
  });

  it('refuses done when the branch is not an ancestor of hub/integration, or is missing', () => {
    const notMerged = running(() => 'not merged');
    notMerged.cards.finish(notMerged.id, 'done', INTEGRATED);
    expect(notMerged.cards.get(notMerged.id)).toMatchObject({
      status: 'failed', result: `${INTEGRATED} · not integrated (hub/x is not an ancestor of hub/integration)`,
    });
    const missing = running(() => 'missing');
    missing.cards.finish(missing.id, 'done', INTEGRATED);
    expect(missing.cards.get(missing.id)).toMatchObject({ status: 'failed', result: `${INTEGRATED} · not integrated (branch hub/x not found)` });
  });

  it('trusts the result when git cannot say', () => {
    const { cards, id } = running(() => 'unknown');
    cards.finish(id, 'done', INTEGRATED);
    expect(cards.get(id)?.status).toBe('done');
  });

  it('never holds back release cards, Claude-session tasks, or a failed finish', () => {
    const db = openDatabase(':memory:');
    const cards = createCardStore(db, r, { branchIntegration: () => 'not merged' });
    const rel = cards.createRelease({ version: '0.2.0', target: 'a'.repeat(40), title: 'Release', detail: 'd' })!;
    cards.decide(rel.id, 'approve', 'dashboard');
    cards.markRunning(rel.id, 'r1', 'hub/rel');
    cards.finish(rel.id, 'done', 'tag v0.2.0 pushed');
    expect(cards.get(rel.id)?.status).toBe('done');
    const task = cards.createTask({ title: 't', detail: '', runner: 'claude', source: 'owner', status: 'running' });
    cards.finishTask(task.id, 'done', 'no change; diagnosis only');
    expect(cards.get(task.id)?.status).toBe('done');
    const { cards: c2, id } = running(() => 'not merged');
    c2.finish(id, 'failed', 'push failed: x');
    expect(c2.get(id)).toMatchObject({ status: 'failed', result: 'push failed: x' });
  });
});

describe('card dependencies', () => {
  const task = (cards: ReturnType<typeof setup>['cards'], title: string, dependsOn: string[] = [], moduleId?: string) =>
    cards.createTask({ title, detail: '', runner: 'hub', source: 'claude', status: 'open', dependsOn, ...(moduleId ? { moduleId } : {}) });
  /** Finish a card the way the worker does (done + integrated), or with `result`. */
  const finishCard = (db: ReturnType<typeof setup>['db'], id: string, status = 'done', result = 'branch hub/x · checks passed · integrated') =>
    db.prepare('UPDATE approvals SET status = ?, result = ? WHERE id = ?').run(status, result, id);

  it('createTask stores resolved dependencies; prefixes resolve to full ids', () => {
    const { cards } = setup();
    const a = task(cards, 'A');
    const b = task(cards, 'B');
    const c = task(cards, 'C', [a.id.slice(0, 4), b.id, a.id]);
    expect(c.dependsOn).toEqual([a.id, b.id]);
    expect(cards.get(c.id)?.dependsOn).toEqual([a.id, b.id]);
    expect(a.dependsOn).toEqual([]);
  });

  it('createTask refuses an unknown, too short or ambiguous id and creates nothing', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    const b = task(cards, 'B');
    db.prepare("UPDATE approvals SET id = 'abcd0001' WHERE id = ?").run(a.id);
    db.prepare("UPDATE approvals SET id = 'abcd0002' WHERE id = ?").run(b.id);
    const before = cards.list().length;
    expect(() => task(cards, 'X', ['deadbeef'])).toThrow(/no card matches deadbeef/);
    expect(() => task(cards, 'X', ['abc'])).toThrow(TaskInputError);
    expect(() => task(cards, 'X', ['zzzz1234'])).toThrow(/not a card id/);
    expect(() => task(cards, 'X', ['abcd'])).toThrow(/more than one card/);
    expect(cards.list()).toHaveLength(before);
    expect(task(cards, 'Y', ['abcd0002']).dependsOn).toEqual(['abcd0002']);
  });

  it('a task created running must have its dependencies satisfied; one created approved just waits', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    expect(() => cards.createTask({ title: 'S', detail: '', runner: 'claude', source: 'claude', status: 'running', dependsOn: [a.id] }))
      .toThrow(/waits for: .* A \(open\)/);
    expect(cards.createTask({ title: 'Q', detail: '', runner: 'hub', source: 'claude', status: 'approved', dependsOn: [a.id] }).status)
      .toBe('approved');
    finishCard(db, a.id);
    expect(cards.createTask({ title: 'S', detail: '', runner: 'claude', source: 'claude', status: 'running', dependsOn: [a.id] }).status)
      .toBe('running');
  });

  it('approve works before the dependencies land; the worker only takes the card once they are done and integrated', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    const b = task(cards, 'B', [a.id], 'search');
    expect(cards.decide(b.id, 'approve', 'dashboard')).toMatchObject({ ok: true, card: { status: 'approved' } });
    expect(cards.dependencies(cards.get(b.id)!).waitingOn)
      .toEqual([{ id: a.id, title: 'A', status: 'open', reason: 'not done', detail: null }]);
    expect(cards.nextApproved({ includeAuto: true })).toBeNull();
    finishCard(db, a.id, 'done', 'branch hub/a · checks failed: backend-tests (1 failed) · not integrated (checks failed)');
    expect(cards.nextApproved({ includeAuto: true })).toBeNull();
    finishCard(db, a.id, 'failed', 'integrated');
    expect(cards.nextApproved({ includeAuto: true })).toBeNull();
    finishCard(db, a.id);
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(b.id);
    const c = task(cards, 'C', [a.id, b.id]);
    expect(cards.decide(c.id, 'reject', 'dashboard')).toMatchObject({ ok: true, card: { status: 'rejected' } });
  });

  it('a ready card approved later runs before an earlier-approved card that still waits', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A', [], 'search');
    const waits = task(cards, 'Waits', [a.id], 'production');
    const free = task(cards, 'Free', [], 'billing');
    cards.decide(waits.id, 'approve', 'dashboard');
    cards.decide(free.id, 'approve', 'dashboard');
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(free.id);
    finishCard(db, free.id);
    finishCard(db, a.id);
    expect(cards.nextApproved({ includeAuto: true })?.id).toBe(waits.id);
  });

  it('a dependency merged by the session, or a docs-only card that was integrated, frees the card', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    const d = task(cards, 'Docs');
    const b = task(cards, 'B', [a.id, d.id]);
    finishCard(db, a.id, 'done', 'branch hub/a · not integrated (conflicts with hub/integration) · merged by session 1a2b3c4');
    finishCard(db, d.id, 'done', 'branch hub/d · no code checks (docs only) · 1 file changed · integrated');
    expect(cards.dependencies(cards.get(b.id)!)).toEqual({ ready: true, waitingOn: [] });
    expect(cards.decide(b.id, 'approve', 'dashboard').ok).toBe(true);
  });

  it('claim refuses a Claude-session task whose dependencies wait', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    const t = cards.createTask({ title: 'T', detail: '', runner: 'claude', source: 'claude', status: 'open', dependsOn: [a.id] });
    db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(t.id); // approved by hand, before the gate
    expect(cards.claim(t.id)).toMatchObject({ ok: false, reason: 'waiting_on' });
    finishCard(db, a.id);
    expect(cards.claim(t.id)).toMatchObject({ ok: true, card: { status: 'running' } });
  });

  it('setDependsOn sets and clears; refuses self, cycles, and cards already running or finished', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A');
    const b = task(cards, 'B');
    const c = task(cards, 'C');
    expect(cards.setDependsOn(b.id, [a.id]).dependsOn).toEqual([a.id]);
    expect(cards.setDependsOn(c.id, [b.id.slice(0, 6)]).dependsOn).toEqual([b.id]);
    expect(() => cards.setDependsOn(a.id, [c.id])).toThrow(/cycle/);
    expect(() => cards.setDependsOn(a.id, [a.id])).toThrow(/itself/);
    expect(() => cards.setDependsOn('deadbeef', [a.id])).toThrow(/not found/);
    expect(cards.setDependsOn(c.id, []).dependsOn).toEqual([]);
    db.prepare("UPDATE approvals SET status = 'running' WHERE id = ?").run(b.id);
    expect(() => cards.setDependsOn(b.id, [])).toThrow(/running/);
    expect(cards.get(b.id)?.dependsOn).toEqual([a.id]);
  });

  it('resolveId takes a full id or a unique prefix', () => {
    const { cards } = setup();
    const a = task(cards, 'A');
    expect(cards.resolveId(a.id)).toBe(a.id);
    expect(cards.resolveId(a.id.slice(0, 5).toUpperCase())).toBe(a.id);
    expect(() => cards.resolveId('ffffffff')).toThrow(/no card matches/);
  });

  it('nextApproved passes over a card whose dependencies wait and runs the next one, same module included', () => {
    const { cards, db } = setup();
    const a = task(cards, 'A', [], 'billing');
    const blocked = task(cards, 'Blocked', [a.id], 'billing');
    const other = task(cards, 'Other', [], 'billing');
    // Approved before the gate existed (or by hand): the queue must still hold it back.
    db.prepare("UPDATE approvals SET status = 'approved', decided_at = '2026-01-01T00:00:00Z', decided_via = 'dashboard' WHERE id = ?").run(blocked.id);
    db.prepare("UPDATE approvals SET status = 'approved', decided_at = '2026-01-02T00:00:00Z', decided_via = 'dashboard' WHERE id = ?").run(other.id);
    expect(cards.nextApproved()?.id).toBe(other.id);
    db.prepare("UPDATE approvals SET status = 'done' WHERE id = ?").run(other.id);
    expect(cards.nextApproved()).toBeNull();
    expect(cards.get(blocked.id)?.status).toBe('approved');
    finishCard(db, a.id);
    expect(cards.nextApproved()?.id).toBe(blocked.id);
  });
});
