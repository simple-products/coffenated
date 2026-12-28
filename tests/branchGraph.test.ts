import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitSnapshot } from '../src/dashboard/branchGit.js';
import { clearGitCache } from '../src/dashboard/branchGit.js';
import { branchGraph, buildGraph, parseLog, parseReflog, parseTags, readBranchGraph } from '../src/dashboard/branchGraph.js';
import { defaultExec } from '../src/dashboard/releases.js';

afterEach(() => clearGitCache());

/** A real repo: main, hub/integration with card merges (worker, by hand), an unmerged card, a docs commit, a tag. */
function fixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'graph-'));
  let t = 1_790_000_000;
  const git = (...args: string[]) => {
    t += 60;
    const date = `${t} +0000`;
    return execFileSync('git', args, {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
    }).trim();
  };
  const commit = (msg: string) => { git('commit', '--allow-empty', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  const a = commit('init');
  git('checkout', '-q', '-b', 'hub/integration');
  const cut = (b: string) => git('checkout', '-q', '-b', b, 'hub/integration');
  const merge = (b: string, msg = `Merge ${b}`) => { git('checkout', '-q', 'hub/integration'); git('merge', '-q', '--no-ff', '-m', msg, b); return git('rev-parse', 'HEAD'); };
  cut('hub/c1'); commit('c1');
  const m1 = merge('hub/c1');
  cut('hub/c2'); for (const k of [1, 2, 3, 4]) commit(`c2 ${k}`);
  cut('hub/c3'); commit('c3 (checks failed)');
  const m2 = merge('hub/c2');
  cut('hub/c4'); commit('c4');
  const m3 = merge('hub/c4', 'Merge session work');
  git('checkout', '-q', 'hub/integration');
  const docs = commit('docs: plan');
  git('update-ref', '-m', 'merge hub/integration: Fast-forward', 'refs/heads/main', m2);
  git('tag', 'v1.0.0', m2);
  const tip = (b: string) => git('rev-parse', b);
  return { dir, a, m1, m2, m3, docs, tips: ['hub/c1', 'hub/c2', 'hub/c3', 'hub/c4'].map((branch) => ({ branch, sha: tip(branch) })) };
}

const snapOf = (repo: string, main: string): GitSnapshot => ({
  shared: new Map(), local: new Map(), source: 'origin', repo, integrationRef: 'refs/heads/hub/integration', mainRef: 'refs/heads/main',
  integration: { head: 'x', main, ahead: null, behind: null }, checkedAt: '',
});

describe('readBranchGraph on a real repo', () => {
  it('reads the integration chain, main moves, tags, and each card lane', async () => {
    const r = fixtureRepo();
    const g = await readBranchGraph(defaultExec, snapOf(r.dir, r.m2), 0, r.tips, new Date());
    expect(g.chain.map((c) => [c.sha, c.kind])).toEqual([[r.a, 'direct'], [r.m1, 'card'], [r.m2, 'card'], [r.m3, 'sync'], [r.docs, 'direct']]);
    expect(g.chain[2]).toMatchObject({ branch: 'hub/c2', tags: ['v1.0.0'] });
    const lanes = new Map(g.lanes.map((l) => [l.branch, l]));
    expect(lanes.get('hub/c1')).toMatchObject({ forkIndex: 0, mergeIndex: 1, mergedVia: 'worker', total: 1 });
    expect(lanes.get('hub/c2')).toMatchObject({ forkIndex: 1, mergeIndex: 2, mergedVia: 'worker', total: 4 });
    expect(lanes.get('hub/c2')?.commits.map((c) => c.subject)).toEqual(['c2 1', 'c2 2', 'c2 3', 'c2 4']);
    expect(lanes.get('hub/c3')).toMatchObject({ forkIndex: 1, mergeIndex: null, mergedVia: null, total: 1 });
    expect(lanes.get('hub/c4')).toMatchObject({ forkIndex: 2, mergeIndex: 3, mergedVia: 'other' });
    const head = g.main.find((m) => m.head);
    expect(head).toMatchObject({ sha: r.m2, chainIndex: 2, tags: ['v1.0.0'] });
  }, 30_000);

  it('is cached and answers null without a snapshot or integration head', async () => {
    const r = fixtureRepo();
    const snap = snapOf(r.dir, r.m2);
    const now = new Date();
    const first = await branchGraph(snap, 0, r.tips, now);
    expect(await branchGraph(snap, 0, r.tips, now)).toBe(first);
    expect(await branchGraph(null, 0, r.tips, now)).toBeNull();
    expect(await branchGraph({ ...snap, integration: { ...snap.integration, head: null } }, 0, r.tips, now)).toBeNull();
  }, 30_000);
});

describe('buildGraph (pure)', () => {
  const sha = (c: string) => c.repeat(40);
  const raw = (s: string, parents: string[], at: number, subject: string) => ({ sha: sha(s), parents: parents.map(sha), at, subject });

  it('a main commit merged into integration sits before that merge; a branch cut from it forks there', () => {
    // integration: 1 → 2 (Merge origin/main, brings main commit m) → 3 (Merge hub/x); hub/x was cut from m.
    const firstParent = [raw('3', ['2', 'b'], 40, 'Merge hub/x'), raw('2', ['1', 'e'], 30, "Merge remote-tracking branch 'origin/main'"), raw('1', [], 10, 'base')];
    const log = [...firstParent, raw('e', ['1'], 20, 'fix on main'), raw('b', ['e'], 35, 'x work')];
    const g = buildGraph({
      firstParent, log, reflog: [{ sha: sha('e'), at: 20 }], tags: new Map(), tips: [{ branch: 'hub/x', sha: sha('b') }],
      mainHead: sha('e'), fromSec: 0,
    });
    expect(g.chain.map((c) => c.kind)).toEqual(['direct', 'sync', 'card']);
    expect(g.main).toEqual([{ sha: sha('e'), at: 20, tags: [], head: true, chainIndex: null, beforeIndex: 1, mergedAt: 1 }]);
    expect(g.lanes[0]).toMatchObject({ forkIndex: 0, mergeIndex: 2, mergedVia: 'worker', total: 1 });
  });

  it('skips a branch older than the window', () => {
    const g = buildGraph({
      firstParent: [raw('1', ['0'], 10, 'base')], log: [], reflog: [], tags: new Map(),
      tips: [{ branch: 'hub/old', sha: sha('9') }], mainHead: null, fromSec: 0,
    });
    expect(g.lanes).toEqual([]);
  });

  it('parses git output', () => {
    expect(parseLog(`${sha('a')}\x1f${sha('b')} ${sha('c')}\x1f17\x1fMerge hub/x\x1e\n`)).toEqual([raw('a', ['b', 'c'], 17, 'Merge hub/x')]);
    expect(parseReflog(`${sha('a')} main@{1795664316}\n`)).toEqual([{ sha: sha('a'), at: 1795664316 }]);
    expect(parseTags(`v1.0.0\x1f${sha('t')}\x1f${sha('a')}\nv0.9.0\x1f${sha('a')}\x1f\n`).get(sha('a'))).toEqual(['v1.0.0', 'v0.9.0']);
  });
});
