import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import { isUnderWorktrees, realish, samePath } from '../src/workers/paths.js';
import { escapingSymlink, gitFileProblem, unsafeEntry } from '../src/workers/integrity.js';
import type { Exec } from '../src/exec.js';
import { branchName, createWorktree, deleteLocalBranch, removeWorktree, runCmd, worktreeGit } from '../src/workers/worktree.js';
import { fakeNpmExec, git, gitFixture, type ExecCall } from './workerFixture.js';

const card = (title: string, id = 'abcd1234'): Card => ({ id, title } as Card);

describe('branchName', () => {
  it('slugs the title', () => {
    expect(branchName(card('Fix SQL injection in /invoices?id='))).toBe('hub/abcd1234-fix-sql-injection-in-invoices-id');
  });

  it('caps the slug at 40 chars with no trailing dash', () => {
    const b = branchName(card('Aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj'));
    const slug = b.slice('hub/abcd1234-'.length);
    expect(slug.length).toBeLessThanOrEqual(40);
    expect(slug).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);
  });

  it('falls back to the id when the title has no slug characters', () => {
    expect(branchName(card('?!/ ---'))).toBe('hub/abcd1234');
  });

  it('refuses a card id that is not plain lowercase alphanumerics', () => {
    expect(() => branchName(card('x', '../main'))).toThrow(/card id/);
  });

  it('names a release card branch from its title', () => {
    expect(branchName(card('Release v0.2.0'))).toBe('hub/abcd1234-release-v0-2-0');
  });
});

describe('runCmd guards', () => {
  it.each([
    [['push', 'origin', 'main']],
    [['tag', '-f', 'v1.0.0']],
    [['tag', '--force', 'v1.0.0']],
    [['tag', '--forc', 'v1.0.0']],
    [['tag', '--fo', 'v1.0.0']],
    [['tag', '-af', 'v1.0.0', '-m', 'x']],
    [['-c', 'tag.gpgSign=false', 'tag', '-a', 'v1.0.0', '-f', '-m', 'x']],
  ])('refuses git %j and runs nothing', async (args) => {
    const calls: ExecCall[] = [];
    await expect(runCmd(fakeNpmExec(calls), 'git', args, '/nowhere')).rejects.toThrow(/only runs through|never runs/);
    expect(calls).toEqual([]);
  });

  it('allows an annotated tag from a message file (-F is not --force)', async () => {
    const calls: ExecCall[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    };
    await runCmd(exec, 'git', ['tag', '-a', 'v1.0.0', '-F', '/x/notes.md', 'abc'], '/repo');
    expect(calls[0]?.args.slice(4)).toEqual(['tag', '-a', 'v1.0.0', '-F', '/x/notes.md', 'abc']);
  });
});

