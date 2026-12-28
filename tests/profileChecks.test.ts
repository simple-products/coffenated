import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Exec, ExecResult } from '../src/exec.js';
import { loadProfile, packageDirs, packagesForPaths, parseProfile, ProfileError, DEFAULT_PROFILE } from '../src/projects/profile.js';
import { isProjectStateKey } from '../src/projects/state.js';
import { parseJunit, runChecks, runChecksWithRerun } from '../src/reporter/checks.js';
import { cacheName } from '../src/workers/depCache.js';

const ok = (stdout = '', code: number | null = 0): ExecResult => ({ code, stdout, stderr: '', timedOut: false });

const JUNIT_FAIL = `<?xml version="1.0"?>
<testsuites><testsuite name="pytest" tests="4">
  <testcase classname="tests.test_rates" name="test_round" time="0.1"/>
  <testcase classname="tests.test_rates" name="test_tax &amp; vat"><failure message="assert 1 == 2">trace</failure></testcase>
  <testcase classname="tests.test_io" name="test_skip"><skipped/></testcase>
  <testcase classname="tests.test_io" name="test_read"><error message="boom"/></testcase>
</testsuite></testsuites>`;

const PY = parseProfile({
  id: 'geo', name: 'Geo', noCheckSuffixes: ['.md'],
  packages: [
    { id: 'api', dir: 'services/api', checks: [
      { name: 'lint', kind: 'lint', cmd: 'ruff', args: ['check', '.'], parser: 'exit-code' },
      { name: 'tests', kind: 'tests', cmd: 'pytest', args: ['-q', '--junitxml={out}'], parser: 'junit-xml' },
    ] },
    { id: 'web', dir: '.', checks: [{ name: 'build', kind: 'build', cmd: 'make', args: ['build'], parser: 'exit-code' }] },
  ],
});

