import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCardStore, type Card } from '../src/approvals/cardStore.js';
import { clearGitCache, type GitSnapshot } from '../src/dashboard/branchGit.js';
import type { BranchGit } from '../src/dashboard/branchStage.js';
import {
  buildDelivery, deliveryHeadline, deliveryStats, headlineText, median, mergedBranch, periodStart, type Period,
} from '../src/dashboard/delivery.js';
import { parseNumstatLog, readDeliveryGit, type DeliveryGit } from '../src/dashboard/deliveryGit.js';
import { defaultExec } from '../src/dashboard/releases.js';
import type { ModuleDef } from '../src/modules.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { HubConfig } from '../src/types.js';

afterEach(() => clearGitCache());

const H = 3_600_000;
/** 18:00 local time: 'today' holds the last 18 hours whatever the machine's time zone. */
const NOW = new Date(2026, 10, 25, 18, 0, 0);
const MODS: ModuleDef[] = [
  { id: 'invoices', name: 'Invoices', frontendPaths: [], backendPaths: [], docsPaths: [] },
  { id: 'logs', name: 'Logs', frontendPaths: [], backendPaths: [], docsPaths: [] },
];
const ago = (hours: number): string => new Date(NOW.getTime() - hours * H).toISOString();

/**
 * main, hub/integration and five card branches, each step dated `hoursAgo` before NOW:
 * A merged 215 h ago (main moved there 192 h ago); B (2 commits, +5/−1) merged by the worker 48 h ago; C merged by the
 * session 26 h ago; main fast-forwarded to C 20 h ago; D merged 2 h ago (not on main); E never merged.
 */
function fixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-'));
  const git = (hoursAgo: number, ...args: string[]): string => {
    const date = `${Math.floor((NOW.getTime() - hoursAgo * H) / 1000)} +0000`;
    return execFileSync('git', args, {
      cwd: dir, encoding: 'utf8',
      env: {
        ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x',
      },
    }).trim();
  };
  const commit = (h: number, file: string, lines: string[], msg: string): string => {
    writeFileSync(path.join(dir, file), lines.map((l) => `${l}\n`).join(''));
    git(h, 'add', file);
    git(h, 'commit', '-q', '-m', msg);
    return git(h, 'rev-parse', 'HEAD');
  };
  const cut = (h: number, b: string) => git(h, 'checkout', '-q', '-b', b, 'hub/integration');
  const merge = (h: number, b: string, msg = `Merge ${b}`): string => {
    git(h, 'checkout', '-q', 'hub/integration');
    git(h, 'merge', '-q', '--no-ff', '-m', msg, b);
    return git(h, 'rev-parse', 'HEAD');
  };
  git(240, 'init', '-q', '-b', 'main');
  git(240, 'config', 'core.logAllRefUpdates', 'true');
  commit(240, 'a.txt', ['x', 'y', 'z'], 'init');
  git(240, 'branch', 'hub/integration');
  cut(216, 'hub/aaaaaaaa-a'); commit(216, 'a2.txt', ['1', '2'], 'a');
  const mA = merge(215, 'hub/aaaaaaaa-a');
  git(192, 'update-ref', '-m', 'fast-forward', 'refs/heads/main', mA);
  cut(49, 'hub/bbbbbbbb-b'); commit(49, 'b.txt', ['1', '2', '3', '4'], 'b1'); commit(48.5, 'b.txt', ['1', '2', '3', 'X'], 'b2');
  const mB = merge(48, 'hub/bbbbbbbb-b');
  cut(27, 'hub/cccccccc-c'); commit(27, 'c.txt', ['1'], 'c');
  const mC = merge(26, 'hub/cccccccc-c', "Merge branch 'hub/cccccccc-c' into hub/integration");
  git(20, 'update-ref', '-m', 'fast-forward', 'refs/heads/main', mC);
  cut(3, 'hub/dddddddd-d'); commit(3, 'd.txt', ['1'], 'd');
  const mD = merge(2, 'hub/dddddddd-d');
  cut(1, 'hub/eeeeeeee-e'); commit(1, 'e.txt', ['1'], 'e');
  git(1, 'checkout', '-q', 'hub/integration');
  const tip = (b: string) => git(0, 'rev-parse', b);
  return { dir, mA, mB, mC, mD, tip };
}