describe('createWorktree / removeWorktree', () => {
  it('skips npm ci when installDeps is false', async () => {
    const fx = gitFixture('wt-');
    const calls: ExecCall[] = [];
    const wt = await createWorktree(fx.cfg, fakeNpmExec(calls), card('Fix it'), { installDeps: false });
    expect(calls.filter((c) => c.cmd === 'npm')).toEqual([]);
    expect(existsSync(path.join(wt.dir, 'frontend', 'package-lock.json'))).toBe(true);
  });

  it('adds a hub/* worktree off origin/<branch> and runs npm ci where a lockfile exists', async () => {
    const fx = gitFixture('wt-');
    const calls: ExecCall[] = [];
    const exec = fakeNpmExec(calls);
    const wt = await createWorktree(fx.cfg, exec, card('Fix it'));
    const { dir, branch } = wt;
    // git writes the resolved path (on Windows as C:/..., long names): compare locations, not spellings.
    expect(samePath(wt.gitDir, path.join(fx.cfg.observedRepoPath, '.git', 'worktrees', 'abcd1234'))).toBe(true);
    expect(wt.gitFile.toString('utf8')).toMatch(/^gitdir: (\/|[A-Za-z]:\/).*\n$/);
    expect(dir).toBe(path.join(fx.cfg.dataDir, 'worktrees', 'abcd1234'));
    expect(branch).toBe('hub/abcd1234-fix-it');
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(branch);
    expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(fx.originMain());
    expect(calls.filter((c) => c.cmd === 'npm')).toEqual([
      { cmd: 'npm', args: ['ci'], cwd: path.join(dir, 'frontend') },
    ]);
    const add = calls.find((c) => c.args.includes('worktree') && c.args.includes('add'));
    expect(add?.cwd).toBe(fx.cfg.observedRepoPath);
    for (const c of calls.filter((x) => x.cmd === 'git')) {
      expect(c.args.slice(0, 4), c.args.join(' ')).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']);
    }
    expect(gitFileProblem(wt)).toBeNull();

    await removeWorktree(fx.cfg, exec, dir);
    expect(existsSync(dir)).toBe(false);
    await deleteLocalBranch(fx.cfg, exec, branch);
    expect(git(fx.cfg.observedRepoPath, 'branch', '--list', 'hub/*').trim()).toBe('');
  });

  it('docsOnly: a non-cone sparse worktree holds nothing outside docs/ and installs no dependencies', async () => {
    const fx = gitFixture('wt-docs-');
    const add = (rel: string, text: string): void => {
      mkdirSync(path.dirname(path.join(fx.work, rel)), { recursive: true });
      writeFileSync(path.join(fx.work, rel), text);
    };
    add('docs/specs/a.md', 'A');
    add('docs/research/old.md', 'R');
    add('frontend/docs/nested.md', 'not top-level docs');
    add('backend/.env', 'SECRET=1');
    add('docker-compose.yml', 'services: {}');
    git(fx.work, 'add', '.');
    git(fx.work, 'commit', '-m', 'docs');
    git(fx.work, 'push', 'origin', 'main');
    git(fx.cfg.observedRepoPath, 'fetch', 'origin');
    const calls: ExecCall[] = [];
    const wt = await createWorktree(fx.cfg, fakeNpmExec(calls), card('Research it'), { docsOnly: true });
    const files: string[] = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(path.join(wt.dir, rel), { withFileTypes: true })) {
        const r = rel === '' ? e.name : `${rel}/${e.name}`;
        if (r === '.git') continue;
        if (e.isDirectory()) walk(r);
        else files.push(r);
      }
    };
    walk('');
    expect(files.sort()).toEqual(['docs/research/old.md', 'docs/specs/a.md']);
    expect(calls.filter((c) => c.cmd === 'npm')).toEqual([]);
    expect(git(wt.dir, 'rev-parse', 'HEAD').trim()).toBe(fx.originMain());
    // Files outside docs/ are skipped, not deleted: the worktree is clean and a new report commits alone.
    expect(git(wt.dir, 'status', '--porcelain').trim()).toBe('');
    writeFileSync(path.join(wt.dir, 'docs', 'research', 'new.md'), 'N');
    git(wt.dir, 'add', '-A');
    expect(git(wt.dir, 'diff', '--cached', '--name-only').trim()).toBe('docs/research/new.md');
    expect(gitFileProblem(wt)).toBeNull();
  });

  it('refuses a clone without the hub marker and runs nothing', async () => {
    const fx = gitFixture('wt-nomark-');
    rmSync(path.join(fx.cfg.observedRepoPath, '.git', 'hub-observed'));
    const calls: ExecCall[] = [];
    await expect(createWorktree(fx.cfg, fakeNpmExec(calls), card('x'))).rejects.toThrow(/hub-observed/);
    expect(calls).toEqual([]);
  });

  it('removeWorktree refuses dirs outside <dataDir>/worktrees/', async () => {
    const fx = gitFixture('wt-rm-');
    const calls: ExecCall[] = [];
    const exec = fakeNpmExec(calls);
    for (const dir of [fx.cfg.observedRepoPath, path.join(fx.cfg.dataDir, 'worktrees'), fx.root]) {
      await expect(removeWorktree(fx.cfg, exec, dir)).rejects.toThrow(/worktrees/);
    }
    expect(calls).toEqual([]);
  });

  it('deleteLocalBranch refuses non-hub branches', async () => {
    const fx = gitFixture('wt-br-');
    const calls: ExecCall[] = [];
    for (const b of ['main', 'hub/../main', 'feature/x']) {
      await expect(deleteLocalBranch(fx.cfg, fakeNpmExec(calls), b)).rejects.toThrow(/branch/);
    }
    expect(calls).toEqual([]);
  });
});

