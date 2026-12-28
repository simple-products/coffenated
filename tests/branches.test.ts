import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { clearGitCache, gitSnapshot, readGitSnapshot } from '../src/dashboard/branchGit.js';
import { buildBranches } from '../src/dashboard/branches.js';
import type { PayloadDeps } from '../src/dashboard/payloads.js';
import type { ExecFileFn } from '../src/dashboard/releases.js';
import type { ModuleDef } from '../src/modules.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { INTEGRATION_STATUS_KEY } from '../src/workers/integration.js';
import type { HubConfig } from '../src/types.js';

const NOW = new Date('2026-11-25T12:00:00.000Z');
const MODS: ModuleDef[] = [{ id: 'invoices', name: 'Invoices', frontendPaths: [], backendPaths: [], docsPaths: [] }];
const sha = (c: string) => c.repeat(40);
const OBSERVED = '/hub/data/observed';

/** What the fake answers for `git log --first-parent` (the graph's integration chain); empty by default. */
let graphLog = '';
/** refs → [sha, ahead-behind vs integration, ahead-behind vs main]; a fake git answering the three calls branchGit makes. */
type Refs = Record<string, [string, string, string]>;
function fakeGit(repos: Record<string, Refs>, origin: string | null, calls: string[][] = []): ExecFileFn {
  return async (_cmd, args, { cwd }) => {
    const a = args.slice(args.indexOf('core.fsmonitor=false') + 1);
    calls.push([cwd, ...a]);
    if (a[0] === 'config') return { stdout: origin ? `${origin}\n` : '' };
    if (a[0] === 'log') return { stdout: a.includes('--first-parent') ? graphLog : '' };
    const refs = repos[cwd];
    if (!refs) throw new Error(`not a repo: ${cwd}`);
    const fmt = a[1] ?? '';
    const patterns = a.slice(2);
    const lines = Object.entries(refs).filter(([ref]) => patterns.some((p) => ref === p || ref.startsWith(`${p}/`)))
      .map(([ref, [s, int, main]]) => (fmt.includes('ahead-behind')
        ? `${ref}\t${fmt.includes('%(ahead-behind:refs') ? [int, main].join('\t') : '-\t-'}`
        : `${ref}\t${s}\t2026-11-25T10:00:00+07:00`));
    return { stdout: `${lines.join('\n')}\n` };
  };
}

function setup(exec: ExecFileFn) {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const deps: PayloadDeps = {
    config: { observedRepoPath: OBSERVED, observedBranch: 'main' } as HubConfig,
    review: createReviewStore(db, r), ops: createOpsReads(db), trace, modules: MODS, cards, exec,
  };
  const task = (title: string, moduleId = 'invoices') =>
    cards.createTask({ title, detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId });
  /** A card run to the end: `result`, status, finished `hoursAgo` hours before NOW. */
  const finished = (title: string, branch: string, status: 'done' | 'failed', result: string, hoursAgo = 1, reply?: string) => {
    const c = task(title);
    const runId = trace.createRun('worker', `card ${c.id}`);
    cards.markRunning(c.id, runId, branch);
    if (reply) trace.addMessage({ runId, fromAgent: 'fixer', toAgent: 'reporter', body: reply, parentId: null });
    cards.finish(c.id, status, result);
    const at = new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
    db.prepare('UPDATE approvals SET started_at = ?, finished_at = ? WHERE id = ?')
      .run(new Date(Date.parse(at) - 600_000).toISOString(), at, c.id);
    return c;
  };
  return { db, deps, cards, trace, task, finished };
}

afterEach(() => clearGitCache());

