import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCardResult, nextStep, webBase } from '../src/dashboard/cardResult.js';
import type { Card } from '../src/approvals/cardStore.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
}

/** main (README) → hub/integration merges card A → card B branch cut from integration, adding b.txt. */
function repo(): string {
  const r = mkdtempSync(path.join(os.tmpdir(), 'card-result-'));
  dirs.push(r);
  git(r, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(r, 'README.md'), 'hi\n');
  git(r, 'add', '.'); git(r, 'commit', '-qm', 'init');
  git(r, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(r, 'checkout', '-qb', 'hub/a');
  writeFileSync(path.join(r, 'a.txt'), 'a\n');
  git(r, 'add', '.'); git(r, 'commit', '-qm', 'chore(hub): A');
  git(r, 'checkout', '-qb', 'hub/integration', 'main');
  git(r, 'merge', '-q', '--no-ff', '-m', 'Merge hub/a', 'hub/a');
  git(r, 'update-ref', 'refs/remotes/origin/hub/integration', 'HEAD');
  git(r, 'checkout', '-qb', 'hub/b');
  writeFileSync(path.join(r, 'b.txt'), 'one\ntwo\n');
  writeFileSync(path.join(r, 'README.md'), 'hello\n');
  git(r, 'add', '.'); git(r, 'commit', '-qm', 'chore(hub): B');
  git(r, 'checkout', '-q', '--detach', 'main');
  return r;
}

const card = (over: Partial<Card> = {}): Card => ({
  id: 'b1', title: 'B', status: 'done', runId: 'run-b', result: 'branch hub/b · integrated', branch: 'hub/b', runner: 'hub', kind: 'task',
  ...over,
} as Card);

const ops = { lastMessage: () => ({ from: 'fixer', body: 'I added b.txt', at: '' }) };

describe('buildCardResult', () => {
  it("shows only the card's own commits and files, its summary, and that it is still on its branch", async () => {
    const r = repo();
    const res = await buildCardResult(card(), { ops, repo: r, mainBranch: 'main', repoUrl: 'https://github.com/o/p.git' });
    expect(res.summary).toBe('I added b.txt');
    expect(res.stage).toBe('branch');
    expect(res.commits.map((c) => c.subject)).toEqual(['chore(hub): B']);
    expect(res.files.map((f) => [f.path, f.status, f.added, f.removed])).toEqual([['README.md', 'M', 1, 1], ['b.txt', 'A', 2, 0]]);
    expect(res.files[1]?.patch).toContain('+two');
    expect(res.links.compare).toBe('https://github.com/o/p/compare/main...hub/b');
    expect(res.runId).toBe('run-b');
  });

  it('knows when the work reached hub/integration and main', async () => {
    const r = repo();
    git(r, 'update-ref', 'refs/remotes/origin/hub/integration', 'hub/b');
    expect((await buildCardResult(card(), { ops, repo: r, mainBranch: 'main', repoUrl: null })).stage).toBe('integration');
    git(r, 'update-ref', 'refs/remotes/origin/main', 'hub/b');
    const onMain = await buildCardResult(card(), { ops, repo: r, mainBranch: 'main', repoUrl: null });
    expect(onMain.stage).toBe('main');
    expect(onMain.next).toBe('Nothing. It is on main.');
  });

  it('explains a branch this machine has not seen, and a card with no branch', async () => {
    const r = repo();
    expect((await buildCardResult(card({ branch: 'hub/elsewhere' }), { ops, repo: r, mainBranch: 'main', repoUrl: null })).gitNote)
      .toMatch(/not in this machine's copy/);
    expect((await buildCardResult(card({ branch: null }), { ops, repo: r, mainBranch: 'main', repoUrl: null })).gitNote).toMatch(/no branch/);
  });

  it('leaves out the request when the agent has not replied', async () => {
    const r = repo();
    const res = await buildCardResult(card(), { ops: { lastMessage: () => ({ from: 'reporter', body: 'the task', at: '' }) }, repo: r, mainBranch: 'main', repoUrl: null });
    expect(res.summary).toBeNull();
  });
});

describe('nextStep', () => {
  it('tells the owner what to do at each stage', () => {
    expect(nextStep({ status: 'open', result: null, runner: 'hub', kind: 'task' })).toMatch(/^Approve/);
    expect(nextStep({ status: 'approved', result: null, runner: 'hub', kind: 'task' })).toMatch(/^Nothing/);
    expect(nextStep({ status: 'approved', result: null, runner: 'claude', kind: 'task' })).toMatch(/Claude Code session/);
    expect(nextStep({ status: 'failed', result: 'x', runner: 'hub', kind: 'task' })).toMatch(/Request changes/);
    expect(nextStep({ status: 'done', result: 'branch hub/x · not integrated (conflict)', runner: 'hub', kind: 'task' })).toMatch(/did not reach/);
    expect(nextStep({ status: 'done', result: 'branch hub/x · integrated', runner: 'hub', kind: 'task' }, 'integration')).toMatch(/merge hub\/integration into main/);
  });
});

describe('webBase', () => {
  it('turns https and ssh remotes into a web address and drops credentials', () => {
    expect(webBase('https://user:tok@github.com/o/p.git')).toBe('https://github.com/o/p');
    expect(webBase('git@github.com:o/p.git')).toBe('https://github.com/o/p');
    expect(webBase('C:/repos/p')).toBeNull();
    expect(webBase(null)).toBeNull();
  });
});
