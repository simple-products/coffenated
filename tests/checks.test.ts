import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubStoppingError, markShuttingDown, resetShuttingDown, type Exec, type ExecResult } from '../src/exec.js';
import {
  formatCheckReport, packagesToCheck, runChecks, runChecksWithRerun, SMOKE_BY_DEFAULT, summarizeChecks, TEST_WORKERS,
} from '../src/reporter/checks.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'checks');
const fx = (n: string): string => fs.readFileSync(path.join(FIX, n), 'utf8');
const ok = (stdout = '', code = 0): ExecResult => ({ code, stdout, stderr: '', timedOut: false });

type Override = (key: string, outFile: string | undefined) => ExecResult | undefined;

function fakeExec(override: Override = () => undefined): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    const key = `${path.basename(opts.cwd)} ${args.join(' ')}`;
    calls.push(key);
    expect(cmd).toBe(args[0]?.endsWith('frontendSmoke.ts') ? 'node' : 'npx');
    expect(opts.env?.CI).toBe('1');
    const outArg = args.find((a) => a.startsWith('--outputFile='));
    const outFile = outArg?.slice('--outputFile='.length);
    const o = override(key, outFile);
    if (o) return o;
    if (args[0] === 'eslint') return ok(fx('eslint-clean.json'));
    if (args[0] === 'tsc') return ok('');
    if (args[0] === 'vitest' && outFile) {
      fs.writeFileSync(outFile, fx('vitest.json'));
      return ok();
    }
    if (args[0]?.endsWith('frontendSmoke.ts')) return ok('frontend-smoke pass (/login)\nSMOKE {"problems":[]}\n');
    if (args[0] === 'jest' && outFile) {
      fs.writeFileSync(outFile, fx('jest.json'));
      return ok();
    }
    return ok();
  };
  return { exec, calls };
}