const snapOf = (repo: string, main: string, head: string): GitSnapshot => ({
  shared: new Map(), local: new Map(), source: 'origin', repo, integrationRef: 'refs/heads/hub/integration', mainRef: 'refs/heads/main',
  integration: { head, main, ahead: null, behind: null }, checkedAt: '',
});

const RESULT = {
  integrated: (b: string) => `branch ${b} · checks passed · 1 file changed · integrated`,
  session: (b: string) => `branch ${b} · checks passed · 1 file changed · not integrated (conflicts with hub/integration) · merged by session`,
  conflict: (b: string) => `branch ${b} · checks passed · 1 file changed · not integrated (conflicts with hub/integration)`,
  checks: (b: string) => `branch ${b} · checks failed: backend-tests (1 failed: invoices › 404) · 1 file changed · not integrated (checks failed)`,
};

/** Cards A–F: approved `decided` hours ago, finished `finished` hours ago (A is outside 7 days). */
function cardsFixture() {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const make = (title: string, branch: string, moduleId: string, result: string, decided: number, finished: number): Card => {
    const c = cards.createTask({ title, detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId });
    cards.markRunning(c.id, trace.createRun('worker', `card ${c.id}`), branch);
    cards.finish(c.id, 'done', result);
    db.prepare('UPDATE approvals SET decided_at = ?, started_at = ?, finished_at = ? WHERE id = ?')
      .run(ago(decided), ago(decided), ago(finished), c.id);
    return cards.get(c.id) as Card;
  };
  const list = [
    make('A', 'hub/aaaaaaaa-a', 'invoices', RESULT.integrated('hub/aaaaaaaa-a'), 220, 215.5),
    make('B', 'hub/bbbbbbbb-b', 'invoices', RESULT.integrated('hub/bbbbbbbb-b'), 50, 48),
    make('C', 'hub/cccccccc-c', 'invoices', RESULT.session('hub/cccccccc-c'), 30, 27),
    make('D', 'hub/dddddddd-d', 'logs', RESULT.integrated('hub/dddddddd-d'), 4, 2),
    make('E', 'hub/eeeeeeee-e', 'logs', RESULT.conflict('hub/eeeeeeee-e'), 2, 1),
    make('F', 'hub/ffffffff-f', 'invoices', RESULT.checks('hub/ffffffff-f'), 5, 4),
  ];
  return { cards, list };
}

/** Git facts per branch as the Branches snapshot would give them. */
function gitOfFixture(tip: (b: string) => string) {
  const g = (b: string, inIntegration: boolean, onMain: boolean): BranchGit => ({
    sha: tip(b), committedAt: null, ahead: inIntegration ? 0 : 1, inIntegration, onMain,
  });
  const map = new Map<string, BranchGit>([
    ['hub/aaaaaaaa-a', g('hub/aaaaaaaa-a', true, true)], ['hub/bbbbbbbb-b', g('hub/bbbbbbbb-b', true, true)],
    ['hub/cccccccc-c', g('hub/cccccccc-c', true, true)], ['hub/dddddddd-d', g('hub/dddddddd-d', true, false)],
    ['hub/eeeeeeee-e', g('hub/eeeeeeee-e', false, false)],
  ]);
  return (c: Card): BranchGit | null => (c.branch ? map.get(c.branch) ?? null : null);
}

