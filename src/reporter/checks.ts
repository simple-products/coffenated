import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SMOKE_MARKER } from './frontendSmoke.js';
import { assertNotShuttingDown, commandEnv, type Exec, type ExecResult } from '../exec.js';
import { sandboxed, sandboxEnv, type SandboxPolicy } from '../workers/seatbelt.js';
import { DEFAULT_PROFILE, packagesForPaths, type CheckKind, type CheckParser, type ProjectProfile } from '../projects/profile.js';

/** `<package>-<check>` from the project profile, e.g. `frontend-lint`. */
export type CheckName = string;

export interface CheckResult {
  name: CheckName;
  kind: CheckKind;
  status: 'pass' | 'fail' | 'error';
  errors: number | null;
  passed: number | null;
  failed: number | null;
  /** Test runs that failed: what failed (see Counts.failedTests). */
  failedTests?: string[];
  /** Set by runChecksWithRerun on a test check it ran twice: this result is the rerun's. */
  rerun?: boolean;
  /** Tests that failed on the first run and passed on the rerun (runChecksWithRerun). */
  flakyTests?: string[];
  durationMs: number;
  tail: string;
}

export interface CheckReport {
  results: CheckResult[];
  testsPassed: number;
  testsFailed: number;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const TAIL_CHARS = 2000;

interface Counts {
  errors: number | null;
  passed: number | null;
  failed: number | null;
  /** Test runs: the failed tests (or suites that failed to load), at most FAILED_NAMES_KEPT. */
  failedTests?: string[];
}
const FAILED_NAMES_KEPT = 5;
const NO_COUNTS: Counts = { errors: null, passed: null, failed: null };

function parseEslint(res: ExecResult): Counts | null {
  try {
    const data: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(data)) return null;
    let errors = 0;
    for (const f of data as Array<{ errorCount?: unknown }>) {
      if (typeof f?.errorCount !== 'number') return null;
      errors += f.errorCount;
    }
    return { ...NO_COUNTS, errors };
  } catch {
    return null;
  }
}

function parseTsc(res: ExecResult): Counts | null {
  const lines = `${res.stdout}\n${res.stderr}`.split('\n');
  const errors = lines.filter((l) => /error TS\d+:/.test(l)).length;
  // A non-zero exit with no recognisable TS errors (e.g. npx failure) is not a parsed result.
  if (errors === 0 && res.code !== 0) return null;
  return { ...NO_COUNTS, errors };
}

interface TestFileResult {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: Array<{ status?: string; fullName?: string; title?: string }>;
}

/** Failed test names from a jest/vitest JSON report; a suite that failed without running tests gives its file. */
function failedNames(results: TestFileResult[], cwd: string): string[] {
  const names: string[] = [];
  for (const r of results) {
    const failed = (r.assertionResults ?? []).filter((a) => a.status === 'failed');
    for (const a of failed) names.push(a.fullName ?? a.title ?? '?');
    if (r.status === 'failed' && failed.length === 0) {
      const file = r.name ? path.relative(cwd, r.name).split(path.sep).join('/') : '?';
      const why = (r.message ?? '').split('\n')[0]?.trim();
      names.push(why ? `${file}: ${why.slice(0, 120)}` : file);
    }
  }
  return names.slice(0, FAILED_NAMES_KEPT);
}

function parseTestFile(file: string, cwd: string): Counts | null {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      numPassedTests?: unknown; numFailedTests?: unknown; testResults?: TestFileResult[];
    };
    if (typeof data.numPassedTests !== 'number' || typeof data.numFailedTests !== 'number') return null;
    const counts: Counts = { errors: null, passed: data.numPassedTests, failed: data.numFailedTests };
    const names = failedNames(Array.isArray(data.testResults) ? data.testResults : [], cwd);
    return names.length ? { ...counts, failedTests: names } : counts;
  } catch {
    return null;
  }
}

/** The problem count from frontendSmoke's last `SMOKE {...}` line. */
function parseSmoke(res: ExecResult): Counts | null {
  const line = res.stdout.split('\n').reverse().find((l) => l.startsWith(SMOKE_MARKER));
  if (!line) return null;
  try {
    const data = JSON.parse(line.slice(SMOKE_MARKER.length)) as { problems?: unknown };
    return Array.isArray(data.problems) ? { ...NO_COUNTS, errors: data.problems.length } : null;
  } catch {
    return null;
  }
}