describe('runChecks', () => {
  it('frontend-smoke is off unless asked for (Chrome cannot start in the check sandbox yet)', async () => {
    const { exec } = fakeExec();
    const r = await runChecks('/repo/x', exec);
    expect(SMOKE_BY_DEFAULT).toBe(false);
    expect(r.results.map((c) => c.name)).not.toContain('frontend-smoke');
    expect(r.results.map((c) => c.name)).toContain('frontend-build');
  });

  it('all pass: eight results in order, totals summed', async () => {
    const { exec, calls } = fakeExec();
    const r = await runChecks('/repo/x', exec, { smoke: true });
    expect(r.results.map((c) => c.name)).toEqual([
      'frontend-lint',
      'frontend-typecheck',
      'frontend-tests',
      'frontend-build',
      'frontend-smoke',
      'backend-lint',
      'backend-typecheck',
      'backend-tests',
    ]);
    expect(r.results.every((c) => c.status === 'pass')).toBe(true);
    expect(r.testsPassed).toBe(165);
    expect(r.testsFailed).toBe(0);
    expect(calls[0]).toBe('frontend eslint . --format json');
    expect(calls[3]).toBe('frontend vite build');
    expect(calls[4]).toMatch(/^frontend \S+frontendSmoke\.ts dist$/);
    expect(calls[5]).toBe('backend eslint src --format json');
  });

  it('each test run is capped at TEST_WORKERS processes (several slots share the machine)', async () => {
    const { exec, calls } = fakeExec();
    await runChecks('/repo/x', exec);
    const runs = calls.filter((c) => / (vitest|jest) /.test(c));
    expect(runs).toHaveLength(2);
    for (const c of runs) expect(c).toContain(`--maxWorkers=${TEST_WORKERS}`);
  });

  it('a failing test run names its failed tests (at most 5), including suites that failed to load', async () => {
    const out = JSON.stringify({
      numPassedTests: 10, numFailedTests: 2,
      testResults: [
        { name: '/repo/x/frontend/src/a.test.tsx', status: 'failed', message: 'Transform failed: x is not defined\nat …',
          assertionResults: [] },
        { name: '/repo/x/frontend/src/b.test.tsx', status: 'failed',
          assertionResults: [{ status: 'passed', fullName: 'B ok' }, { status: 'failed', fullName: 'B renders the chart' }] },
      ],
    });
    const { exec } = fakeExec((key, outFile) => {
      if (key.includes('vitest') && outFile) {
        fs.writeFileSync(outFile, out);
        return ok('', 1);
      }
      return undefined;
    });
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'] });
    const t = r.results.find((c) => c.name === 'frontend-tests');
    expect(t?.status).toBe('fail');
    expect(t?.failedTests).toEqual(['src/a.test.tsx: Transform failed: x is not defined', 'B renders the chart']);
    expect(summarizeChecks(r, false)).toBe(
      'checks failed: frontend-tests (2 failed: src/a.test.tsx: Transform failed: x is not defined; B renders the chart)');
  });

  it('runChecksWithRerun checks the packages whose test suites alone failed once more', async () => {
    let runs = 0;
    const { exec, calls } = fakeExec((key, outFile) => {
      if (key.includes('jest') && outFile && runs++ === 0) {
        fs.writeFileSync(outFile, JSON.stringify({ numPassedTests: 1, numFailedTests: 1 }));
        return ok('', 1);
      }
      return undefined;
    });
    const { report, rerun } = await runChecksWithRerun('/repo/x', exec, {});
    expect(rerun).toBe(true);
    expect(summarizeChecks(report, rerun)).toBe('checks passed (tests passed on a rerun)');
    // The rerun covers backend only.
    expect(calls.filter((c) => c.includes(' jest '))).toHaveLength(2);
    expect(calls.filter((c) => c.includes(' vitest '))).toHaveLength(1);
    const be = report.results.find((c) => c.name === 'backend-tests');
    expect(be).toMatchObject({ status: 'pass', rerun: true, flakyTests: ['1 unnamed failing tests'] });
  });

  const failing = (...names: string[]): string => JSON.stringify({
    numPassedTests: 1, numFailedTests: names.length,
    testResults: [{ name: '/repo/x/frontend/src/a.test.tsx', status: 'failed',
      assertionResults: names.map((fullName) => ({ status: 'failed', fullName })) }],
  });

  it('runChecksWithRerun names the tests that failed once and passed on the rerun as flaky', async () => {
    let runs = 0;
    const { exec } = fakeExec((key, outFile) => {
      if (!key.includes('vitest') || !outFile) return undefined;
      fs.writeFileSync(outFile, runs++ === 0 ? failing('A flakes', 'B breaks') : failing('B breaks'));
      return ok('', 1);
    });
    const { report } = await runChecksWithRerun('/repo/x', exec, { packages: ['frontend'] });
    const fe = report.results.find((c) => c.name === 'frontend-tests');
    expect(fe).toMatchObject({ status: 'fail', rerun: true, failedTests: ['B breaks'], flakyTests: ['A flakes'] });
  });

  it('runChecksWithRerun marks nothing flaky when the same tests fail again', async () => {
    const { exec } = fakeExec((key, outFile) => {
      if (!key.includes('vitest') || !outFile) return undefined;
      fs.writeFileSync(outFile, failing('B breaks'));
      return ok('', 1);
    });
    const { report } = await runChecksWithRerun('/repo/x', exec, { packages: ['frontend'] });
    const fe = report.results.find((c) => c.name === 'frontend-tests');
    expect(fe).toMatchObject({ status: 'fail', rerun: true, failedTests: ['B breaks'] });
    expect(fe?.flakyTests).toBeUndefined();
  });

  it('eslint errorCount summed -> fail', async () => {
    const { exec } = fakeExec((k) => (k.startsWith('frontend eslint') ? ok(fx('eslint-errors.json'), 1) : undefined));
    const r = await runChecks('/repo/x', exec);
    expect(r.results[0]).toMatchObject({ name: 'frontend-lint', status: 'fail', errors: 5 });
  });

  it('tsc error lines counted -> fail', async () => {
    const { exec } = fakeExec((k) => (k.startsWith('backend tsc') ? ok(fx('tsc-errors.txt'), 2) : undefined));
    const r = await runChecks('/repo/x', exec, { smoke: true });
    expect(r.results[6]).toMatchObject({ name: 'backend-typecheck', status: 'fail', errors: 2 });
  });

  it('timeout -> error with null counts excluded from totals', async () => {
    const { exec } = fakeExec((k) =>
      k.startsWith('frontend vitest') ? { code: null, stdout: '', stderr: '', timedOut: true } : undefined,
    );
    const r = await runChecks('/repo/x', exec);
    expect(r.results[2]).toMatchObject({ name: 'frontend-tests', status: 'error', passed: null, failed: null });
    expect(r.testsPassed).toBe(45);
  });

  it('garbage eslint stdout -> error', async () => {
    const { exec } = fakeExec((k) => (k.startsWith('frontend eslint') ? ok('not json') : undefined));
    const r = await runChecks('/repo/x', exec);
    expect(r.results[0]).toMatchObject({ status: 'error', errors: null });
  });

  it('missing test output file -> error; zero errors with nonzero exit -> error', async () => {
    const { exec } = fakeExec((k) => {
      if (k.startsWith('backend jest')) return ok('', 1);
      if (k.startsWith('frontend eslint')) return ok(fx('eslint-clean.json'), 2);
      return undefined;
    });
    const r = await runChecks('/repo/x', exec, { smoke: true });
    expect(r.results[7]).toMatchObject({ status: 'error', passed: null });
    expect(r.results[0]).toMatchObject({ status: 'error' });
  });

  it('tail is capped at 2000 chars and temp files are cleaned', async () => {
    const dirs: string[] = [];
    const { exec } = fakeExec((k, f) => {
      if (f) dirs.push(path.dirname(f));
      return k.startsWith('frontend tsc') ? ok('x'.repeat(5000), 0) : undefined;
    });
    const r = await runChecks('/repo/x', exec);
    expect(r.results[1]?.tail.length).toBe(2000);
    expect(dirs.length).toBeGreaterThan(0);
    for (const d of dirs) expect(fs.existsSync(path.join(d, 'fe.json'))).toBe(false);
  });
});

