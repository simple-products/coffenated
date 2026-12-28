import { describe, expect, it, vi } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import type { Exec } from '../src/exec.js';
import { proposeRelease } from '../src/release/propose.js';
import { createRedactor } from '../src/redact.js';
import { openDatabase } from '../src/store/traceStore.js';
import type { Notifier } from '../src/telegram/notifier.js';
import type { HubConfig } from '../src/types.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-30T12:00:00Z');
const SHA = 'abc1234' + 'f'.repeat(33);
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false });
const rec = (n: number, s: string) => `${String(n % 10).repeat(40)}\x1f${s}\x1f\x1e`;

function setup(opts: { tag?: string | null; tagDate?: string; commits?: string[] } = {}) {
  const tag = opts.tag === undefined ? 'v0.1.1' : opts.tag;
  const commits = opts.commits ?? ['feat: a', 'feat: b', 'fix: c'];
  const exec: Exec = async (_c, args) => {
    const a = args.slice(4);
    if (a[0] === 'for-each-ref') return ok(tag ? `${tag}\x1f${opts.tagDate ?? '2026-10-01T00:00:00+00:00'}\n` : '');
    if (a[0] === 'log') return ok(commits.map((s, i) => rec(i + 1, s)).join('\n'));
    return ok(`${SHA}\n`);
  };
  const db = openDatabase(':memory:');
  const cards = createCardStore(db, createRedactor([]));
  const notifier = {
    cardOpened: vi.fn(async () => undefined), workerResult: vi.fn(async () => undefined),
    runFailed: vi.fn(async () => undefined), paused: vi.fn(async () => undefined),
    dailySummary: vi.fn(async () => undefined),
    supervisorAlert: vi.fn(async () => undefined), supervisorResolved: vi.fn(async () => undefined),
    supervisorFixFailed: vi.fn(async () => undefined),
    supervisorAi: vi.fn(async () => undefined),
  } satisfies Notifier;
  const config = { observedRepoPath: '/repo', observedBranch: 'main', release: { minDaysBetween: 7 } } as HubConfig;
  return { db, cards, notifier, d: { config, exec, cards, notifier, now: () => NOW } };
}

