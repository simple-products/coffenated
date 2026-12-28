import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import type { Exec } from '../src/exec.js';
import type { HubConfig } from '../src/types.js';
import { pushHubBranch, pushReleaseTag, PushRefusedError } from '../src/workers/push.js';
import { createWorktree } from '../src/workers/worktree.js';
import { fakeNpmExec, git, gitFixture, type ExecCall } from './workerFixture.js';

const cfg = { dataDir: '/hub/data', observedRepoPath: '/hub/observed' } as HubConfig;
const WT = '/hub/data/worktrees/abcd1234';

function recording(): { exec: Exec; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  };
  return { exec, calls };
}

describe('pushHubBranch refusals', () => {
  it.each([
    ['main', WT, 'main'],
    ['a .. escape', WT, 'hub/../main'],
    ['a non-hub branch', WT, 'feature/x'],
    ['a + force refspec', WT, '+hub/abc'],
    ['a + inside the name', WT, 'hub/a+b'],
    ['a colon refspec', WT, 'hub/a:main'],
    ['whitespace', WT, 'hub/a b'],
    ['uppercase', WT, 'hub/ABC'],
    ['a dir outside worktrees', '/hub/observed', 'hub/abc'],
    ['the worktrees root itself', '/hub/data/worktrees', 'hub/abc'],
    ['a dir escaping worktrees', '/hub/data/worktrees/../x', 'hub/abc'],
  ])('throws PushRefusedError for %s and runs nothing', async (_n, dir, branch) => {
    const { exec, calls } = recording();
    await expect(pushHubBranch(cfg, exec, dir, branch)).rejects.toBeInstanceOf(PushRefusedError);
    expect(calls).toEqual([]);
  });

  it('runs exactly one plain refspec push: hooks/fsmonitor/followTags off, no push flags', async () => {
    const { exec, calls } = recording();
    expect(await pushHubBranch(cfg, exec, WT, 'hub/abcd1234-fix')).toEqual({ ok: true });
    expect(calls).toEqual([{
      cmd: 'git',
      args: [
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'push.followTags=false',
        'push', 'origin', 'refs/heads/hub/abcd1234-fix:refs/heads/hub/abcd1234-fix',
      ],
      cwd: WT,
    }]);
  });

  it('pins --git-dir/--work-tree when the worktree admin dir is given', async () => {
    const { exec, calls } = recording();
    const gitDir = '/hub/observed/.git/worktrees/abcd1234';
    expect(await pushHubBranch(cfg, exec, WT, 'hub/abc', gitDir)).toEqual({ ok: true });
    expect(calls[0]?.args).toEqual([
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'push.followTags=false',
      '--git-dir', gitDir, '--work-tree', WT, 'push', 'origin', 'refs/heads/hub/abc:refs/heads/hub/abc',
    ]);
  });

  it.each([
    ['relative', 'observed/.git/worktrees/abcd1234'],
    ['with ..', '/hub/observed/.git/worktrees/../../x'],
    ['outside the admin root', '/hub/data/worktrees/abcd1234/.git'],
    ['nested below a worktree admin dir', '/hub/observed/.git/worktrees/a/b'],
  ])('refuses a git dir that is %s and runs nothing', async (_n, gitDir) => {
    const { exec, calls } = recording();
    await expect(pushHubBranch(cfg, exec, WT, 'hub/abc', gitDir)).rejects.toBeInstanceOf(PushRefusedError);
    expect(calls).toEqual([]);
  });

  it('returns the stderr when git push fails', async () => {
    const exec: Exec = async () => ({ code: 128, stdout: '', stderr: 'fatal: nope\n', timedOut: false });
    expect(await pushHubBranch(cfg, exec, WT, 'hub/abc')).toEqual({ ok: false, error: 'fatal: nope' });
  });
});