describe('delivery stats from a real repo with merge commits and fake cards', () => {
  let shared: { repo: ReturnType<typeof fixtureRepo>; git: DeliveryGit } | null = null;
  async function load() {
    if (shared) return shared;
    const repo = fixtureRepo();
    const git = await readDeliveryGit(defaultExec, snapOf(repo.dir, repo.mC, repo.mD), 0);
    shared = { repo, git };
    return shared;
  }
  const stats = async (period: Period) => {
    const { repo, git } = await load();
    const { list } = cardsFixture();
    return deliveryStats({ period, now: NOW, cards: list, gitOf: gitOfFixture(repo.tip), modules: MODS, git, aheadFallback: null });
  };

  it('reads the chain, line counts, main moves (with commits each) and integration ahead of main', async () => {
    const { repo, git } = await load();
    expect(git.chain[0]?.sha).toBe(repo.mD);
    expect(git.moves.map((m) => [m.sha, m.commits])).toEqual([[repo.mA, 1], [repo.mC, 3]]);
    expect(git.ahead).toEqual({ commits: 2, oldestAt: Math.floor((NOW.getTime() - 3 * H) / 1000) });
  }, 30_000);

  it('7 days: commits and lines, merges by worker and session, open MRs, main moves, funnel and lead times', async () => {
    const s = await stats('7d');
    expect(s.from).toBe(ago(168));
    expect(s.commits.integration).toEqual({ count: 4, added: 7, removed: 1 });
    expect(s.commits.main).toEqual({ count: 3, added: 6, removed: 1 });
    expect(s.merges).toMatchObject({ count: 3, byWorker: 2, bySession: 1, conflicts: 2, checksFailed: 1 });
    expect(s.merges.byModule).toEqual([{ id: 'invoices', name: 'Invoices', count: 2 }, { id: 'logs', name: 'Logs', count: 1 }]);
    expect(s.topModules.byCommits).toEqual([{ id: 'invoices', name: 'Invoices', count: 3 }, { id: 'logs', name: 'Logs', count: 1 }]);
    expect(s.open.count).toBe(2);
    expect(s.open.rows.map((r) => [r.title, r.ageMs])).toEqual([['F', 4 * H], ['E', 1 * H]]);
    expect(s.open.oldestAgeMs).toBe(4 * H);
    expect(s.mainMoves).toMatchObject({ count: 1, commits: 3 });
    expect(s.ahead).toEqual({ commits: 2, oldestAt: ago(3) });
    expect(s.funnel).toEqual({
      approved: 5, done: 5, integrated: 3, onMain: 2, leadApprovedToIntegratedMs: 2 * H, leadIntegratedToMainMs: 17 * H,
    });
    expect(s.daily.reduce((n, d) => n + d.commits, 0)).toBe(4);
    expect(s.daily.reduce((n, d) => n + d.merges, 0)).toBe(3);
    expect(s.daily.reduce((n, d) => n + d.mainMoves, 0)).toBe(1);
    expect(s.daily.at(-1)?.day).toMatch(/^2026-11-25$/);
  }, 30_000);

  it('period boundaries: today, 24 h, 30 days and all', async () => {
    const today = await stats('today');
    expect(today.from).toBe(new Date(2026, 10, 25).toISOString());
    expect([today.commits.integration.count, today.merges.count, today.mainMoves.count, today.funnel.approved]).toEqual([1, 1, 0, 3]);
    expect(today.daily).toHaveLength(1);
    const day = await stats('24h');
    expect([day.commits.integration.count, day.merges.count, day.mainMoves.count, day.mainMoves.commits]).toEqual([1, 1, 1, 3]);
    const month = await stats('30d');
    expect([month.commits.integration.count, month.merges.count, month.mainMoves.count]).toEqual([6, 4, 2]);
    const all = await stats('all');
    expect(all.from).toBeNull();
    expect([all.commits.integration.count, all.merges.count, all.mainMoves.count]).toEqual([6, 4, 2]);
    expect(all.daily[0]?.day).toBe('2026-11-15');
    // open MRs are the current state, whatever the period
    expect([today.open.count, all.open.count]).toEqual([2, 2]);
  }, 30_000);

  it('buildDelivery reads the observed clone\'s local origin and serves the headline', async () => {
    const { repo } = await load();
    const observed = mkdtempSync(path.join(tmpdir(), 'observed-'));
    execFileSync('git', ['clone', '-q', repo.dir, observed]);
    const { cards } = cardsFixture();
    const d = { config: { observedRepoPath: observed, observedBranch: 'main' } as HubConfig, cards, modules: MODS };
    const p = await buildDelivery(d, NOW, '7d');
    expect(p.git).toMatchObject({ ok: true, source: 'origin' });
    expect(p.commits.integration.count).toBe(4);
    expect(p.merges).toMatchObject({ count: 3, byWorker: 2, bySession: 1 });
    expect(p.open.count).toBe(2);
    expect(p.ahead.commits).toBe(2);
    expect(await deliveryHeadline(d, NOW, '7d')).toEqual({ commits: 4, merges: 3, openMrs: 2, aheadOfMain: 2 });
  }, 30_000);
});