describe('buildBranches', () => {
  it('stages every kind of card, counts stages and failures, and uses git to show hand merges and main', async () => {
    const origin = mkdtempSync(path.join(tmpdir(), 'origin-'));
    const s = setup(async () => ({ stdout: '' }));
    const queued = s.task('Queued one');
    const onMain = s.finished('On main', 'hub/aaaaaaaa-on-main', 'done', 'branch hub/aaaaaaaa-on-main · checks passed · 2 files changed · integrated', 5);
    const waiting = s.finished('Waiting', 'hub/bbbbbbbb-waiting', 'done', 'branch hub/bbbbbbbb-waiting · checks passed · 1 file changed · integrated', 4);
    const hand = s.finished('Hand merged', 'hub/cccccccc-hand', 'done',
      'branch hub/cccccccc-hand · checks passed · 1 file changed · not integrated (conflicts with hub/integration)', 3);
    const checks = s.finished('Checks', 'hub/dddddddd-checks', 'done',
      'branch hub/dddddddd-checks · checks failed: backend-tests (1 failed: invoices › 404) · 1 file changed · not integrated (checks failed)', 2);
    const none = s.finished('Nothing', 'hub/eeeeeeee-nothing', 'failed', 'no changes', 1, 'I stopped: the card needs a design decision.');
    const refs: Refs = {
      'refs/heads/main': [sha('1'), '0 0', '0 0'],
      'refs/heads/hub/integration': [sha('2'), '0 0', '3 0'],
      'refs/heads/hub/aaaaaaaa-on-main': [sha('a'), '0 5', '0 2'],
      'refs/heads/hub/bbbbbbbb-waiting': [sha('b'), '0 2', '1 4'],
      'refs/heads/hub/cccccccc-hand': [sha('c'), '0 1', '1 4'],
      'refs/heads/hub/dddddddd-checks': [sha('d'), '1 3', '1 6'],
      'refs/heads/hub/eeeeeeee-nothing': [sha('e'), '0 9', '0 9'],
    };
    s.deps.exec = fakeGit({ [OBSERVED]: {}, [origin]: refs }, origin);
    s.trace.setState(INTEGRATION_STATUS_KEY, JSON.stringify({
      head: sha('2'), merged: 7, sinceCheck: 2, blocked: null, conflicts: ['hub/cccccccc-hand'],
      lastCheck: { sha: sha('2'), at: '2026-11-25T09:00:00Z', line: 'checks passed' },
    }));
    const p = await buildBranches(s.deps, NOW, 168);
    const byId = new Map(p.rows.map((r) => [r.id, r]));
    expect(byId.get(queued.id)?.stage).toBe('queued');
    expect(byId.get(onMain.id)).toMatchObject({ stage: 'main', mergedBy: 'worker' });
    expect(byId.get(waiting.id)).toMatchObject({ stage: 'integrated', git: { inIntegration: true, onMain: false } });
    expect(byId.get(hand.id)).toMatchObject({ stage: 'integrated', mergedBy: 'git' });
    expect(byId.get(checks.id)).toMatchObject({ stage: 'failed', failedAt: 'checks', failure: { kind: 'checks', test: 'invoices › 404' }, lastMessage: null });
    expect(byId.get(none.id)).toMatchObject({
      stage: 'failed', failure: { kind: 'no-changes' }, lastMessage: { from: 'fixer', excerpt: 'I stopped: the card needs a design decision.' },
    });
    expect(p.counts.stages).toEqual({ queued: 1, running: 0, checks: 0, integrated: 2, main: 1, failed: 2 });
    expect(p.counts.failures).toMatchObject({ checks: 1, 'no-changes': 1, push: 0 });
    expect(p.integration).toMatchObject({ head: sha('2'), mainHead: sha('1'), aheadOfMain: 3, behindMain: 0, conflicts: ['hub/cccccccc-hand'] });
    expect(p.git).toEqual({ ok: true, source: 'origin', checkedAt: NOW.toISOString() });
    // newest activity first; the queued card (decided at creation, real clock) sorts by its own time
    const finishedOrder = p.rows.filter((r) => r.status !== 'approved').map((r) => r.title);
    expect(finishedOrder).toEqual(['Nothing', 'Checks', 'Hand merged', 'Waiting', 'On main']);
  });

  it('a running card is at checks once its local branch in the observed clone has a commit', async () => {
    const origin = mkdtempSync(path.join(tmpdir(), 'origin-'));
    const s = setup(async () => ({ stdout: '' }));
    const a = s.task('Agent working');
    const b = s.task('Checks running');
    s.cards.markRunning(a.id, s.trace.createRun('worker', `card ${a.id}`), 'hub/a-working');
    s.cards.markRunning(b.id, s.trace.createRun('worker', `card ${b.id}`), 'hub/b-checks');
    s.deps.exec = fakeGit({
      [OBSERVED]: {
        'refs/remotes/origin/hub/integration': [sha('2'), '0 0', '0 0'], 'refs/remotes/origin/main': [sha('1'), '0 0', '0 0'],
        'refs/heads/hub/a-working': [sha('3'), '0 0', '0 0'], 'refs/heads/hub/b-checks': [sha('4'), '1 0', '1 0'],
      },
      [origin]: { 'refs/heads/main': [sha('1'), '0 0', '0 0'] },
    }, origin);
    const p = await buildBranches(s.deps, NOW, 168);
    expect(p.rows.map((r) => [r.title, r.stage])).toEqual(expect.arrayContaining([['Agent working', 'running'], ['Checks running', 'checks']]));
    expect(p.counts.stages.running + p.counts.stages.checks).toBe(2);
  });

  it('the window keeps queued and running cards, and finished ones newer than it; 0 keeps everything', async () => {
    const s = setup(async () => ({ stdout: '' }));
    s.finished('Old', 'hub/old', 'failed', 'no changes', 200);
    s.finished('Recent', 'hub/new', 'failed', 'no changes', 2);
    s.task('Queued');
    expect((await buildBranches(s.deps, NOW, 24)).rows.map((r) => r.title).sort()).toEqual(['Queued', 'Recent']);
    expect((await buildBranches(s.deps, NOW, 0)).rows).toHaveLength(3);
  });

  it('without git the stages come from the result text alone, and the payload says git is off', async () => {
    const s = setup(async () => { throw new Error('git missing'); });
    s.finished('Merged', 'hub/m', 'done', 'branch hub/m · checks passed · 1 file changed · integrated');
    const p = await buildBranches(s.deps, NOW, 168);
    expect(p.git).toEqual({ ok: false, source: null, checkedAt: null });
    expect(p.rows[0]).toMatchObject({ stage: 'integrated', git: null });
    expect(JSON.stringify(p)).not.toMatch(/NaN|undefined/);
  });

  it('leaves out Claude-session tasks without a hub branch and keeps the raw result', async () => {
    const s = setup(async () => ({ stdout: '' }));
    const c = s.cards.createTask({ title: 'Session work', detail: '', runner: 'claude', source: 'owner', status: 'approved' });
    s.cards.claim(c.id);
    s.cards.finishTask(c.id, 'done', 'main moved to abc', 'main');
    const r = s.finished('Pushed', 'hub/p', 'done', 'branch hub/p · checks passed · 1 file changed · not integrated (push of hub/integration failed: [rejected] (non-fast-forward))');
    const p = await buildBranches(s.deps, NOW, 0);
    expect(p.rows.map((x) => x.id)).toEqual([r.id]);
    expect(p.rows[0]?.result).toContain('[rejected]');
    expect(p.rows[0]?.failure?.kind).toBe('push');
  });
});

