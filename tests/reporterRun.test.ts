import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCallSpec } from '../src/claude/args.js';
import type { ClaudeRunner } from '../src/claude/runner.js';
import type { Exec } from '../src/exec.js';
import { loadModules } from '../src/modules.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createRedactor } from '../src/redact.js';
import { loadReviewers, type ReviewerRow } from '../src/reporter/reviewers.js';
import { runReview, type ReviewDeps } from '../src/reporter/run.js';
import { loadRoles } from '../src/roles.js';
import { acquireRunLock } from '../src/runLock.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { AgentCallResult, HubConfig } from '../src/types.js';

const HUB = path.join(import.meta.dirname, '..');
const FIXTURE = path.join(HUB, 'tests', 'fixtures', 'project');
const roles = loadRoles(path.join(HUB, 'agents'), path.join(FIXTURE, 'agents'));
const modules = loadModules(path.join(FIXTURE, 'modules.json'));
const reviewers = loadReviewers(path.join(FIXTURE, 'reviewers.json'), roles, modules);
const DAY = 24 * 60 * 60 * 1000;

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: '', toolCalls: [],
    usage: { input: 10, output: 5, cacheCreation: 0, cacheRead: 0 },
    costUsd: null, durationMs: 1, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '', ...over,
  };
}

interface CannedFinding { moduleId: string; key: string; severity: string }

/** A valid reply for `row`: every module, scored when the row is scored, plus the given findings. */
function reply(row: ReviewerRow, findings: CannedFinding[] = []): string {
  const scored = row.dimension === 'domain' || row.dimension === 'docs';
  const mods = row.modules.map((id) => ({
    moduleId: id,
    ...(scored ? { score: 70, reasons: `${row.role} says fine` } : {}),
    findings: findings.filter((f) => f.moduleId === id).map((f) => ({ key: f.key, severity: f.severity, title: f.key, detail: 'd' })),
  }));
  return '```json\n' + JSON.stringify({ modules: mods }) + '\n```';
}

let root: string;
let repo: string;
let sha: string;
let feFailed: number;
/** How many more vitest runs fail with feFailed tests before passing (Infinity: every run). */
let feFailRuns: number;
let feError: boolean;
let beError: boolean;
let lintErrors: number;
let overrides: Map<string, AgentCallResult>;
let findingsFor: Map<string, CannedFinding[]>;
let calls: string[];

function roleOf(spec: AgentCallSpec): string {
  return /as the (\S+) reviewer/.exec(spec.prompt)?.[1] ?? 'reporter';
}

const runner: ClaudeRunner = {
  run: vi.fn(async (spec: AgentCallSpec) => {
    const role = roleOf(spec);
    calls.push(role);
    const over = overrides.get(role);
    if (over) return over;
    if (role === 'reporter') return result({ text: 'SUMMARY TEXT' });
    const row = reviewers.find((r) => r.role === role)!;
    return result({ text: reply(row, findingsFor.get(role) ?? []) });
  }),
};

const exec: Exec = async (cmd, args) => {
  const ok = { code: 0, stdout: '', stderr: '', timedOut: false };
  if (cmd === 'git') return args.includes('rev-parse') ? { ...ok, stdout: `${sha}\n` } : ok;
  if (args[0] === 'eslint') return { ...ok, code: lintErrors ? 1 : 0, stdout: JSON.stringify([{ errorCount: lintErrors }]) };
  if (args[0] === 'vitest' && feError) return { ...ok, code: null, timedOut: true };
  if (args[0] === 'jest' && beError) return { ...ok, code: null, timedOut: true };
  if (args[0] === 'tsc' || args[0] === 'vite') return ok;
  if (args[0]?.endsWith('frontendSmoke.ts')) return { ...ok, stdout: 'SMOKE {"problems":[]}\n' };
  const out = args.find((a) => a.startsWith('--outputFile='))!.slice('--outputFile='.length);
  const failed = args[0] === 'vitest' && feFailRuns-- > 0 ? feFailed : 0;
  const assertionResults = Array.from({ length: failed }, (_, i) => ({ status: 'failed', fullName: `Chart ${i + 1} renders` }));
  const testResults = [{ name: path.join(repo, 'frontend/src/chart.test.tsx'), status: failed ? 'failed' : 'passed', assertionResults }];
  writeFileSync(out, JSON.stringify({ numPassedTests: 9, numFailedTests: failed, testResults }));
  return { ...ok, code: failed ? 1 : 0 };
};

