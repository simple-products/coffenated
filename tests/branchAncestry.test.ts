import { describe, expect, it } from 'vitest';
import { branchIntegration, type GitStatusFn } from '../src/workers/branchAncestry.js';

/** A fake git: `refs` exist; `ancestor` answers merge-base --is-ancestor (exit code). */
function fakeGit(refs: string[], ancestor: number | null = 0): { git: GitStatusFn; calls: string[][] } {
  const calls: string[][] = [];
  const git: GitStatusFn = (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return refs.includes((args[3] ?? '').replace(/\^\{commit\}$/, '')) ? 0 : 1;
    if (args[0] === 'merge-base') return ancestor;
    return 128;
  };
  return { git, calls };
}

describe('branchIntegration', () => {
  it('merged: the local branch is an ancestor of the local hub/integration', () => {
    const { git, calls } = fakeGit(['refs/heads/hub/integration', 'refs/heads/hub/a']);
    expect(branchIntegration('/repo', 'hub/a', git)).toBe('merged');
    expect(calls.at(-1)).toEqual(['merge-base', '--is-ancestor', 'refs/heads/hub/a', 'refs/heads/hub/integration']);
  });

  it("falls back to origin's copies of the branch and of hub/integration", () => {
    const { git, calls } = fakeGit(['refs/remotes/origin/hub/integration', 'refs/remotes/origin/hub/a']);
    expect(branchIntegration('/repo', 'hub/a', git)).toBe('merged');
    expect(calls.at(-1)).toEqual(['merge-base', '--is-ancestor', 'refs/remotes/origin/hub/a', 'refs/remotes/origin/hub/integration']);
  });

  it('not merged when merge-base says no (exit 1)', () => {
    expect(branchIntegration('/repo', 'hub/a', fakeGit(['refs/heads/hub/integration', 'refs/heads/hub/a'], 1).git)).toBe('not merged');
  });

  it('missing when the branch exists nowhere', () => {
    expect(branchIntegration('/repo', 'hub/a', fakeGit(['refs/heads/hub/integration']).git)).toBe('missing');
  });

  it('unknown without hub/integration, or when git fails', () => {
    expect(branchIntegration('/repo', 'hub/a', fakeGit(['refs/heads/hub/a']).git)).toBe('unknown');
    expect(branchIntegration('/repo', 'hub/a', fakeGit(['refs/heads/hub/integration', 'refs/heads/hub/a'], null).git)).toBe('unknown');
    expect(branchIntegration('/repo', 'hub/a', fakeGit(['refs/heads/hub/integration', 'refs/heads/hub/a'], 128).git)).toBe('unknown');
  });
});