describe('graph in the payload', () => {
  it('is null without git, and lists unpushed card branches as lanes cut from the node current at their start', async () => {
    const origin = mkdtempSync(path.join(tmpdir(), 'origin-'));
    const s = setup(async () => { throw new Error('no git'); });
    const none = s.finished('Nothing', 'hub/nothing', 'failed', 'no changes', 1);
    expect((await buildBranches(s.deps, NOW, 168)).graph).toBeNull();
    clearGitCache();
    const at = (h: number) => Math.floor(NOW.getTime() / 1000) - h * 3600;
    graphLog = [[sha('3'), sha('2'), at(0.5)], [sha('2'), sha('1'), at(3)], [sha('1'), '', at(5)]]
      .map(([h, p, t]) => `${h}\x1f${p}\x1f${t}\x1fcommit\x1e`).join('\n');
    s.deps.exec = fakeGit({ [OBSERVED]: {}, [origin]: { 'refs/heads/main': [sha('1'), '0 0', '0 0'], 'refs/heads/hub/integration': [sha('3'), '0 0', '2 0'] } }, origin);
    const p = await buildBranches(s.deps, NOW, 168);
    graphLog = '';
    expect(p.graph?.chain.map((c) => c.sha)).toEqual([sha('1'), sha('2'), sha('3')]);
    // started 1 h 10 min ago: after node 2 (3 h ago), before node 3 (30 min ago)
    expect(p.graph?.lanes).toEqual([{ branch: 'hub/nothing', tip: '', forkIndex: 1, mergeIndex: null, mergedVia: null, commits: [], total: 0 }]);
    expect(p.rows.find((r) => r.id === none.id)?.stage).toBe('failed');
  });
});

describe('git snapshot', () => {
  it('observed-only (remote origin): local heads and origin/* refs are told apart', async () => {
    const exec = fakeGit({
      [OBSERVED]: {
        'refs/remotes/origin/hub/integration': [sha('2'), '0 0', '4 1'], 'refs/remotes/origin/main': [sha('1'), '0 0', '0 0'],
        'refs/remotes/origin/hub/x': [sha('a'), '0 1', '1 1'], 'refs/heads/hub/y': [sha('b'), '2 0', '2 0'],
      },
    }, null);
    const snap = await readGitSnapshot(exec, OBSERVED, 'main', NOW);
    expect(snap.source).toBe('observed');
    expect([...snap.shared.keys()]).toEqual(['hub/x']);
    expect([...snap.local.keys()]).toEqual(['hub/y']);
    expect(snap.local.get('hub/y')).toMatchObject({ ahead: 2, inIntegration: false });
    expect(snap.integration).toEqual({ head: sha('2'), main: sha('1'), ahead: 4, behind: 1 });
  });

  it('caches for 30 s: a second request inside the window runs no git', async () => {
    const calls: string[][] = [];
    const exec = fakeGit({ [OBSERVED]: { 'refs/remotes/origin/main': [sha('1'), '0 0', '0 0'] } }, null, calls);
    await gitSnapshot(OBSERVED, 'main', NOW, exec);
    const first = calls.length;
    await gitSnapshot(OBSERVED, 'main', new Date(NOW.getTime() + 29_000), exec);
    expect(calls.length).toBe(first);
    await gitSnapshot(OBSERVED, 'main', new Date(NOW.getTime() + 31_000), exec);
    expect(calls.length).toBeGreaterThan(first);
  });

  it('a hanging git answers null after the wait and does not start a second read', async () => {
    let started = 0;
    const exec: ExecFileFn = () => { started += 1; return new Promise(() => undefined); };
    const t0 = Date.now();
    const [a, b] = await Promise.all([gitSnapshot(OBSERVED, 'main', NOW, exec), gitSnapshot(OBSERVED, 'main', NOW, exec)]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(started).toBe(1);
    expect(Date.now() - t0).toBeLessThan(6_000);
  }, 10_000);
});