function writeRepo(): void {
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, '.git', 'hub-observed'), 'x');
  writeFileSync(path.join(repo, 'CLAUDE.md'), 'RULES');
  mkdirSync(path.join(repo, 'frontend/src/pages'), { recursive: true });
  writeFileSync(path.join(repo, 'frontend/src/App.tsx'), '<Route path="/a" element={<A/>} />\n<Route path="/b" element={ph("b")} />\n');
  writeFileSync(path.join(repo, 'frontend/src/pages/BillingPage.tsx'), 'x');
  writeFileSync(path.join(repo, 'frontend/src/pages/Orphan.tsx'), 'x');
  writeFileSync(path.join(repo, 'frontend/src/pages/BillingPage.test.tsx'), 'BillingPage');
}

function setup(budget = { maxTokensPerRun: 100_000, maxTokensPerAgent: 50_000, timeoutMs: 5000 }) {
  const config: HubConfig = {
    projectId: 'example',
    services: [],
    observedRepoPath: repo, observedBranch: 'main', observedRemote: null, workerSlots: 1, dataDir: path.join(root, 'data'),
    claudeBin: 'claude', contextFiles: ['CLAUDE.md'], secretEnvFiles: [],
    budgets: { smoke: budget, light: budget, full: budget, worker: budget, onboard: budget, learn: budget },
    dashboard: { host: '127.0.0.1', port: 0 },
    release: { minDaysBetween: 7 },
    scratchDb: null,
  };
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const store = createTraceStore(db, r);
  const review = createReviewStore(db, r);
  const orchestrator = createOrchestrator({ config, store, runner, roles });
  const deps: ReviewDeps = { config, store, review, orchestrator, modules, reviewers, exec, now: () => Date.now() };
  const scoresOf = (runId: string | null) =>
    db.prepare('SELECT module_id, dimension, score, reasons FROM scores WHERE run_id = ?').all(runId) as
      { module_id: string; dimension: string; score: number; reasons: string }[];
  const runStatus = (runId: string | null) =>
    (db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string } | undefined)?.status;
  const runCount = () => (db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n;
  return { deps, db, store, review, scoresOf, runStatus, runCount };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'reporter-run-'));
  repo = path.join(root, 'observed');
  writeRepo();
  sha = 'aaaa1111';
  feFailed = 0;
  feFailRuns = Infinity;
  feError = false;
  beError = false;
  lintErrors = 0;
  overrides = new Map();
  findingsFor = new Map();
  calls = [];
});