describe('errored checks record how the command ended', () => {
  const silent = (over: Partial<ExecResult>): ExecResult => ({ code: null, stdout: '', stderr: '', timedOut: false, ...over });
  const only = (k: string, prefix: string, res: ExecResult): ExecResult | undefined => (k.startsWith(prefix) ? res : undefined);

  it('a timeout with no output says it timed out, never an empty tail', async () => {
    const { exec } = fakeExec((k) => only(k, 'frontend tsc', silent({ timedOut: true, signal: 'SIGTERM' })));
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'], timeoutMs: 600_000 });
    expect(r.results[1]).toMatchObject({ name: 'frontend-typecheck', status: 'error' });
    expect(r.results[1]?.tail).toBe('timed out after 600 s (killed)\nno stdout or stderr');
  });

  it('a check killed by a signal names the signal; a killed build is an error, not a failure', async () => {
    const { exec } = fakeExec((k) =>
      only(k, 'frontend vitest', silent({ signal: 'SIGKILL' })) ?? only(k, 'frontend vite build', silent({ signal: 'SIGKILL' })));
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'] });
    expect(r.results[2]).toMatchObject({ name: 'frontend-tests', status: 'error', tail: 'killed by SIGKILL\nno stdout or stderr' });
    expect(r.results[3]).toMatchObject({ name: 'frontend-build', status: 'error', tail: 'killed by SIGKILL\nno stdout or stderr' });
  });

  it('a non-zero exit records the exit code and the last 20 stderr lines', async () => {
    const stderr = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
    const { exec } = fakeExec((k) => only(k, 'frontend tsc', silent({ code: 1, stderr })));
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'] });
    const tail = r.results[1]?.tail ?? '';
    expect(tail.split('\n').slice(0, 3)).toEqual(['exit code 1', 'stderr:', 'line 11']);
    expect(tail.endsWith('line 30')).toBe(true);
    expect(tail).not.toContain('line 10\n');
  });

  it('a spawn failure (no exit code) keeps its error message', async () => {
    const { exec } = fakeExec((k) => only(k, 'frontend vite build', silent({ stderr: 'spawn npx ENOENT' })));
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'] });
    expect(r.results[3]).toMatchObject({
      status: 'error', tail: 'did not start or exit (no exit code)\nstderr:\nspawn npx ENOENT',
    });
  });

  it('an errored tail stays within 2000 chars and keeps the outcome line', async () => {
    const { exec } = fakeExec((k) => only(k, 'frontend tsc', silent({ code: 2, stderr: 'y'.repeat(5000) })));
    const r = await runChecks('/repo/x', exec, { packages: ['frontend'] });
    expect(r.results[1]?.tail.length).toBeLessThanOrEqual(2000);
    expect(r.results[1]?.tail.startsWith('exit code 2\n')).toBe(true);
  });
});