describe('pushHubBranch with real git', () => {
  it('pushes only the hub branch to origin', async () => {
    const fx = gitFixture('push-');
    const calls: ExecCall[] = [];
    const exec = fakeNpmExec(calls);
    const card = { id: 'abcd1234', title: 'Fix it' } as Card;
    const before = fx.originMain();
    const { dir, branch } = await createWorktree(fx.cfg, exec, card);
    git(dir, 'commit', '--allow-empty', '-m', 'x');
    expect(await pushHubBranch(fx.cfg, exec, dir, branch)).toEqual({ ok: true });
    expect(fx.originRefs().sort()).toEqual(['refs/heads/hub/abcd1234-fix-it', 'refs/heads/main']);
    expect(fx.originMain()).toBe(before);
    expect(existsSync(path.join(fx.cfg.dataDir, 'worktrees', 'abcd1234'))).toBe(true);
  });

  it('with the recorded git dir, a rewritten .git file is never read', async () => {
    const fx = gitFixture('push-pin-');
    const exec = fakeNpmExec([]);
    const wt = await createWorktree(fx.cfg, exec, { id: 'abcd1234', title: 'Fix it' } as Card);
    git(wt.dir, 'commit', '--allow-empty', '-m', 'x');
    writeFileSync(path.join(wt.dir, '.git'), 'gitdir: /nonexistent/evil\n');
    expect(await pushHubBranch(fx.cfg, exec, wt.dir, wt.branch, wt.gitDir)).toEqual({ ok: true });
    expect(fx.originRefs()).toContain(`refs/heads/${wt.branch}`);
  });

  it('does not run a pre-push hook installed in the observed clone', async () => {
    const fx = gitFixture('push-hook-');
    const marker = path.join(fx.root, 'hook-ran');
    const hook = path.join(fx.cfg.observedRepoPath, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    const exec = fakeNpmExec([]);
    const { dir, branch } = await createWorktree(fx.cfg, exec, { id: 'abcd1234', title: 'Fix it' } as Card);
    git(dir, 'commit', '--allow-empty', '-m', 'x');
    expect(await pushHubBranch(fx.cfg, exec, dir, branch)).toEqual({ ok: true });
    expect(existsSync(marker)).toBe(false);
    expect(fx.originRefs()).toContain(`refs/heads/${branch}`);
  });

  it('refuses a symlink under worktrees that resolves outside it', async () => {
    const fx = gitFixture('push-link-');
    mkdirSync(path.join(fx.cfg.dataDir, 'worktrees'), { recursive: true });
    const link = path.join(fx.cfg.dataDir, 'worktrees', 'evil');
    symlinkSync(fx.cfg.observedRepoPath, link);
    const calls: ExecCall[] = [];
    await expect(pushHubBranch(fx.cfg, fakeNpmExec(calls), link, 'hub/abc')).rejects.toBeInstanceOf(PushRefusedError);
    expect(calls).toEqual([]);
  });
});

describe('pushReleaseTag', () => {
  function observed(): HubConfig {
    const root = mkdtempSync(path.join(tmpdir(), 'tagpush-'));
    mkdirSync(path.join(root, 'observed', '.git'), { recursive: true });
    writeFileSync(path.join(root, 'observed', '.git', 'hub-observed'), 'x');
    return { dataDir: path.join(root, 'data'), observedRepoPath: path.join(root, 'observed') } as HubConfig;
  }

  it.each(['main', 'v1.2', 'v1.2.3-rc.1', '+v1.2.3', 'refs/tags/v1.2.3', 'v1.2.3:refs/heads/main', 'v01.2.3', ''])(
    'refuses %j and runs nothing', async (tag) => {
      const { exec, calls } = recording();
      await expect(pushReleaseTag(observed(), exec, tag)).rejects.toBeInstanceOf(PushRefusedError);
      expect(calls).toEqual([]);
    });

  it('runs exactly one tag refspec push in the observed clone', async () => {
    const c = observed();
    const { exec, calls } = recording();
    expect(await pushReleaseTag(c, exec, 'v1.2.3')).toEqual({ ok: true });
    expect(calls).toEqual([{
      cmd: 'git',
      args: [
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'push.followTags=false',
        'push', 'origin', 'refs/tags/v1.2.3:refs/tags/v1.2.3',
      ],
      cwd: c.observedRepoPath,
    }]);
  });

  it('throws without the observed marker and runs nothing', async () => {
    const { exec, calls } = recording();
    await expect(pushReleaseTag(cfg, exec, 'v1.2.3')).rejects.toThrow(/hub-observed/);
    expect(calls).toEqual([]);
  });

  it('returns the stderr when the tag push fails', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: '! [rejected] v1.2.3 (already exists)\n', timedOut: false });
    expect(await pushReleaseTag(observed(), exec, 'v1.2.3'))
      .toEqual({ ok: false, error: '! [rejected] v1.2.3 (already exists)' });
  });
});
