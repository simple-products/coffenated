import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import type { Exec } from '../src/exec.js';
import { createWorktree } from '../src/workers/worktree.js';
import { DEP_CACHE_KEEP, PRUNE_MIN_IDLE_MS } from '../src/workers/depCache.js';
import { fakeNpmExec, gitFixture, type ExecCall } from './workerFixture.js';

const card = (id: string): Card => ({ id, title: `Card ${id}` } as Card);

/** fakeNpmExec, but `npm ci` leaves a node_modules behind, as the real one does. */
function npmExec(calls: ExecCall[]): Exec {
  const inner = fakeNpmExec(calls);
  return async (cmd, args, o) => {
    if (cmd === 'npm') {
      mkdirSync(path.join(o.cwd, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(path.join(o.cwd, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    }
    return inner(cmd, args, o);
  };
}

const npmCalls = (calls: ExecCall[]) => calls.filter((c) => c.cmd === 'npm');

describe('node_modules cache for worker worktrees', () => {
  it('runs npm ci once per lockfile, then links node_modules into later worktrees', async () => {
    const fx = gitFixture('dc-');
    const calls: ExecCall[] = [];
    const exec = npmExec(calls);
    const first = await createWorktree(fx.cfg, exec, card('aaaa1111'));
    expect(npmCalls(calls)).toHaveLength(1);
    const second = await createWorktree(fx.cfg, exec, card('bbbb2222'));
    expect(npmCalls(calls)).toHaveLength(1);
    for (const wt of [first, second]) {
      expect(readFileSync(path.join(wt.dir, 'frontend', 'node_modules', 'pkg', 'index.js'), 'utf8')).toContain('module.exports');
    }
    expect(readdirSync(path.join(fx.cfg.dataDir, 'depcache')).filter((d) => d.startsWith('frontend-'))).toHaveLength(1);
    // The first card ran npm ci (a real install); the second shares the cached packages through symlinks.
    expect(lstatSync(path.join(first.dir, 'frontend', 'node_modules', 'pkg')).isSymbolicLink()).toBe(false);
    const nm = path.join(second.dir, 'frontend', 'node_modules');
    expect(lstatSync(nm).isDirectory() && !lstatSync(nm).isSymbolicLink()).toBe(true);
    expect(lstatSync(path.join(nm, 'pkg')).isSymbolicLink()).toBe(true);
  });

  it('a changed lockfile gets a fresh npm ci', async () => {
    const fx = gitFixture('dc-');
    const calls: ExecCall[] = [];
    const exec = npmExec(calls);
    await createWorktree(fx.cfg, exec, card('aaaa1111'));
    const wt = await createWorktree(fx.cfg, exec, card('bbbb2222'), { installDeps: false });
    writeFileSync(path.join(wt.dir, 'frontend', 'package-lock.json'), '{"lockfileVersion":3,"changed":true}');
    const { installDeps } = await import('../src/workers/depCache.js');
    await installDeps(fx.cfg, exec, wt.dir);
    expect(npmCalls(calls)).toHaveLength(2);
  });

  it('falls back to npm ci when the cached packages cannot be linked', async () => {
    const fx = gitFixture('dc-');
    const ok: ExecCall[] = [];
    await createWorktree(fx.cfg, npmExec(ok), card('aaaa1111'));
    const root = path.join(fx.cfg.dataDir, 'depcache');
    for (const d of readdirSync(root).filter((x) => x.startsWith('frontend-'))) rmSync(path.join(root, d, 'node_modules'), { recursive: true });
    const calls: ExecCall[] = [];
    const wt = await createWorktree(fx.cfg, npmExec(calls), card('bbbb2222'));
    expect(npmCalls(calls).length).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(wt.dir, 'frontend', 'node_modules', 'pkg', 'index.js'))).toBe(true);
  });

  it('does not link dot entries of the cache (tool caches stay out of the shared install)', async () => {
    const fx = gitFixture('dc-');
    const calls: ExecCall[] = [];
    const exec = npmExec(calls);
    await createWorktree(fx.cfg, exec, card('aaaa1111'));
    const root = path.join(fx.cfg.dataDir, 'depcache');
    const entry = readdirSync(root).find((x) => x.startsWith('frontend-'))!;
    mkdirSync(path.join(root, entry, 'node_modules', '.vite'), { recursive: true });
    mkdirSync(path.join(root, entry, 'node_modules', '.bin'), { recursive: true });
    const wt = await createWorktree(fx.cfg, exec, card('bbbb2222'));
    const names = readdirSync(path.join(wt.dir, 'frontend', 'node_modules'));
    expect(names).toContain('.bin');
    expect(names).not.toContain('.vite');
  });

  it(`keeps at most ${DEP_CACHE_KEEP} cached installs per package`, async () => {
    const fx = gitFixture('dc-');
    const calls: ExecCall[] = [];
    const exec = npmExec(calls);
    const { installDeps } = await import('../src/workers/depCache.js');
    const wt = await createWorktree(fx.cfg, exec, card('aaaa1111'), { installDeps: false });
    const root = path.join(fx.cfg.dataDir, 'depcache');
    const idle = (): void => {
      const old = new Date(Date.now() - PRUNE_MIN_IDLE_MS - 60_000);
      if (existsSync(root)) for (const d of readdirSync(root)) utimesSync(path.join(root, d), old, old);
    };
    for (let i = 0; i < DEP_CACHE_KEEP + 2; i++) {
      writeFileSync(path.join(wt.dir, 'frontend', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, n: i }));
      idle();
      await installDeps(fx.cfg, exec, wt.dir);
    }
    expect(readdirSync(root).filter((d) => d.startsWith('frontend-'))).toHaveLength(DEP_CACHE_KEEP);
  });

  it('never prunes an install a running card may still link to (used within the idle window)', async () => {
    const fx = gitFixture('dc-');
    const exec = npmExec([]);
    const { installDeps } = await import('../src/workers/depCache.js');
    const wt = await createWorktree(fx.cfg, exec, card('aaaa1111'), { installDeps: false });
    for (let i = 0; i < DEP_CACHE_KEEP + 2; i++) {
      writeFileSync(path.join(wt.dir, 'frontend', 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, n: i }));
      await installDeps(fx.cfg, exec, wt.dir);
    }
    expect(readdirSync(path.join(fx.cfg.dataDir, 'depcache')).filter((d) => d.startsWith('frontend-'))).toHaveLength(DEP_CACHE_KEEP + 2);
  });
});