function tailOf(res: ExecResult): string {
  return `${res.stdout}${res.stderr}`.slice(-TAIL_CHARS);
}

const ERROR_TAIL_LINES = 20;

/** How the command ended: timeout, signal or exit code. */
function outcomeOf(res: ExecResult, timeoutMs: number): string {
  if (res.timedOut) return `timed out after ${Math.round(timeoutMs / 1000)} s (killed)`;
  if (res.signal) return `killed by ${res.signal}`;
  return res.code === null ? 'did not start or exit (no exit code)' : `exit code ${res.code}`;
}

function lastLines(text: string): string {
  return text.trimEnd().split('\n').slice(-ERROR_TAIL_LINES).join('\n');
}

/**
 * Tail of an errored check: never empty. How it ended, then the last stderr lines (stdout when stderr is
 * empty), so a check that printed nothing still says whether it timed out, was killed or exited non-zero.
 */
function errorTailOf(res: ExecResult, timeoutMs: number): string {
  const head = outcomeOf(res, timeoutMs);
  const body = res.stderr.trim()
    ? `stderr:\n${lastLines(res.stderr)}`
    : res.stdout.trim() ? `stdout:\n${lastLines(res.stdout)}` : 'no stdout or stderr';
  return `${head}\n${body.slice(-(TAIL_CHARS - head.length - 1))}`;
}

/** frontendSmoke.ts next to this file; plain `node` runs it (type stripping, node: imports only). */
const SMOKE_SCRIPT = fileURLToPath(new URL('./frontendSmoke.ts', import.meta.url));

/**
 * Test processes per suite run. Several worker slots (and the integration checks) run suites at once on one machine;
 * at the runners' default (one per core) three runs overload it and tests time out.
 */
export const TEST_WORKERS = 3;

/**
 * Optional checks (the frontend smoke) run only when asked (`smoke: true`): headless Chrome is killed on start inside
 * the worker check sandbox (Seatbelt), which would fail every frontend card. Turn it on once Chrome starts there.
 */
export const SMOKE_BY_DEFAULT = false;

/** One check of one package, ready to run. */
interface Spec {
  /** `<package>-<check>`, e.g. `frontend-lint`. */
  name: CheckName;
  pkg: string;
  dir: string;
  kind: CheckKind;
  cmd: string;
  args: (outFile: string) => string[];
  parser: CheckParser;
  /** Full name of a check that must pass first. */
  needs?: CheckName;
  timeoutMs?: number;
}

function fill(arg: string, outFile: string): string {
  return arg.replaceAll('{out}', outFile).replaceAll('{testWorkers}', String(TEST_WORKERS)).replaceAll('{smokeScript}', SMOKE_SCRIPT);
}

/** The profile's checks for `packages` (default all), optional ones only with `smoke`, limited to `only` names. */
function specsOf(profile: ProjectProfile, packages: string[] | undefined, smoke: boolean, only: string[] | undefined): Spec[] {
  return profile.packages
    .filter((p) => !packages || packages.includes(p.id))
    .flatMap((p) => p.checks.filter((c) => smoke || !c.optional).map((c): Spec => ({
      name: `${p.id}-${c.name}`, pkg: p.id, dir: p.dir, kind: c.kind, cmd: c.cmd, parser: c.parser,
      args: (out) => c.args.map((a) => fill(a, out)),
      ...(c.needs !== undefined ? { needs: `${p.id}-${c.needs}` } : {}),
      ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
    })))
    .filter((s) => !only || only.includes(s.name));
}