describe('delivery helpers', () => {
  it('without git: card figures only, ahead from the snapshot, and a null headline', async () => {
    const { list, cards } = cardsFixture();
    const s = deliveryStats({ period: '7d', now: NOW, cards: list, gitOf: () => null, modules: MODS, git: null, aheadFallback: 4 });
    expect(s.commits.integration.count).toBe(0);
    expect(s.merges).toMatchObject({ count: 3, byWorker: 2, bySession: 1 }); // from the results, at their finish times
    expect(s.ahead).toEqual({ commits: 4, oldestAt: null });
    const d = { config: { observedRepoPath: mkdtempSync(path.join(tmpdir(), 'nogit-')), observedBranch: 'main' } as HubConfig, cards, modules: MODS };
    expect(await deliveryHeadline({ ...d, exec: async () => { throw new Error('no git'); } }, NOW, 'today')).toBeNull();
  });

  it('periodStart, median, mergedBranch and the numstat parser', () => {
    expect(periodStart('today', NOW)).toBe(new Date(2026, 10, 25).getTime());
    expect(periodStart('7d', NOW)).toBe(NOW.getTime() - 168 * H);
    expect(periodStart('30d', NOW)).toBe(NOW.getTime() - 720 * H);
    expect(periodStart('all', NOW)).toBeNull();
    expect([median([]), median([3, 1, 2]), median([4, 1, 2, 3])]).toEqual([null, 2, 2.5]);
    expect(mergedBranch('Merge hub/abc-x')).toBe('hub/abc-x');
    expect(mergedBranch("Merge branch 'hub/abc-x' into hub/integration")).toBe('hub/abc-x');
    expect(mergedBranch("Merge remote-tracking branch 'origin/hub/integration'")).toBeNull();
    expect(mergedBranch('Merge branch main')).toBeNull();
    const sha = 'a'.repeat(40);
    expect(parseNumstatLog(`\x1e${sha}\x1f\x1f100\x1finit\n\n3\t1\ta.txt\n-\t-\tlogo.png\n`))
      .toEqual([{ sha, parents: [], at: 100, subject: 'init', added: 3, removed: 1 }]);
  });

  it('headlineText names every figure and says when git is unavailable', () => {
    expect(headlineText('today', { commits: 1, merges: 2, openMrs: 1, aheadOfMain: 3 }))
      .toBe('Delivery today: 1 commit · 2 merges · 1 open MR · integration 3 ahead of main');
    expect(headlineText('(24 h)', { commits: 0, merges: 0, openMrs: 0, aheadOfMain: null }))
      .toBe('Delivery (24 h): 0 commits · 0 merges · 0 open MRs · integration vs main unknown');
    expect(headlineText('today', null)).toBe('Delivery today: unknown (git unavailable)');
  });
});