describe('runReview full', () => {
  it('scores every module, writes metrics and threads the review', async () => {
    const { deps, store, scoresOf, runStatus, db } = setup();
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('ok');
    expect(out.summary).toBe('SUMMARY TEXT');
    expect(runStatus(out.runId)).toBe('ok');
    const scores = scoresOf(out.runId);
    expect(new Set(scores.map((s) => s.module_id))).toEqual(new Set([...modules.map((m) => m.id), 'project']));
    expect(scores.find((s) => s.module_id === 'admin' && s.dimension === 'domain')).toBeUndefined();
    expect(scores.find((s) => s.module_id === 'admin' && s.dimension === 'overall')).toBeDefined();
    const pipe = scores.find((s) => s.module_id === 'pricing' && s.dimension === 'domain')!;
    expect(pipe.reasons.startsWith('Unverified:')).toBe(true);
    const metrics = db.prepare('SELECT key, value FROM metrics WHERE run_id = ?').all(out.runId) as { key: string; value: number }[];
    expect(Object.fromEntries(metrics.map((m) => [m.key, m.value]))).toEqual({
      routes_built: 1, routes_total: 2, tests_passed: 18, tests_failed: 0,
    });
    const thread = store.getThread(out.runId!);
    expect(thread[0]).toMatchObject({ fromAgent: 'checks', toAgent: 'reporter' });
    const req = thread.find((m) => m.fromAgent === 'reporter' && m.toAgent === 'finance-expert')!;
    expect(req.parentId).toBe(thread[0]!.messageId);
    expect(store.getState('last_reviewed_sha')).toBe(sha);
    expect(store.getState('last_full_at')).not.toBeNull();
    expect(store.getState('last_po_at')).not.toBeNull();
    expect(calls).toContain('product-owner');
  });

  it('adds an unmapped-files finding', async () => {
    const { deps, review } = setup();
    await runReview(deps, 'full', 'test');
    const f = review.openFindings().find((x) => x.fingerprint === 'reporter:unmapped-files')!;
    expect(f).toMatchObject({ moduleId: 'project', agent: 'reporter', severity: 'low' });
    expect(f.detail).toContain('frontend/src/pages/Orphan.tsx');
  });

  it('carries security scores and keeps findings open when security replies with prose', async () => {
    const { deps, review, scoresOf } = setup();
    findingsFor.set('security', [{ moduleId: 'billing', key: 'sql-injection', severity: 'high' }]);
    const first = await runReview(deps, 'full', 'test');
    expect(scoresOf(first.runId).find((s) => s.module_id === 'billing' && s.dimension === 'security')!.score).toBe(80);
    overrides.set('security', result({ text: 'I looked around and all seems fine.' }));
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('partial');
    const sec = scoresOf(out.runId).filter((s) => s.dimension === 'security' && s.module_id !== 'project');
    expect(sec).toHaveLength(modules.length);
    expect(sec.every((s) => s.reasons.startsWith('Carried from '))).toBe(true);
    expect(sec.find((s) => s.module_id === 'billing')!.score).toBe(80);
    expect(review.openFindings().map((f) => f.fingerprint)).toContain('security:sql-injection');
  });

  it('treats a module an ok reviewer omitted as not reviewed by it', async () => {
    const { deps, review, scoresOf } = setup();
    findingsFor.set('finance-expert', [{ moduleId: 'pricing', key: 'rounding', severity: 'medium' }]);
    await runReview(deps, 'full', 'test');
    const ff = reviewers.find((r) => r.role === 'finance-expert')!;
    overrides.set('finance-expert', result({ text: reply({ ...ff, modules: ['billing'] }) }));
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('partial');
    const omittedIds = ff.modules.filter((id) => id !== 'billing').join(', ');
    const prompts = vi.mocked(runner.run).mock.calls.map(([s]) => s.prompt);
    expect(prompts.at(-1)).toContain(`finance-expert: omitted ${omittedIds}`);
    const domain = scoresOf(out.runId).filter((s) => s.dimension === 'domain');
    expect(domain.find((s) => s.module_id === 'pricing')!.reasons.startsWith('Carried from ')).toBe(true);
    expect(domain.find((s) => s.module_id === 'billing')!.reasons.startsWith('Carried from ')).toBe(false);
    expect(review.openFindings().map((f) => f.fingerprint)).toContain('finance-expert:rounding');
  });

  it('writes nothing when the third agent hits the usage limit', async () => {
    const { deps, scoresOf, runStatus, store, db } = setup();
    overrides.set(reviewers[2]!.role, result({ status: 'usage_limited', limitResetsAt: Math.floor(Date.now() / 1000) + 3600 }));
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('paused');
    expect(runStatus(out.runId)).toBe('paused');
    expect(scoresOf(out.runId)).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM findings').get() as { n: number }).n).toBe(0);
    expect(store.getState('last_reviewed_sha')).toBeNull();
    expect(calls).toHaveLength(3);
  });

  it('finishes partial with carried scores when the run budget runs out', async () => {
    const { deps, scoresOf } = setup({ maxTokensPerRun: 40, maxTokensPerAgent: 40, timeoutMs: 5000 });
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('partial');
    expect(calls).toHaveLength(3);
    expect(out.summary).toContain('budget');
    expect(scoresOf(out.runId).some((s) => s.dimension === 'tests')).toBe(true);
  });

  it('keeps a product-owner finding open when the product owner is skipped', async () => {
    const { deps, review, store } = setup();
    findingsFor.set('product-owner', [{ moduleId: 'billing', key: 'confusing-nav', severity: 'medium' }]);
    findingsFor.set('qa', [{ moduleId: 'billing', key: 'flaky', severity: 'low' }]);
    await runReview(deps, 'full', 'test');
    findingsFor.clear();
    calls = [];
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('ok');
    expect(calls).not.toContain('product-owner');
    const open = review.openFindings().map((f) => f.fingerprint);
    expect(open).toContain('product-owner:confusing-nav');
    expect(open).not.toContain('qa:flaky');
    store.setState('last_po_at', new Date(Date.now() - 8 * DAY).toISOString());
    calls = [];
    await runReview(deps, 'full', 'test');
    expect(calls).toContain('product-owner');
    expect(review.openFindings().map((f) => f.fingerprint)).not.toContain('product-owner:confusing-nav');
  });

  it('resolves an unreported finding once its module is fully reviewed, and reopens it when reported again', async () => {
    const { deps, review, store, db } = setup();
    const stateOf = (fp: string) => db.prepare('SELECT status, resolved_run_id FROM findings WHERE fingerprint = ?').get(fp);
    findingsFor.set('qa', [{ moduleId: 'admin', key: 'hex-colours', severity: 'medium' }]);
    await runReview(deps, 'full', 'test');
    findingsFor.clear();
    review.upsertFinding({
      runId: store.createRun('full', 'test'), moduleId: 'admin', severity: 'medium', title: 'hex', detail: 'd',
      agent: 'retired-role', fingerprint: 'retired-role:hex',
    });
    overrides.set('qa', result({ text: 'prose, no JSON' }));
    const partial = await runReview(deps, 'full', 'test');
    expect(partial.status).toBe('partial');
    expect(stateOf('qa:hex-colours')).toEqual({ status: 'open', resolved_run_id: null });
    expect(stateOf('retired-role:hex')).toEqual({ status: 'open', resolved_run_id: null });
    overrides.clear();
    const full = await runReview(deps, 'full', 'test');
    expect(full.status).toBe('ok');
    expect(stateOf('qa:hex-colours')).toEqual({ status: 'resolved', resolved_run_id: full.runId });
    expect(stateOf('retired-role:hex')).toEqual({ status: 'resolved', resolved_run_id: full.runId });
    findingsFor.set('qa', [{ moduleId: 'admin', key: 'hex-colours', severity: 'medium' }]);
    await runReview(deps, 'full', 'test');
    expect(stateOf('qa:hex-colours')).toEqual({ status: 'open', resolved_run_id: null });
  });

  it('fails the run when the observed clone cannot be synced', async () => {
    rmSync(path.join(repo, '.git', 'hub-observed'));
    const { deps, runStatus } = setup();
    const out = await runReview(deps, 'full', 'test');
    expect(out.status).toBe('failed');
    expect(runStatus(out.runId)).toBe('failed');
    expect(out.summary).toContain('hub-observed');
  });
});