describe('proposeRelease', () => {
  it('creates a card with title, summary line, section, and notifies once', async () => {
    const s = setup();
    const r = await proposeRelease(s.d);
    if (!('created' in r)) throw new Error(JSON.stringify(r));
    expect(r.created.title).toBe('Release v0.2.0');
    expect(r.created.release).toEqual({ version: '0.2.0', target: SHA });
    const lines = r.created.detail.split('\n');
    expect(lines[0]).toBe('2 features, 1 fix since v0.1.1 (target abc1234).');
    expect(lines[1]).toBe('');
    expect(r.created.detail).toContain('## [0.2.0] - 2026-10-30');
    expect(s.notifier.cardOpened).toHaveBeenCalledTimes(1);
  });

  it('says "since the start" without a previous tag and cuts the section to 60 lines', async () => {
    const many = Array.from({ length: 80 }, (_, i) => `feat: f${i}`);
    const s = setup({ tag: null, commits: many });
    const r = await proposeRelease(s.d);
    if (!('created' in r)) throw new Error(JSON.stringify(r));
    expect(r.created.release?.version).toBe('0.1.0');
    expect(r.created.detail.split('\n')[0]).toBe('80 features since the start (target abc1234).');
    const body = r.created.detail.split('\n').slice(2);
    expect(body).toHaveLength(61);
    expect(body.at(-1)).toMatch(/^… \(\d+ more\)$/);
  });

  it('skips when nothing is releasable', async () => {
    const s = setup({ commits: ['docs: x'] });
    expect(await proposeRelease(s.d)).toEqual({ skipped: 'no releasable commits' });
  });

  it('skips while a release card is active, even with force', async () => {
    const s = setup();
    const first = s.cards.createRelease({ version: '0.2.0', target: SHA, title: 't', detail: 'd' })!;
    expect(await proposeRelease(s.d)).toEqual({ skipped: `release card active: ${first.id}` });
    expect(await proposeRelease(s.d, { force: true })).toEqual({ skipped: `release card active: ${first.id}` });
  });

  it('skips when the last tag is younger than minDaysBetween, force bypasses', async () => {
    const s = setup({ tagDate: new Date(NOW - 2 * DAY - 1000).toISOString() });
    expect(await proposeRelease(s.d)).toEqual({ skipped: 'last release 2 d ago (< 7)' });
    expect('created' in (await proposeRelease(s.d, { force: true }))).toBe(true);
  });

  it('uses the latest done release card when it is newer than the tag', async () => {
    const s = setup();
    const c = s.cards.createRelease({ version: '0.2.0', target: SHA, title: 't', detail: 'd' })!;
    s.db.prepare("UPDATE approvals SET status = 'done', decided_at = ? WHERE id = ?")
      .run(new Date(NOW - 3 * DAY).toISOString(), c.id);
    expect(await proposeRelease(s.d)).toEqual({ skipped: 'last release 3 d ago (< 7)' });
  });

  it.each([['rejected', 10, false], ['failed', 10, false], ['rejected', 1, true]] as const)(
    'retries the same version+target after a %s card (%i d ago, force=%s): old card goes obsolete',
    async (status, ageDays, force) => {
      const s = setup();
      const old = s.cards.createRelease({ version: '0.2.0', target: SHA, title: 't', detail: 'd' })!;
      s.db.prepare('UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?')
        .run(status, new Date(NOW - ageDays * DAY).toISOString(), old.id);
      const r = await proposeRelease(s.d, { force });
      if (!('created' in r)) throw new Error(JSON.stringify(r));
      expect(r.created.id).not.toBe(old.id);
      expect(s.cards.get(old.id)?.status).toBe('obsolete');
    },
  );

  it('skips as already released when a done card has the same version+target', async () => {
    const s = setup();
    const old = s.cards.createRelease({ version: '0.2.0', target: SHA, title: 't', detail: 'd' })!;
    s.db.prepare("UPDATE approvals SET status = 'done', decided_at = ? WHERE id = ?")
      .run(new Date(NOW - 30 * DAY).toISOString(), old.id);
    expect(await proposeRelease(s.d)).toEqual({ skipped: `already released: ${old.id}` });
    expect(await proposeRelease(s.d, { force: true })).toEqual({ skipped: `already released: ${old.id}` });
  });

  it('skips after a recent rejection, force bypasses', async () => {
    const s = setup();
    // An older target: the same version+target is unique per card, so a rejected card for an earlier head.
    const c = s.cards.createRelease({ version: '0.2.0', target: '1'.repeat(40), title: 't', detail: 'd' })!;
    s.db.prepare("UPDATE approvals SET status = 'rejected', decided_at = ? WHERE id = ?")
      .run(new Date(NOW - 1 * DAY).toISOString(), c.id);
    expect(await proposeRelease(s.d)).toEqual({ skipped: 'rejected 1 d ago (< 7)' });
    expect('created' in (await proposeRelease(s.d, { force: true }))).toBe(true);
  });

  it('skips after a recent failed release card, force bypasses', async () => {
    const s = setup();
    const c = s.cards.createRelease({ version: '0.2.0', target: '1'.repeat(40), title: 't', detail: 'd' })!;
    s.db.prepare("UPDATE approvals SET status = 'failed', decided_at = ? WHERE id = ?")
      .run(new Date(NOW - 2 * DAY).toISOString(), c.id);
    expect(await proposeRelease(s.d)).toEqual({ skipped: 'failed 2 d ago (< 7)' });
    const forced = await proposeRelease(s.d, { force: true });
    if (!('created' in forced)) throw new Error(JSON.stringify(forced));
    expect(forced.created.release?.version).toBe('0.2.0');
  });
});