describe('profile checks', () => {
  it('parses checks and keeps the default profile round-trippable', () => {
    expect(PY.packages[0]?.checks.map((c) => c.name)).toEqual(['lint', 'tests']);
    expect(parseProfile(JSON.parse(JSON.stringify(DEFAULT_PROFILE)))).toEqual(DEFAULT_PROFILE);
  });

  it('refuses unsafe or inconsistent checks', () => {
    const pkg = (check: Record<string, unknown>) => ({ id: 'x', name: 'x', packages: [{ id: 'a', dir: 'a', checks: [check] }] });
    const good = { name: 'lint', kind: 'lint', cmd: 'ruff', args: ['check'], parser: 'exit-code' };
    expect(() => parseProfile(pkg(good))).not.toThrow();
    for (const bad of [
      { ...good, cmd: '/bin/sh' },
      { ...good, cmd: 'ruff; rm -rf ~' },
      { ...good, cmd: '..\\evil' },
      { ...good, kind: 'magic' },
      { ...good, parser: 'regex' },
      { ...good, name: 'Lint' },
      { ...good, kind: 'tests', name: 'unit' },
      { ...good, kind: 'lint', name: 'lint-tests' },
      { name: 'tests', kind: 'tests', cmd: 'pytest', args: [], parser: 'junit-xml' },
      { ...good, needs: 'build' },
      { ...good, timeoutMs: 10 },
    ]) expect(() => parseProfile(pkg(bad)), JSON.stringify(bad)).toThrow(ProfileError);
    const twice = { id: 'x', name: 'x', packages: [{ id: 'a', dir: 'a', checks: [good, good] }] };
    expect(() => parseProfile(twice)).toThrow(/listed twice/);
  });

  it('a root package owns only what no other package owns', () => {
    expect(packagesForPaths(['services/api/app.py'], PY)).toEqual(['api']);
    expect(packagesForPaths(['Makefile', 'src/main.ts'], PY)).toEqual(['web']);
    expect(packagesForPaths(['README.md'], PY)).toEqual([]);
    expect(packageDirs(PY)).toEqual(['services/api', '.']);
  });

  it('reads JUnit XML: failures and errors fail, skipped is not counted, names kept', () => {
    expect(parseJunit(JUNIT_FAIL)).toEqual({
      errors: null, passed: 1, failed: 2,
      failedTests: ['tests.test_rates > test_tax & vat', 'tests.test_io > test_read'],
    });
    expect(parseJunit('<testsuite tests="1"><testcase name="a"/></testsuite>')).toEqual({ errors: null, passed: 1, failed: 0 });
    expect(parseJunit('not xml')).toBeNull();
  });

  it('runs a non-TypeScript project from its profile', async () => {
    const calls: string[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      calls.push(`${path.relative('/repo', opts.cwd).split(path.sep).join('/') || '.'}: ${cmd} ${args.join(' ')}`);
      if (cmd === 'pytest') {
        const out = (args.find((a) => a.startsWith('--junitxml=')) as string).slice('--junitxml='.length);
        fs.writeFileSync(out, JUNIT_FAIL);
        return ok('', 1);
      }
      if (cmd === 'ruff') return ok('All checks passed!');
      return ok('', 2);
    };
    const r = await runChecks('/repo', exec, { profile: PY });
    expect(calls.map((c) => c.replace(/--junitxml=\S+/, '--junitxml=<out>'))).toEqual([
      'services/api: ruff check .', 'services/api: pytest -q --junitxml=<out>', '.: make build',
    ]);
    expect(r.results.map((c) => [c.name, c.kind, c.status])).toEqual([
      ['api-lint', 'lint', 'pass'], ['api-tests', 'tests', 'fail'], ['web-build', 'build', 'fail'],
    ]);
    expect(r.testsFailed).toBe(2);
    expect(r.testsPassed).toBe(1);
  });

  it('reruns only the failed test checks', async () => {
    let pytest = 0;
    const seen: string[] = [];
    const exec: Exec = async (cmd, args) => {
      seen.push(cmd);
      if (cmd !== 'pytest') return ok();
      pytest++;
      const out = (args.find((a) => a.startsWith('--junitxml=')) as string).slice('--junitxml='.length);
      fs.writeFileSync(out, pytest === 1 ? JUNIT_FAIL : '<testsuite><testcase name="a"/></testsuite>');
      return ok('', pytest === 1 ? 1 : 0);
    };
    const { report, rerun } = await runChecksWithRerun('/repo', exec, { profile: PY });
    expect(rerun).toBe(true);
    expect(seen).toEqual(['ruff', 'pytest', 'make', 'pytest']);
    expect(report.results.find((c) => c.name === 'api-tests')).toMatchObject({ status: 'pass', rerun: true });
  });

  it('only runs a package\'s checks when asked for its packages', async () => {
    const seen: string[] = [];
    const exec: Exec = async (cmd) => { seen.push(cmd); return ok(); };
    await runChecks('/repo', exec, { profile: PY, packages: ['web'] });
    expect(seen).toEqual(['make']);
  });
});

describe('loadProfile', () => {
  it('defaults when absent, validates when present', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-profile-'));
    try {
      const file = path.join(dir, 'profile.json');
      expect(loadProfile(file)).toBe(DEFAULT_PROFILE);
      fs.writeFileSync(file, JSON.stringify({ id: 'geo', name: 'Geo', packages: [{ id: 'api', dir: 'api' }] }));
      expect(loadProfile(file).packages).toEqual([{ id: 'api', dir: 'api', checks: [] }]);
      fs.writeFileSync(file, '{ nope');
      expect(() => loadProfile(file)).toThrow(/not valid JSON/);
      fs.writeFileSync(file, JSON.stringify({ id: 'geo', name: 'Geo', packages: [{ id: 'api', dir: '../x' }] }));
      expect(() => loadProfile(file)).toThrow(/unsafe dir/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dependency installs follow the profile', () => {
  it('names cache entries safely for nested and root packages', () => {
    expect(cacheName('frontend')).toBe('frontend');
    expect(cacheName('services/api')).toBe('services__api');
    expect(cacheName('.')).toBe('root');
  });

  it('keeps the installed-lockfile marker per project', () => {
    expect(isProjectStateKey('deps_hash_frontend')).toBe(true);
  });
});