describe('worktree safety', () => {
  it('does not run a post-checkout hook of the observed clone', async () => {
    const fx = gitFixture('wt-hook-');
    const marker = path.join(fx.root, 'hook-ran');
    const hook = path.join(fx.cfg.observedRepoPath, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(hook, 0o755);
    await createWorktree(fx.cfg, fakeNpmExec([]), card('Fix it'));
    expect(existsSync(marker)).toBe(false);
  });

  it('clears a stale worktree dir and local branch of the same card before adding', async () => {
    const fx = gitFixture('wt-stale-');
    const exec = fakeNpmExec([]);
    const first = await createWorktree(fx.cfg, exec, card('Fix it'));
    writeFileSync(path.join(first.dir, 'leftover.txt'), 'x');
    const again = await createWorktree(fx.cfg, exec, card('Fix it'));
    expect([again.dir, again.branch]).toEqual([first.dir, first.branch]);
    expect(existsSync(path.join(again.dir, 'leftover.txt'))).toBe(false);
    // a plain stale dir that git does not know about
    await removeWorktree(fx.cfg, exec, again.dir);
    mkdirSync(again.dir);
    writeFileSync(path.join(again.dir, 'junk'), 'x');
    const third = await createWorktree(fx.cfg, exec, card('Fix it'));
    expect(git(third.dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(third.branch);
  });

  it.each([
    ['missing', (dir: string) => rmSync(path.join(dir, '.git'))],
    ['a directory', (dir: string) => { rmSync(path.join(dir, '.git')); mkdirSync(path.join(dir, '.git')); }],
    ['pointing elsewhere', (dir: string) => writeFileSync(path.join(dir, '.git'), 'gitdir: /tmp/evil/.git\n')],
    ['a symlink to the same bytes', (dir: string) => {
      const copy = path.join(dir, 'copy');
      writeFileSync(copy, readFileSync(path.join(dir, '.git')));
      rmSync(path.join(dir, '.git'));
      symlinkSync(copy, path.join(dir, '.git'));
    }],
    ['a relative gitdir', (dir: string) => writeFileSync(path.join(dir, '.git'), 'gitdir: ../../observed/.git/worktrees/abcd1234\n')],
    ['a ..+symlink path that resolves to the real admin dir', (dir: string) => {
      const admin = readFileSync(path.join(dir, '.git'), 'utf8').slice('gitdir: '.length).trim();
      mkdirSync(path.join(dir, 'fake', 'sub'), { recursive: true });
      mkdirSync(path.join(dir, 'fake', 'x'), { recursive: true });
      symlinkSync(admin, path.join(dir, 'x'));
      symlinkSync(path.join(dir, 'fake', 'sub'), path.join(dir, 'lnk'));
      writeFileSync(path.join(dir, '.git'), `gitdir: ${dir}/lnk/../x\n`);
    }],
  ])('gitFileProblem flags a .git that is %s', async (_n, tamper) => {
    const fx = gitFixture('wt-git-');
    const wt = await createWorktree(fx.cfg, fakeNpmExec([]), card('Fix it'));
    tamper(wt.dir);
    expect(gitFileProblem(wt)).toMatch(/worktree \.git/);
  });

  it('escapingSymlink finds links that leave the worktree, ignoring node_modules', async () => {
    const fx = gitFixture('wt-link-');
    const wt = await createWorktree(fx.cfg, fakeNpmExec([]), card('Fix it'));
    mkdirSync(path.join(wt.dir, 'src'));
    symlinkSync(path.join(wt.dir, 'CLAUDE.md'), path.join(wt.dir, 'src', 'inside-link'));
    symlinkSync('missing-but-inside', path.join(wt.dir, 'src', 'dangling-inside'));
    mkdirSync(path.join(wt.dir, 'node_modules'));
    symlinkSync(fx.root, path.join(wt.dir, 'node_modules', 'out'));
    expect(escapingSymlink(wt.dir)).toBeNull();
    symlinkSync('../../../../..', path.join(wt.dir, 'src', 'up'));
    expect(escapingSymlink(wt.dir)).toBe('src/up');
  });

  it.each([
    ['a nested .git directory', (d: string) => mkdirSync(path.join(d, 'sub', '.git', 'hooks'), { recursive: true })],
    ['a nested .git file', (d: string) => { mkdirSync(path.join(d, 'sub')); writeFileSync(path.join(d, 'sub', '.git'), 'gitdir: /x\n'); }],
    ['a nested .git symlink', (d: string) => { mkdirSync(path.join(d, 'sub')); symlinkSync('../CLAUDE.md', path.join(d, 'sub', '.git')); }],
  ])('unsafeEntry flags %s, but not one inside node_modules', async (_n, plant) => {
    const fx = gitFixture('wt-nested-');
    const wt = await createWorktree(fx.cfg, fakeNpmExec([]), card('Fix it'));
    mkdirSync(path.join(wt.dir, 'node_modules', 'pkg', '.git'), { recursive: true });
    expect(unsafeEntry(wt.dir)).toBeNull();
    plant(wt.dir);
    expect(unsafeEntry(wt.dir)).toBe('worktree contains a nested .git: sub/.git');
  });

  it('worktreeGit adds --ignore-submodules=all to status and diff only', async () => {
    const fx = gitFixture('wt-ignore-');
    const calls: ExecCall[] = [];
    const exec = fakeNpmExec(calls);
    const wt = await createWorktree(fx.cfg, exec, card('Fix it'));
    calls.length = 0;
    await worktreeGit(exec, wt, ['status', '--porcelain']);
    await worktreeGit(exec, wt, ['diff', '--stat', 'HEAD']);
    await worktreeGit(exec, wt, ['ls-files', '--stage']);
    const tails = calls.map((c) => c.args.slice(c.args.indexOf('--work-tree') + 2));
    expect(tails).toEqual([
      ['status', '--ignore-submodules=all', '--porcelain'],
      ['diff', '--ignore-submodules=all', '--stat', 'HEAD'],
      ['ls-files', '--stage'],
    ]);
  });

  it('escapingSymlink flags a dangling link that points outside', async () => {
    const fx = gitFixture('wt-link2-');
    const wt = await createWorktree(fx.cfg, fakeNpmExec([]), card('Fix it'));
    symlinkSync(path.join(fx.root, 'not-yet'), path.join(wt.dir, 'later'));
    expect(escapingSymlink(wt.dir)).toBe('later');
  });

  it('isUnderWorktrees resolves symlinks', () => {
    const fx = gitFixture('wt-real-');
    const root = path.join(fx.cfg.dataDir, 'worktrees');
    mkdirSync(path.join(root, 'real'), { recursive: true });
    symlinkSync(fx.root, path.join(root, 'out'));
    symlinkSync(path.join(root, 'real'), path.join(fx.root, 'in'));
    expect(isUnderWorktrees(fx.cfg, path.join(root, 'out'))).toBe(false);
    expect(isUnderWorktrees(fx.cfg, path.join(root, 'out', 'x'))).toBe(false);
    expect(isUnderWorktrees(fx.cfg, path.join(fx.root, 'in'))).toBe(true);
    expect(isUnderWorktrees(fx.cfg, path.join(root, 'not-yet', 'x'))).toBe(true);
  });

  it.skipIf(!existsSync('/PRIVATE/TMP'))('realish and isUnderWorktrees are case-canonical (APFS)', () => {
    const fx = gitFixture('wt-case-');
    const root = path.join(fx.cfg.dataDir, 'worktrees');
    mkdirSync(path.join(root, 'abc'), { recursive: true });
    const variant = path.join(fx.cfg.dataDir, 'WORKTREES', 'ABC');
    expect(realish(variant)).toBe(realish(path.join(root, 'abc')));
    expect(realish(variant)).toBe(path.join(realpathSync(root), 'abc'));
    expect(isUnderWorktrees(fx.cfg, variant)).toBe(true);
    expect(isUnderWorktrees(fx.cfg, path.join(fx.cfg.dataDir, 'WORKTREES'))).toBe(false);
  });
});