const attr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrs) ?? new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`).exec(attrs);
  return m ? (m[1] as string) : null;
};

const unescapeXml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Passed/failed tests from a JUnit XML report: each <testcase>, failed when it holds <failure> or <error>. */
export function parseJunit(xml: string): Counts | null {
  if (!/<testsuites?\b/.test(xml)) return null;
  let passed = 0;
  let failed = 0;
  const names: string[] = [];
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const body = m[2] ?? '';
    if (/<skipped\b/.test(body)) continue;
    if (/<(failure|error)\b/.test(body)) {
      failed++;
      const attrs = m[1] as string;
      const cls = attr(attrs, 'classname');
      const name = attr(attrs, 'name') ?? '?';
      names.push(unescapeXml(cls ? `${cls} > ${name}` : name));
    } else {
      passed++;
    }
  }
  const counts: Counts = { errors: null, passed, failed };
  return names.length ? { ...counts, failedTests: names.slice(0, FAILED_NAMES_KEPT) } : counts;
}

function parseJunitFile(file: string): Counts | null {
  try {
    return parseJunit(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

interface Classified {
  status: CheckResult['status'];
  counts: Counts;
}

function classify(spec: Spec, res: ExecResult, outFile: string, cwd: string): Classified {
  if (res.timedOut) return { status: 'error', counts: NO_COUNTS };
  // No exit code (killed by a signal, or never started) proves nothing.
  if (spec.parser === 'exit-code') {
    return { status: res.code === 0 ? 'pass' : res.code === null ? 'error' : 'fail', counts: NO_COUNTS };
  }
  if (spec.parser === 'smoke') {
    // Exit 1 is a failed page; anything else non-zero means the smoke itself could not run.
    const parsed = parseSmoke(res);
    if (!parsed || (res.code !== 0 && res.code !== 1)) return { status: 'error', counts: NO_COUNTS };
    return { status: res.code === 0 && parsed.errors === 0 ? 'pass' : 'fail', counts: parsed };
  }
  const counts = spec.parser === 'eslint-json' ? parseEslint(res)
    : spec.parser === 'tsc' ? parseTsc(res)
      : spec.parser === 'junit-xml' ? parseJunitFile(outFile)
        : parseTestFile(outFile, cwd);
  if (!counts) return { status: 'error', counts: NO_COUNTS };
  const bad = counts.failed !== null ? counts.failed : (counts.errors ?? 0);
  if (bad > 0) return { status: 'fail', counts };
  return { status: res.code === 0 ? 'pass' : 'error', counts };
}

/** Seatbelt policy for agent-written code: see SandboxPolicy. */
export type CheckSandbox = SandboxPolicy;

async function runOne(repo: string, exec: Exec, spec: Spec, tmp: string, timeoutMs: number,
  sandbox?: CheckSandbox): Promise<CheckResult> {
  const outFile = path.join(tmp, `${spec.name}.out`);
  fs.rmSync(outFile, { force: true });
  const started = Date.now();
  const cwd = path.join(repo, spec.dir);
  const limit = spec.timeoutMs ?? timeoutMs;
  const base = { name: spec.name, kind: spec.kind };
  const call = sandbox ? sandboxed(spec.cmd, spec.args(outFile), sandbox) : { cmd: spec.cmd, args: spec.args(outFile) };
  const env = sandbox ? sandboxEnv(spec.cmd, { CI: '1' }) : commandEnv(spec.cmd, { CI: '1' });
  try {
    const res = await exec(call.cmd, call.args, { cwd, timeoutMs: limit, env });
    const { status, counts } = classify(spec, res, outFile, cwd);
    const tail = status === 'error' ? errorTailOf(res, limit) : tailOf(res);
    return { ...base, status, ...counts, durationMs: Date.now() - started, tail };
  } finally {
    fs.rmSync(outFile, { force: true });
  }
}

export type CheckPackage = string;

/**
 * Which packages a change needs checked (see packagesForPaths): with the default profile docs (any .md, docs/)
 * none, frontend/ and backend/ themselves, anything else (root config, e2e/) both.
 */
export function packagesToCheck(paths: string[], profile: ProjectProfile = DEFAULT_PROFILE): CheckPackage[] {
  return packagesForPaths(paths, profile);
}

export interface RunChecksOptions {
  timeoutMs?: number;
  tmpDir?: string;
  sandbox?: CheckSandbox;
  /** The project's checks; default DEFAULT_PROFILE. */
  profile?: ProjectProfile;
  /** Only these packages (ids); default all. */
  packages?: CheckPackage[];
  /** Only these checks (full names); default all. */
  only?: CheckName[];
  /** Also the optional checks (the frontend smoke); default SMOKE_BY_DEFAULT. */
  smoke?: boolean;
}

/**
 * Run the profile's checks (or only those of `packages`) sequentially. With `sandbox` (worker worktrees:
 * agent-written code) each command runs under macOS Seatbelt: no network beyond localhost, writes only in
 * `writableRoot` and the temp dirs, no ssh-agent/askpass variables. Throws HubStoppingError before a check when
 * the hub is stopping.
 */
export async function runChecks(repo: string, exec: Exec, opts: RunChecksOptions = {}): Promise<CheckReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tmp = opts.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hub-checks-'));
  const results: CheckResult[] = [];
  try {
    const specs = specsOf(opts.profile ?? DEFAULT_PROFILE, opts.packages, opts.smoke ?? SMOKE_BY_DEFAULT, opts.only);
    for (const spec of specs) {
      assertNotShuttingDown();
      const prereq = spec.needs && results.find((r) => r.name === spec.needs);
      if (prereq && prereq.status !== 'pass') {
        results.push({ name: spec.name, kind: spec.kind, status: 'error', ...NO_COUNTS, durationMs: 0, tail: `skipped: ${spec.needs} did not pass` });
        continue;
      }
      results.push(await runOne(repo, exec, spec, tmp, timeoutMs, opts.sandbox));
    }
  } finally {
    if (!opts.tmpDir) fs.rmSync(tmp, { recursive: true, force: true });
  }
  const sum = (k: 'passed' | 'failed'): number => results.reduce((n, r) => n + (r[k] ?? 0), 0);
  return { results, testsPassed: sum('passed'), testsFailed: sum('failed') };
}

/** Tests that failed in `first` but not in the rerun `again`; unnamed failures are counted instead. */
function flakyOf(first: CheckResult, again: CheckResult): { flakyTests?: string[] } {
  if (first.status !== 'fail' || !first.failed || again.status === 'error') return {};
  // The rerun's names are capped: a name missing from a full list may still have failed.
  if (again.status === 'fail' && (again.failedTests?.length ?? 0) >= FAILED_NAMES_KEPT) return {};
  const still = new Set(again.failedTests ?? []);
  const named = first.failedTests ?? [];
  const passed = named.filter((n) => !still.has(n));
  if (named.length === 0 && again.status === 'pass') return { flakyTests: [`${first.failed} unnamed failing tests`] };
  return passed.length ? { flakyTests: passed } : {};
}

/**
 * runChecks, and when test suites are all that failed, those suites run once more: a suite can time out while
 * worker slots and the integration checks load the machine, and a change that is fine should still pass.
 */
export async function runChecksWithRerun(
  repo: string, exec: Exec, opts: RunChecksOptions = {},
): Promise<{ report: CheckReport; rerun: boolean }> {
  const first = await runChecks(repo, exec, opts);
  const bad = first.results.filter((r) => r.status !== 'pass');
  if (bad.length === 0 || bad.some((r) => r.kind !== 'tests')) return { report: first, rerun: false };
  assertNotShuttingDown();
  const again = await runChecks(repo, exec, { ...opts, only: bad.map((r) => r.name) });
  const results = first.results.map((r) => {
    const a = again.results.find((x) => x.name === r.name);
    return a ? { ...a, rerun: true, ...flakyOf(r, a) } : r;
  });
  const sum = (k: 'passed' | 'failed'): number => results.reduce((n, r) => n + (r[k] ?? 0), 0);
  return { report: { results, testsPassed: sum('passed'), testsFailed: sum('failed') }, rerun: true };
}

/** One line: 'checks passed', or what failed (with the failed tests' names). */
export function summarizeChecks(report: CheckReport, rerun: boolean): string {
  const bad = report.results.filter((r) => r.status !== 'pass').map((r) => {
    if (!r.failed) return r.name;
    const names = r.failedTests?.length ? `: ${r.failedTests.join('; ')}` : '';
    return `${r.name} (${r.failed} failed${names})`;
  });
  if (bad.length) return `checks failed: ${bad.join(', ')}`;
  return rerun ? 'checks passed (tests passed on a rerun)' : 'checks passed';
}

/** Plain text, one line per check. */
export function formatCheckReport(r: CheckReport): string {
  return r.results
    .map((c) => {
      if (c.passed !== null && c.failed !== null) return `${c.name} ${c.status} ${c.passed} passed ${c.failed} failed`;
      if (c.errors !== null) return `${c.name} ${c.status} ${c.errors} errors`;
      return `${c.name} ${c.status}`;
    })
    .join('\n');
}
