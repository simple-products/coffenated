import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createExec } from '../src/exec.js';
import {
  checkIntegration, INTEGRATION_BRANCH, integrate, integrationStatus, worktreeBase,
} from '../src/workers/integration.js';
import { fakeNpmExec, git, gitFixture, type ExecCall, type GitFixture } from './workerFixture.js';

let fx: GitFixture;
const exec = createExec();
const store = new Map<string, string>();
const state = { getState: (k: string) => store.get(k) ?? null, setState: (k: string, v: string) => void store.set(k, v) };

/** A hub/* branch off origin/main (in the work clone) changing `file`, pushed; returns its sha as the observed clone sees it. */
function branch(name: string, file: string, content: string, base = 'origin/main'): string {
  git(fx.work, 'fetch', 'origin');
  git(fx.work, 'checkout', '-B', name, base);
  writeFileSync(path.join(fx.work, file), content);
  git(fx.work, 'add', '.');
  git(fx.work, 'commit', '-m', `change ${file}`);
  git(fx.work, 'push', 'origin', name);
  git(fx.cfg.observedRepoPath, 'fetch', 'origin', '--prune');
  return git(fx.cfg.observedRepoPath, 'rev-parse', `origin/${name}`).trim();
}

function advanceMain(file: string, content: string): void {
  git(fx.work, 'checkout', 'main');
  git(fx.work, 'pull', 'origin', 'main');
  writeFileSync(path.join(fx.work, file), content);
  git(fx.work, 'add', '.');
  git(fx.work, 'commit', '-m', `main ${file}`);
  git(fx.work, 'push', 'origin', 'main');
  git(fx.cfg.observedRepoPath, 'fetch', 'origin', '--prune');
}

const originHas = (sha: string): boolean =>
  git(fx.origin, 'merge-base', '--is-ancestor', sha, `refs/heads/${INTEGRATION_BRANCH}`) === '' ;

beforeEach(() => {
  fx = gitFixture('integ-');
  store.clear();
});

describe('integration branch', () => {
  it('new worktrees start from origin/main until hub/integration exists, then from it', async () => {
    expect(await worktreeBase(fx.cfg, exec)).toBe('origin/main');
    const sha = branch('hub/aaaa1111-a', 'a.txt', 'a');
    expect(await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', sha)).toBe('merged');
    git(fx.cfg.observedRepoPath, 'fetch', 'origin', '--prune');
    expect(await worktreeBase(fx.cfg, exec)).toBe(`origin/${INTEGRATION_BRANCH}`);
  });

  it('merges a card branch into hub/integration and pushes it; main is untouched', async () => {
    const mainBefore = fx.originMain();
    const sha = branch('hub/aaaa1111-a', 'a.txt', 'a');
    expect(await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', sha)).toBe('merged');
    expect(originHas(sha)).toBe(true);
    expect(fx.originMain()).toBe(mainBefore);
    expect(integrationStatus(state)).toMatchObject({ merged: 1, sinceCheck: 1, blocked: null });
    expect(git(fx.origin, 'log', '-1', '--format=%s', `refs/heads/${INTEGRATION_BRANCH}`).trim()).toBe('Merge hub/aaaa1111-a');
  });

  it('a conflicting card is not merged and leaves hub/integration clean and where it was', async () => {
    const a = branch('hub/aaaa1111-a', 'same.txt', 'from a');
    await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', a);
    const head = git(fx.origin, 'rev-parse', `refs/heads/${INTEGRATION_BRANCH}`).trim();
    const b = branch('hub/bbbb2222-b', 'same.txt', 'from b');
    expect(await integrate(fx.cfg, exec, state, 'hub/bbbb2222-b', b)).toBe('conflict');
    expect(git(fx.origin, 'rev-parse', `refs/heads/${INTEGRATION_BRANCH}`).trim()).toBe(head);
    const dir = path.join(fx.cfg.dataDir, 'worktrees', 'integration');
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(existsSync(path.join(fx.cfg.observedRepoPath, '.git', 'worktrees', 'integration', 'MERGE_HEAD'))).toBe(false);
    expect(integrationStatus(state).conflicts).toEqual(['hub/bbbb2222-b']);
  });

  it('brings new main commits into hub/integration before the next card', async () => {
    await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', branch('hub/aaaa1111-a', 'a.txt', 'a'));
    advanceMain('m.txt', 'main moved');
    const main = fx.originMain();
    await integrate(fx.cfg, exec, state, 'hub/bbbb2222-b', branch('hub/bbbb2222-b', 'b.txt', 'b'));
    expect(originHas(main)).toBe(true);
  });

  it('takes hub/integration commits pushed from elsewhere before merging the next card, so the push is not rejected', async () => {
    const a = branch('hub/aaaa1111-a', 'a.txt', 'a');
    expect(await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', a)).toBe('merged');
    // Someone else (the Claude session) moves hub/integration forward.
    const outside = branch(INTEGRATION_BRANCH, 'outside.txt', 'x', `origin/${INTEGRATION_BRANCH}`);
    const b = branch('hub/bbbb2222-b', 'b.txt', 'b');
    expect(await integrate(fx.cfg, exec, state, 'hub/bbbb2222-b', b)).toBe('merged');
    expect(originHas(outside)).toBe(true);
    expect(originHas(b)).toBe(true);
  });

  it('stops integrating (blocked) when main conflicts with hub/integration', async () => {
    await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', branch('hub/aaaa1111-a', 'x.txt', 'card'));
    advanceMain('x.txt', 'owner edit');
    const b = branch('hub/bbbb2222-b', 'b.txt', 'b');
    expect(await integrate(fx.cfg, exec, state, 'hub/bbbb2222-b', b)).toBe('blocked');
    expect(integrationStatus(state).blocked).toMatch(/main/);
  });
});

describe('integration checks', () => {
  it('runs every check on the hub/integration head in a throwaway worktree and records the result', async () => {
    await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', branch('hub/aaaa1111-a', 'a.txt', 'a'));
    const head = integrationStatus(state).head;
    const calls: ExecCall[] = [];
    await checkIntegration(fx.cfg, fakeNpmExec(calls), state, { hubDir: fx.root, dashboardPort: 0 });
    const s = integrationStatus(state);
    expect(s.lastCheck).toMatchObject({ sha: head, line: 'checks passed' });
    expect(s.sinceCheck).toBe(0);
    expect(existsSync(path.join(fx.cfg.dataDir, 'worktrees', 'intcheck'))).toBe(false);
    expect(calls.filter((c) => c.args.includes('vitest') || c.args.includes('eslint')).length).toBeGreaterThan(0);
  });

  it('a test suite that fails once passes on its rerun, and the check is recorded as passed', async () => {
    await integrate(fx.cfg, exec, state, 'hub/aaaa1111-a', branch('hub/aaaa1111-a', 'a.txt', 'a'));
    let failing = 1;
    await checkIntegration(fx.cfg, fakeNpmExec([], undefined, () => failing-- > 0), state, { hubDir: fx.root, dashboardPort: 0 });
    expect(integrationStatus(state).lastCheck?.line).toBe('checks passed (tests passed on a rerun)');
  });
});