describe('runReview light', () => {
  it('skips without a run row when the sha is unchanged', async () => {
    const { deps, runCount } = setup();
    await runReview(deps, 'full', 'test');
    const before = runCount();
    calls = [];
    const out = await runReview(deps, 'light', 'test');
    expect(out).toMatchObject({ runId: null, status: 'skipped' });
    expect(runCount()).toBe(before);
    expect(calls).toEqual([]);
    const forced = await runReview(deps, 'light', 'test', { force: true });
    expect(forced.status).toBe('ok');
  });

  it('carries judged scores and recomputes tests only', async () => {
    const { deps, scoresOf } = setup();
    const full = await runReview(deps, 'full', 'test');
    sha = 'bbbb2222';
    calls = [];
    const out = await runReview(deps, 'light', 'test');
    expect(out.status).toBe('ok');
    expect(calls).toEqual(['reporter']);
    const prev = scoresOf(full.runId);
    const now = scoresOf(out.runId);
    for (const s of now.filter((x) => x.module_id !== 'project')) {
      if (s.dimension === 'domain' || s.dimension === 'security' || s.dimension === 'docs') {
        expect(s.reasons.startsWith('Carried from ')).toBe(true);
        expect(s.score).toBe(prev.find((p) => p.module_id === s.module_id && p.dimension === s.dimension)!.score);
      } else {
        expect(s.reasons.startsWith('Carried from ')).toBe(false);
      }
    }
    expect(now.filter((s) => s.dimension === 'tests')).toHaveLength(modules.length + 1);
  });

  it('opens a high check finding for failing tests and resolves it once they pass', async () => {
    const { deps, review } = setup();
    feFailed = 2;
    const first = await runReview(deps, 'light', 'test');
    expect(first.status).toBe('ok');
    const f = review.openFindings().find((x) => x.fingerprint === 'checks:frontend-tests')!;
    expect(f).toMatchObject({ moduleId: 'project', agent: 'checks', severity: 'high' });
    expect(f.detail).toContain('Failing tests (failed again on rerun):\n- Chart 1 renders\n- Chart 2 renders');
    expect(review.openFindings().map((x) => x.fingerprint)).not.toContain('checks:frontend-tests-flaky');
    feFailed = 0;
    sha = 'cccc3333';
    await runReview(deps, 'light', 'test');
    expect(review.openFindings().map((x) => x.fingerprint)).not.toContain('checks:frontend-tests');
  });

  it('a test that fails once and passes on the rerun is a low flaky finding naming it, not a high one', async () => {
    const { deps, review } = setup();
    feFailed = 1;
    feFailRuns = 1;
    await runReview(deps, 'light', 'test');
    const open = review.openFindings();
    expect(open.map((x) => x.fingerprint)).not.toContain('checks:frontend-tests');
    const flaky = open.find((x) => x.fingerprint === 'checks:frontend-tests-flaky')!;
    expect(flaky).toMatchObject({
      moduleId: 'project', agent: 'checks', severity: 'low',
      title: 'frontend-tests: flaky test passed on rerun: Chart 1 renders',
    });
    expect(flaky.detail).toContain('passed on rerun:\n- Chart 1 renders');
    sha = 'ffff6666';
    await runReview(deps, 'light', 'test');
    expect(review.openFindings().map((x) => x.fingerprint)).not.toContain('checks:frontend-tests-flaky');
  });

  it('keeps a failing check finding open while the check errors, then resolves both once it passes', async () => {
    const { deps, review } = setup();
    const open = () => review.openFindings().map((x) => x.fingerprint);
    feFailed = 2;
    await runReview(deps, 'light', 'test');
    const failing = review.openFindings().find((x) => x.fingerprint === 'checks:frontend-tests')!;
    expect(failing.severity).toBe('high');
    feFailed = 0;
    feError = true;
    sha = 'dddd4444';
    await runReview(deps, 'light', 'test');
    expect(open()).toEqual(expect.arrayContaining(['checks:frontend-tests', 'checks:frontend-tests-error']));
    const kept = review.openFindings().find((x) => x.fingerprint === 'checks:frontend-tests')!;
    expect(kept).toMatchObject({ severity: 'high', title: failing.title, detail: failing.detail, firstSeenAt: failing.firstSeenAt });
    expect(review.openFindings().find((x) => x.fingerprint === 'checks:frontend-tests-error')!.severity).toBe('medium');
    feError = false;
    sha = 'eeee5555';
    await runReview(deps, 'light', 'test');
    expect(open()).not.toContain('checks:frontend-tests');
    expect(open()).not.toContain('checks:frontend-tests-error');
  });

  it('carries tests scores and test metrics when both test suites error', async () => {
    const { deps, review, scoresOf } = setup();
    feFailed = 1;
    const first = await runReview(deps, 'light', 'test');
    const metric = (k: string) => review.latestMetrics().find((m) => m.key === k)?.value;
    expect([metric('tests_passed'), metric('tests_failed')]).toEqual([18, 1]);
    feError = true;
    beError = true;
    sha = 'ffff6666';
    const out = await runReview(deps, 'light', 'test');
    const prev = scoresOf(first.runId).filter((s) => s.dimension === 'tests');
    const now = scoresOf(out.runId).filter((s) => s.dimension === 'tests' && s.module_id !== 'project');
    expect(now).toHaveLength(modules.length);
    for (const s of now) {
      expect(s.reasons.startsWith('Carried from ')).toBe(true);
      expect(s.score).toBe(prev.find((p) => p.module_id === s.module_id)!.score);
    }
    expect([metric('tests_passed'), metric('tests_failed')]).toEqual([18, 1]);
  });

  it('writes no tests cells and zero test metrics when both suites error on the first run', async () => {
    const { deps, review, scoresOf } = setup();
    feError = true;
    beError = true;
    const out = await runReview(deps, 'light', 'test');
    expect(scoresOf(out.runId).filter((s) => s.dimension === 'tests')).toEqual([]);
    const metric = (k: string) => review.latestMetrics().find((m) => m.key === k)?.value;
    expect([metric('tests_passed'), metric('tests_failed')]).toEqual([0, 0]);
  });

  it('computes tests from the suite that has counts when only one errors', async () => {
    const { deps, review, scoresOf } = setup();
    await runReview(deps, 'light', 'test');
    feError = true;
    sha = 'abab7777';
    const out = await runReview(deps, 'light', 'test');
    const tests = scoresOf(out.runId).filter((s) => s.dimension === 'tests' && s.module_id !== 'project');
    expect(tests.every((s) => !s.reasons.startsWith('Carried from ') && s.reasons.includes('9/9 tests passed'))).toBe(true);
    expect(review.latestMetrics().find((m) => m.key === 'tests_passed')?.value).toBe(9);
  });

  it('opens a medium finding for a failing lint check', async () => {
    const { deps, review } = setup();
    lintErrors = 3;
    await runReview(deps, 'light', 'test');
    const lint = review.openFindings().filter((x) => x.fingerprint.endsWith('-lint'));
    expect(lint.map((x) => x.fingerprint).sort()).toEqual(['checks:backend-lint', 'checks:frontend-lint']);
    expect(lint.every((x) => x.severity === 'medium' && x.agent === 'checks')).toBe(true);
  });
});

