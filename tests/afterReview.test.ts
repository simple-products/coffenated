import { describe, expect, it, vi } from 'vitest';
import { afterReview } from '../src/approvals/afterReview.js';
import { createCardStore, createNotificationStore, MAX_OPEN_CARDS } from '../src/approvals/cardStore.js';
import type { Exec } from '../src/exec.js';
import type { HubConfig } from '../src/types.js';
import { createRedactor } from '../src/redact.js';
import type { ReviewOutcome } from '../src/reporter/run.js';
import { createReviewStore, type Severity } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier, type Notifier } from '../src/telegram/notifier.js';

function setup() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const cards = createCardStore(db, r);
  const runId = trace.createRun('full', 't');
  const notifier = {
    cardOpened: vi.fn(async () => undefined), workerResult: vi.fn(async () => undefined),
    runFailed: vi.fn(async () => undefined), paused: vi.fn(async () => undefined),
    dailySummary: vi.fn(async () => undefined),
    supervisorAlert: vi.fn(async () => undefined), supervisorResolved: vi.fn(async () => undefined),
    supervisorFixFailed: vi.fn(async () => undefined),
    supervisorAi: vi.fn(async () => undefined),
  } satisfies Notifier;
  const raise = (fp: string, severity: Severity, agent = 'security') => review.upsertFinding({
    runId, moduleId: 'billing', severity, title: `t ${fp}`, detail: 'd', agent, fingerprint: fp,
  });
  return { db, review, cards, notifier, raise, runId, d: { review, cards, notifier } };
}

const ok: ReviewOutcome = { runId: 'r1', status: 'ok', summary: 'fine' };

describe('afterReview', () => {
  it('opens cards for critical/high findings and auto-approves medium ones (no ping), except product-owner', async () => {
    const s = setup();
    s.raise('h1', 'high');
    s.raise('h2', 'high');
    s.raise('m1', 'medium');
    s.raise('po', 'critical', 'product-owner');
    const first = await afterReview(s.d, ok, null);
    expect(first.created).toHaveLength(3);
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(2);
    expect(s.cards.list().map((c) => [c.fingerprint, c.status]).sort()).toEqual([['h1', 'open'], ['h2', 'open'], ['m1', 'approved']]);

    const again = await afterReview(s.d, ok, null);
    expect(again.created).toHaveLength(0);
    expect(again.promoted).toHaveLength(0);
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(2);
  });

  it('obsoletes the card of a resolved finding', async () => {
    const s = setup();
    s.raise('h1', 'high');
    await afterReview(s.d, ok, null);
    s.db.prepare("UPDATE findings SET status = 'resolved' WHERE fingerprint = 'h1'").run();
    const res = await afterReview(s.d, ok, null);
    expect(res.obsoleted.map((c) => c.fingerprint)).toEqual(['h1']);
    expect(s.cards.list()[0]?.status).toBe('obsolete');
  });

  it('promotes queued cards into slots freed by obsoleted ones and notifies them', async () => {
    const s = setup();
    for (let i = 0; i < MAX_OPEN_CARDS + 1; i++) s.raise(`f${i}`, 'high');
    await afterReview(s.d, ok, null);
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(MAX_OPEN_CARDS);
    const open = s.cards.list({ statuses: ['open'] })[0]!;
    s.db.prepare("UPDATE findings SET status = 'resolved' WHERE fingerprint = ?").run(open.fingerprint);
    const res = await afterReview(s.d, ok, null);
    expect(res.promoted).toHaveLength(1);
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(MAX_OPEN_CARDS + 1);
  });

  it('a finding that flip-flops (card obsolete, then a new card) is announced on Telegram once', async () => {
    const s = setup();
    const sent: string[] = [];
    const client = { sendMessage: async (t: string) => { sent.push(t); return 1; } } as unknown as TelegramClient;
    const notifier = createNotifier(client, createNotificationStore(s.db), () => undefined);
    const d = { review: s.review, cards: s.cards, notifier };
    s.raise('h1', 'high');
    const first = await afterReview(d, ok, null);
    s.db.prepare("UPDATE findings SET status = 'resolved' WHERE fingerprint = 'h1'").run();
    await afterReview(d, ok, null);
    s.db.prepare("UPDATE findings SET status = 'open' WHERE fingerprint = 'h1'").run();
    const again = await afterReview(d, ok, null);
    expect(again.created).toHaveLength(1);
    expect(again.created[0]?.id).not.toBe(first.created[0]?.id);
    expect(s.cards.list({ statuses: ['open'] }).map((c) => c.id)).toEqual([again.created[0]?.id]);
    expect(sent).toHaveLength(1);
  });

  it('a freed slot goes to the older queued card, not to a brand-new finding', async () => {
    const s = setup();
    for (let i = 0; i < MAX_OPEN_CARDS + 1; i++) s.raise(`f${i}`, 'high');
    await afterReview(s.d, ok, null);
    const queued = s.cards.list({ statuses: ['queued'] });
    expect(queued).toHaveLength(1);
    const open = s.cards.list({ statuses: ['open'] })[0]!;
    s.db.prepare("UPDATE findings SET status = 'resolved' WHERE fingerprint = ?").run(open.fingerprint);
    s.raise('brand-new', 'critical');
    const res = await afterReview(s.d, ok, null);
    expect(s.cards.get(queued[0]!.id)?.status).toBe('open');
    expect(res.created.map((c) => [c.fingerprint, c.status])).toEqual([['brand-new', 'queued']]);
    expect(s.cards.list({ statuses: ['open'] })).toHaveLength(MAX_OPEN_CARDS);
  });

  it('a failed outcome calls runFailed once; paused calls paused with the stored time', async () => {
    const s = setup();
    await afterReview(s.d, { runId: 'r9', status: 'failed', summary: 'boom' }, null);
    expect(s.notifier.runFailed).toHaveBeenCalledTimes(1);
    expect(s.notifier.runFailed).toHaveBeenCalledWith('r9', 'boom');
    await afterReview(s.d, { runId: 'r10', status: 'paused', summary: 'p' }, 1234);
    expect(s.notifier.paused).toHaveBeenCalledWith(1234);
    await afterReview(s.d, { runId: 'r11', status: 'paused', summary: 'p' }, null);
    expect(s.notifier.paused).toHaveBeenCalledTimes(1);
    expect(s.notifier.runFailed).toHaveBeenCalledTimes(1);
  });
});

