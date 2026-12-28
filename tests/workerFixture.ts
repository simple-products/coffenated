import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createExec, type Exec } from '../src/exec.js';
import type { HubConfig } from '../src/types.js';
import { SANDBOX_EXEC } from '../src/workers/seatbelt.js';

/** Plain git in a temp dir (test-only). */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export interface ExecCall {
  cmd: string;
  args: string[];
  cwd: string;
}

/**
 * Real git; `npm`, `npx` and the frontend-smoke `node` script faked to succeed (checks report a clean pass). A Seatbelt-wrapped call
 * (`sandbox-exec -p <profile> npx …`) is recorded as is, then unwrapped. `onNpx` runs for each npx call; a test run
 * reports one failed test while `testsFail` returns true.
 */
export function fakeNpmExec(
  calls: ExecCall[], onNpx?: (args: string[], cwd: string) => void, testsFail?: () => boolean,
): Exec {
  const real = createExec();
  const ok = { code: 0, stdout: '', stderr: '', timedOut: false };
  return async (rawCmd, rawArgs, opts) => {
    calls.push({ cmd: rawCmd, args: rawArgs, cwd: opts.cwd });
    const wrapped = rawCmd === SANDBOX_EXEC;
    const cmd = wrapped ? (rawArgs[2] as string) : rawCmd;
    const args = wrapped ? rawArgs.slice(3) : rawArgs;
    if (cmd === 'npm') return ok;
    if (cmd === 'node' && args[0]?.endsWith('frontendSmoke.ts')) return { ...ok, stdout: 'SMOKE {"problems":[]}\n' };
    if (cmd === 'npx') onNpx?.(args, opts.cwd);
    if (cmd !== 'npx') return real(cmd, args, opts);
    if (args[0] === 'eslint') return { ...ok, stdout: '[]' };
    const out = args.find((a) => a.startsWith('--outputFile='));
    const failed = out && testsFail?.() ? 1 : 0;
    if (out) writeFileSync(out.slice('--outputFile='.length), JSON.stringify({ numPassedTests: 1, numFailedTests: failed }));
    return ok;
  };
}

export interface GitFixture {
  root: string;
  origin: string;
  work: string;
  cfg: HubConfig;
  originMain: () => string;
  originRefs: () => string[];
}

/** A bare origin with one commit on main and a marker-guarded observed clone of it. */
export function gitFixture(prefix: string): GitFixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const observed = path.join(root, 'observed');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, work);
  git(work, 'checkout', '-B', 'main');
  writeFileSync(path.join(work, 'CLAUDE.md'), 'RULES');
  mkdirSync(path.join(work, 'frontend'));
  writeFileSync(path.join(work, 'frontend', 'package-lock.json'), '{}');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'one');
  git(work, 'push', 'origin', 'main');
  git(root, 'clone', origin, observed);
  writeFileSync(path.join(observed, '.git', 'hub-observed'), 'x');
  const budget = { maxTokensPerRun: 100_000, maxTokensPerAgent: 50_000, timeoutMs: 5000 };
  const cfg: HubConfig = {
    projectId: 'example',
    services: [],
    observedRepoPath: observed, observedBranch: 'main', observedRemote: null, workerSlots: 1, dataDir: path.join(root, 'data'),
    claudeBin: 'claude', contextFiles: ['CLAUDE.md'], secretEnvFiles: [],
    budgets: { smoke: budget, light: budget, full: budget, worker: budget, onboard: budget, learn: budget },
    dashboard: { host: '127.0.0.1', port: 0 },
    release: { minDaysBetween: 7 },
    scratchDb: null,
  };
  return {
    root, origin, work, cfg,
    originMain: () => git(origin, 'rev-parse', 'refs/heads/main').trim(),
    originRefs: () => git(origin, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean),
  };
}