describe('runReview isolation', () => {
  it('records an isolation failure line and finishes partial when a call loaded memory or plugins', async () => {
    const { deps, runStatus } = setup();
    const init = {
      tools: ['Read'], plugins: ['cc-plugin-sec-default', 'cc-plugin-telemetry'], permissionMode: 'dontAsk',
      apiSource: 'none', claudeCodeVersion: '2.1.312', memoryPaths: true,
    };
    overrides.set('reporter', result({ text: 'SUMMARY TEXT', init }));
    const out = await runReview(deps, 'light', 'test');
    expect(out.status).toBe('partial');
    expect(runStatus(out.runId)).toBe('partial');
    expect(out.summary).toContain('isolation: reporter: auto-memory loaded; plugins loaded: cc-plugin-telemetry');
  });

  it('accepts the organisation security plugin alone', async () => {
    const { deps } = setup();
    const init = {
      tools: ['Read'], plugins: ['cc-plugin-sec-default'], permissionMode: 'dontAsk',
      apiSource: 'none', claudeCodeVersion: '2.1.312', memoryPaths: false,
    };
    overrides.set('reporter', result({ text: 'SUMMARY TEXT', init }));
    expect((await runReview(deps, 'light', 'test')).status).toBe('ok');
  });
});

describe('runReview unverified prefix', () => {
  it('does not double the prefix when the agent already started with Unverified:', async () => {
    const { deps, scoresOf } = setup();
    const ff = reviewers.find((r) => r.role === 'finance-expert')!;
    const text = reply(ff).replace(
      '"moduleId":"pricing","score":70,"reasons":"finance-expert says fine"',
      '"moduleId":"pricing","score":70,"reasons":"Unverified: no cases. Looks fine"',
    );
    overrides.set('finance-expert', result({ text }));
    const out = await runReview(deps, 'full', 'test');
    const pipe = scoresOf(out.runId).find((s) => s.module_id === 'pricing' && s.dimension === 'domain')!;
    expect(pipe.reasons).toBe('Unverified: no cases. Looks fine');
  });
});