describe('frontend-build and frontend-smoke', () => {
  const isSmoke = (k: string): boolean => /frontendSmoke\.ts/.test(k);

  it('a failed build fails frontend-build and skips the smoke (a stale dist proves nothing)', async () => {
    const { exec, calls } = fakeExec((k) => (k.startsWith('frontend vite build') ? ok('error during build', 1) : undefined));
    const r = await runChecks('/repo/x', exec, { smoke: true });
    expect(r.results[3]).toMatchObject({ name: 'frontend-build', status: 'fail' });
    expect(r.results[4]).toMatchObject({ name: 'frontend-smoke', status: 'error', tail: 'skipped: frontend-build did not pass' });
    expect(calls.some(isSmoke)).toBe(false);
  });

  it('page errors or a blank #root (exit 1) fail frontend-smoke with the problem count', async () => {
    const out = '- pageerror: ReferenceError: global is not defined\n- #root is blank (nothing rendered)\n'
      + 'SMOKE {"problems":["pageerror: ReferenceError: global is not defined","#root is blank (nothing rendered)"]}\n';
    const { exec } = fakeExec((k) => (isSmoke(k) ? ok(out, 1) : undefined));
    const r = await runChecks('/repo/x', exec, { smoke: true });
    expect(r.results[4]).toMatchObject({ name: 'frontend-smoke', status: 'fail', errors: 2 });
    expect(r.results[4]?.tail).toContain('global is not defined');
    expect(formatCheckReport(r)).toContain('frontend-smoke fail 2 errors');
  });

  it('a smoke that could not run (no Chrome: exit 2) or printed no result is an error, not a pass', async () => {
    for (const res of [ok('SMOKE {"problems":["could not start Chrome"]}', 2), ok('', 0), ok('SMOKE nope', 1)]) {
      const { exec } = fakeExec((k) => (isSmoke(k) ? res : undefined));
      const r = await runChecks('/repo/x', exec, { smoke: true });
      expect(r.results[4]).toMatchObject({ name: 'frontend-smoke', status: 'error' });
    }
  });

  it('runs only with the frontend package', async () => {
    const { exec, calls } = fakeExec();
    await runChecks('/repo', exec, { packages: ['backend'] });
    expect(calls.some((c) => c.includes('vite build') || isSmoke(c))).toBe(false);
  });
});

describe('formatCheckReport', () => {
  it('one line per check', async () => {
    const { exec } = fakeExec((k) => (k.startsWith('frontend eslint') ? ok(fx('eslint-errors.json'), 1) : undefined));
    const text = formatCheckReport(await runChecks('/repo/x', exec, { smoke: true }));
    expect(text).toContain('frontend-tests pass 120 passed 0 failed');
    expect(text).toContain('frontend-lint fail 5 errors');
    expect(text.split('\n').length).toBe(8);
    expect(text).toContain('frontend-smoke pass 0 errors');
  });
});

describe('runChecks while the hub is stopping', () => {
  it('throws HubStoppingError before the next check once the flag is set', async () => {
    let n = 0;
    const { exec } = fakeExec(() => {
      n += 1;
      if (n === 2) markShuttingDown();
      return undefined;
    });
    try {
      await expect(runChecks('/repo/x', exec)).rejects.toBeInstanceOf(HubStoppingError);
      expect(n).toBe(2);
    } finally {
      resetShuttingDown();
    }
  });
});

describe('packagesToCheck', () => {
  it('skips the code checks for a docs-only change', () => {
    expect(packagesToCheck(['docs/plans/x.md', 'README.md', 'frontend/README.md'])).toEqual([]);
  });
  it('checks only the package a change touches', () => {
    expect(packagesToCheck(['backend/src/a.ts', 'docs/y.md'])).toEqual(['backend']);
    expect(packagesToCheck(['frontend/src/a.tsx'])).toEqual(['frontend']);
    expect(packagesToCheck(['frontend/src/a.tsx', 'backend/src/b.ts'])).toEqual(['frontend', 'backend']);
  });
  it('checks both for anything else (shared config, e2e, root files)', () => {
    expect(packagesToCheck(['e2e/tests/auth.spec.ts'])).toEqual(['frontend', 'backend']);
    expect(packagesToCheck(['docker-compose.yml'])).toEqual(['frontend', 'backend']);
  });
});

describe('runChecks packages option', () => {
  it('runs only the checks of the given packages', async () => {
    const { exec, calls } = fakeExec();
    const r = await runChecks('/repo', exec, { packages: ['backend'] });
    expect(r.results.map((x) => x.name)).toEqual(['backend-lint', 'backend-typecheck', 'backend-tests']);
    expect(calls.every((c) => c.startsWith('backend '))).toBe(true);
  });
  it('runs nothing for an empty list', async () => {
    const { exec, calls } = fakeExec();
    const r = await runChecks('/repo', exec, { packages: [] });
    expect(r.results).toEqual([]);
    expect(calls).toEqual([]);
  });
});
