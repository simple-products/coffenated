import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createExec, type Exec } from '../src/exec.js';
import { ensureObservedClone, fetchObserved, ObservedRepoError, syncObserved, TAG_FETCH_ERROR } from '../src/reporter/observed.js';
import type { HubConfig } from '../src/types.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}

let root: string;
let origin: string;
let work: string;
let cfg: HubConfig;
let calls: { cmd: string; args: string[]; cwd: string }[];
let exec: Exec;
const store = new Map<string, string>();
const state = { getState: (k: string) => store.get(k) ?? null, setState: (k: string, v: string) => void store.set(k, v) };

beforeEach(() => {
  store.clear();
  calls = [];
  root = mkdtempSync(path.join(tmpdir(), 'observed-'));
  origin = path.join(root, 'origin.git');
  work = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, work);
  git(work, 'checkout', '-B', 'main');
  writeFileSync(path.join(work, 'a.txt'), '1');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'one');
  git(work, 'push', 'origin', 'main');
  cfg = { observedRepoPath: path.join(root, 'observed'), observedBranch: 'main', observedRemote: null } as HubConfig;
  const real = createExec();
  exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    if (cmd === 'npm') return { code: 0, stdout: '', stderr: '', timedOut: false };
    return real(cmd, args, opts);
  };
});

describe('observed clone', () => {
  it('clones, marks, and reports exists on second call', async () => {
    expect(await ensureObservedClone(cfg, exec, origin)).toBe('cloned');
    expect(existsSync(path.join(cfg.observedRepoPath, '.git', 'hub-observed'))).toBe(true);
    expect(await ensureObservedClone(cfg, exec, origin)).toBe('exists');
  });

  it('refuses a directory without the marker and touches nothing', async () => {
    mkdirSync(cfg.observedRepoPath, { recursive: true });
    const dirty = path.join(cfg.observedRepoPath, 'dirty.txt');
    writeFileSync(dirty, 'mine');
    await expect(syncObserved(cfg, exec, state)).rejects.toBeInstanceOf(ObservedRepoError);
    expect(readFileSync(dirty, 'utf8')).toBe('mine');
    expect(calls).toEqual([]);
  });

  it('fetchObserved moves origin/<branch> but leaves the checkout a review may be reading', async () => {
    await ensureObservedClone(cfg, exec, origin);
    const before = git(cfg.observedRepoPath, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(work, 'b.txt'), '2');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'two');
    git(work, 'push', 'origin', 'main');
    await fetchObserved(cfg, exec);
    expect(git(cfg.observedRepoPath, 'rev-parse', 'origin/main').trim()).toBe(git(work, 'rev-parse', 'HEAD').trim());
    expect(git(cfg.observedRepoPath, 'rev-parse', 'HEAD').trim()).toBe(before);
  });

  it('syncs to new origin commits and discards local edits', async () => {
    await ensureObservedClone(cfg, exec, origin);
    writeFileSync(path.join(cfg.observedRepoPath, 'a.txt'), 'local');
    writeFileSync(path.join(work, 'b.txt'), '2');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'two');
    git(work, 'push', 'origin', 'main');
    const want = git(work, 'rev-parse', 'HEAD').trim();
    const r = await syncObserved(cfg, exec, state);
    expect(r.sha).toBe(want);
    expect(readFileSync(path.join(cfg.observedRepoPath, 'a.txt'), 'utf8')).toBe('1');
  });

  it('fetches tags in a separate call after the branch fetch, without prune or force', async () => {
    await ensureObservedClone(cfg, exec, origin);
    calls.length = 0;
    git(work, 'tag', 'v0.1.0');
    git(work, 'push', 'origin', 'v0.1.0');
    await syncObserved(cfg, exec, state);
    const fetches = calls.filter((c) => c.args.includes('fetch')).map((c) => c.args.slice(4));
    expect(fetches).toEqual([['fetch', 'origin', 'main', '--prune'], ['fetch', 'origin', '--tags']]);
    expect(git(cfg.observedRepoPath, 'tag', '--list')).toContain('v0.1.0');
  });

  it('still syncs when the tag fetch fails (e.g. a tag moved on origin)', async () => {
    await ensureObservedClone(cfg, exec, origin);
    const failing: Exec = async (cmd, args, opts) => (args.includes('--tags')
      ? { code: 1, stdout: '', stderr: 'would clobber existing tag', timedOut: false }
      : exec(cmd, args, opts));
    const r = await syncObserved(cfg, failing, state);
    expect(r.sha).toBe(git(work, 'rev-parse', 'HEAD').trim());
    expect(state.getState(TAG_FETCH_ERROR)).toMatch(/would clobber existing tag/);
    await syncObserved(cfg, exec, state);
    expect(state.getState(TAG_FETCH_ERROR)).toBe('');
  });

  it('runs npm ci when the lockfile hash changed, once', async () => {
    mkdirSync(path.join(work, 'frontend'));
    writeFileSync(path.join(work, 'frontend', 'package-lock.json'), '{}');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'lock');
    git(work, 'push', 'origin', 'main');
    await ensureObservedClone(cfg, exec, origin);
    const first = await syncObserved(cfg, exec, state);
    expect(first.installed).toEqual(['frontend']);
    const npm = calls.filter((c) => c.cmd === 'npm');
    expect(npm).toHaveLength(1);
    expect(npm[0]).toMatchObject({ args: ['ci'], cwd: path.join(cfg.observedRepoPath, 'frontend') });
    // the fake npm installs nothing; simulate the install so the second sync sees node_modules
    mkdirSync(path.join(cfg.observedRepoPath, 'frontend', 'node_modules'));
    expect((await syncObserved(cfg, exec, state)).installed).toEqual([]);
  });
});