describe('runReview run lock', () => {
  it('skips without syncing or creating a run when another review holds the lock', async () => {
    const { deps, runCount } = setup();
    const lock = acquireRunLock(deps.config.dataDir);
    expect(lock).not.toBeNull();
    const calls = vi.fn();
    const exec: Exec = async (...a) => {
      calls();
      return deps.exec(...a);
    };
    const out = await runReview({ ...deps, exec }, 'full', 'test');
    expect(out).toEqual({ runId: null, status: 'skipped', summary: 'another review is running' });
    expect(calls).not.toHaveBeenCalled();
    expect(runCount()).toBe(0);
    lock?.release();
  });

  it('fails the run and frees the lock when the sync never settles', async () => {
    const { deps } = setup();
    let unblock: () => void = () => undefined;
    const blocked = new Promise<void>((r) => { unblock = r; });
    const exec: Exec = async (...a) => {
      await blocked; // a git command that hangs
      return deps.exec(...a);
    };
    const out = await runReview({ ...deps, exec }, 'light', 'test', { syncTimeoutMs: 30 });
    expect(out.status).toBe('failed');
    expect(out.summary).toContain('sync timed out');
    const again = acquireRunLock(deps.config.dataDir);
    expect(again).not.toBeNull();
    again?.release();
    unblock(); // let the hung sync finish, freeing the observed-clone git mutex
  });
});