describe('afterReview release proposal', () => {
  const proposeDeps = () => ({
    config: { observedRepoPath: '/r', observedBranch: 'main', release: { minDaysBetween: 7 } } as HubConfig,
    exec: okExec, now: () => Date.parse('2026-10-30T12:00:00Z'),
  });
  const sha = 'b'.repeat(40);
  const okExec: Exec = async (_c, args) => {
    const a = args.slice(4);
    const out = a[0] === 'for-each-ref' ? '' : a[0] === 'log' ? `${'1'.repeat(40)}\x1ffeat: a\x1f\x1e` : `${sha}\n`;
    return { code: 0, stdout: out, stderr: '', timedOut: false };
  };

  it('proposes after ok and partial reviews only, when release deps are set', async () => {
    const s = setup();
    const withRelease = { ...s.d, release: proposeDeps() };
    const none = await afterReview(s.d, ok, null);
    expect(none.release).toBeNull();
    const failed = await afterReview(withRelease, { runId: 'r', status: 'failed', summary: 'x' }, null);
    expect(failed.release).toBeNull();
    const res = await afterReview(withRelease, { runId: 'r', status: 'partial', summary: 'x' }, null);
    expect(res.release && 'created' in res.release).toBe(true);
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(1);
  });

  it('catches a throwing proposal and still creates finding cards', async () => {
    const s = setup();
    s.raise('h1', 'high');
    const boom: Exec = async () => { throw new Error('git exploded'); };
    const res = await afterReview({ ...s.d, release: { ...proposeDeps(), exec: boom } }, ok, null);
    expect(res.release).toEqual({ skipped: 'error: git exploded' });
    expect(res.created).toHaveLength(1);
  });
});
