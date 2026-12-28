import type { ModuleDef } from '../modules.js';
import {
  PROJECT_MODULE_ID,
  type Dimension,
  type FindingInput,
  type FindingRow,
  type ReviewStore,
  type ScoreRow,
  type Severity,
} from '../store/reviewStore.js';
import type { AgentModuleResult } from './agentOutput.js';
import type { CheckReport, CheckResult } from './checks.js';
import type { Measures } from './measures.js';
import { UNVERIFIED_PREFIX } from './prompts.js';
import type { ReviewerRow } from './reviewers.js';
import { docsScore, overallScore, projectScores, securityScore, testsScore, type Presence } from './scoring.js';

/** One reviewer whose reply this run was `ok` and parsed; `modules` are the ones it returned. */
export interface OkReply {
  row: ReviewerRow;
  modules: AgentModuleResult[];
}

export interface PersistInput {
  runId: string;
  modules: ModuleDef[];
  replies: OkReply[];
  /** Every configured reviewer row, and the roles actually asked this run (empty on light runs). */
  reviewers: ReviewerRow[];
  asked: string[];
  report: CheckReport;
  measures: Measures;
}

export type ScoreCell = Pick<ScoreRow, 'moduleId' | 'dimension' | 'score' | 'reasons'>;

export interface PersistResult {
  scores: ScoreCell[];
  newFindings: FindingRow[];
}

interface Cell {
  score: number;
  reasons: string;
}
type Cells = Map<string, Partial<Record<Dimension, Cell>>>;

const BASE_DIMS = ['domain', 'tests', 'security', 'docs'] as const;
const CARRY_PREFIX = 'Carried from ';
const SECURITY_ROLE = 'security';

function reviewerFindings(input: PersistInput): FindingInput[] {
  return input.replies.flatMap(({ row, modules }) =>
    modules.flatMap((m) =>
      m.findings.map((f) => ({
        runId: input.runId, moduleId: m.moduleId, severity: f.severity, title: f.title, detail: f.detail,
        agent: row.role, fingerprint: `${row.role}:${f.key}`,
      })),
    ),
  );
}

/** Tests that failed once and passed on the rerun: a low finding naming them, not a failing check. */
function flakyFinding(runId: string, c: CheckResult): FindingInput | null {
  const names = c.flakyTests ?? [];
  if (names.length === 0) return null;
  const more = names.length > 1 ? ` (+${names.length - 1} more)` : '';
  return {
    runId, moduleId: PROJECT_MODULE_ID, agent: 'checks', severity: 'low', fingerprint: `checks:${c.name}-flaky`,
    title: `${c.name}: flaky test passed on rerun: ${names[0]}${more}`,
    detail: `Failed on the first run, passed on rerun:\n${names.map((n) => `- ${n}`).join('\n')}`,
  };
}

/** Failing tests' names (and whether a rerun failed too) ahead of the output tail. */
function failDetail(c: CheckResult): string {
  const tail = c.tail || '(no output)';
  if (!c.failedTests?.length) return c.rerun ? `Failed again on rerun.\n\n${tail}` : tail;
  const head = c.rerun ? 'Failing tests (failed again on rerun):' : 'Failing tests:';
  return `${head}\n${c.failedTests.map((n) => `- ${n}`).join('\n')}\n\n${tail}`;
}

function checkFinding(runId: string, c: CheckResult): FindingInput | null {
  const base = { runId, moduleId: PROJECT_MODULE_ID, agent: 'checks', detail: c.tail || '(no output)' };
  if (c.status === 'error') {
    return { ...base, severity: 'medium', title: `${c.name} could not run or its output could not be read`, fingerprint: `checks:${c.name}-error` };
  }
  if (c.status !== 'fail') return null;
  const severity: Severity = c.kind === 'lint' ? 'medium' : 'high';
  const count = c.failed !== null ? `${c.failed} failing tests` : c.errors !== null ? `${c.errors} errors` : 'see output';
  return { ...base, severity, title: `${c.name} failed: ${count}`, detail: failDetail(c), fingerprint: `checks:${c.name}` };
}

function projectFindings(input: PersistInput): FindingInput[] {
  const out = input.report.results
    .flatMap((c) => [checkFinding(input.runId, c), flakyFinding(input.runId, c)])
    .filter((f): f is FindingInput => f !== null);
  const { unmapped } = input.measures;
  if (unmapped.length > 0) {
    out.push({
      runId: input.runId, moduleId: PROJECT_MODULE_ID, agent: 'reporter', fingerprint: 'reporter:unmapped-files',
      severity: 'low', title: `${unmapped.length} page/route files are not mapped to any module`,
      detail: `Add them to the project's modules.json:\n${unmapped.join('\n')}`,
    });
  }
  return out;
}

/**
 * A check that errored proved nothing either way, so its open failure finding (`checks:<name>`)
 * is re-touched as seen this run instead of being resolved.
 */
function erroredCheckFindings(review: ReviewStore, input: PersistInput): FindingInput[] {
  const errored = new Set(input.report.results.filter((c) => c.status === 'error').map((c) => `checks:${c.name}`));
  if (errored.size === 0) return [];
  return review
    .openFindings({ moduleId: PROJECT_MODULE_ID })
    .filter((f) => f.agent === 'checks' && errored.has(f.fingerprint))
    .map((f) => ({
      runId: input.runId, moduleId: f.moduleId, severity: f.severity, title: f.title, detail: f.detail,
      agent: f.agent, fingerprint: f.fingerprint,
    }));
}

/**
 * A module's full review completed when at least one reviewer was asked about it and every asked reviewer returned
 * it in an ok reply. Then any open finding of the module not reported this run is resolved, whatever agent raised it
 * (e.g. a role no longer assigned to it), except findings of its reviewers not asked this run (weekly, budget-cut).
 */
function resolveCompletedModules(review: ReviewStore, input: PersistInput): void {
  const asked = new Set(input.asked);
  const returned = new Set(input.replies.flatMap(({ row, modules }) => modules.map((m) => `${row.role}\u0000${m.moduleId}`)));
  for (const mod of input.modules) {
    const assigned = input.reviewers.filter((r) => r.modules.includes(mod.id));
    const askedRows = assigned.filter((r) => asked.has(r.role));
    if (askedRows.length === 0 || !askedRows.every((r) => returned.has(`${r.role}\u0000${mod.id}`))) continue;
    review.resolveModuleFindingsNotSeen(input.runId, [mod.id], assigned.filter((r) => !asked.has(r.role)).map((r) => r.role));
  }
}

/** Resolve only what this run re-checked: each ok reviewer's returned modules, fully reviewed modules, project checks. */
function resolveStale(review: ReviewStore, input: PersistInput): void {
  for (const { row, modules } of input.replies) {
    review.resolveFindingsNotSeen(input.runId, modules.map((m) => m.moduleId), [row.role]);
  }
  resolveCompletedModules(review, input);
  review.resolveFindingsNotSeen(input.runId, [PROJECT_MODULE_ID], ['checks', 'reporter']);
}

function set(cells: Cells, moduleId: string, dim: Dimension, cell: Cell): void {
  cells.set(moduleId, { ...cells.get(moduleId), [dim]: cell });
}

function domainReasons(row: ReviewerRow, m: AgentModuleResult): string {
  if (!row.unverified.includes(m.moduleId) || m.reasons.startsWith('Unverified:')) return m.reasons;
  return `${UNVERIFIED_PREFIX} ${m.reasons}`;
}

function docsCell(p: Presence | undefined, m: AgentModuleResult): Cell {
  const presence = p ?? { requirements: false, plan: false, spec: false };
  const have = (['requirements', 'plan', 'spec'] as const).filter((k) => presence[k]);
  const listed = have.length ? have.join(', ') : 'none';
  return { score: docsScore(presence, m.score), reasons: `Docs present: ${listed}; quality ${m.score ?? '-'}: ${m.reasons}` };
}

function securityCell(open: FindingRow[]): Cell {
  if (open.length === 0) return { score: securityScore([]), reasons: 'No open security findings' };
  const counts = (['critical', 'high', 'medium', 'low'] as const)
    .map((s) => [s, open.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`);
  return { score: securityScore(open.map((f) => f.severity)), reasons: `Open security findings: ${counts.join(', ')}` };
}

/** Scores judged from this run's ok replies; call after upserts and resolves. */
function judgedCells(review: ReviewStore, input: PersistInput, cells: Cells): void {
  const open = review.openFindings().filter((f) => f.agent === SECURITY_ROLE);
  for (const { row, modules } of input.replies) {
    for (const m of modules) {
      if (row.dimension === 'domain' && m.score !== null) {
        set(cells, m.moduleId, 'domain', { score: m.score, reasons: domainReasons(row, m) });
      } else if (row.dimension === 'docs') {
        set(cells, m.moduleId, 'docs', docsCell(input.measures.docs.get(m.moduleId), m));
      } else if (row.dimension === 'security') {
        set(cells, m.moduleId, 'security', securityCell(open.filter((f) => f.moduleId === m.moduleId)));
      }
    }
  }
}

/** True when at least one test suite produced pass/fail counts this run (an errored suite proves nothing). */
function testsCounted(report: CheckReport): boolean {
  return report.results.some((c) => c.kind === 'tests' && c.passed !== null && c.failed !== null);
}

function testsCells(input: PersistInput, cells: Cells): void {
  if (!testsCounted(input.report)) return;
  const { testsPassed: passed, testsFailed: failed } = input.report;
  for (const mod of input.modules) {
    const ref = input.measures.tests.get(mod.id) ?? { referenced: 0, total: 0 };
    set(cells, mod.id, 'tests', {
      score: testsScore(ref, passed, failed),
      reasons: `${ref.referenced}/${ref.total} module files referenced by tests; ${passed}/${passed + failed} tests passed`,
    });
  }
}

/** Fill every cell not computed this run from the previous scores, marked as carried. */
function carryOver(input: PersistInput, previous: ScoreRow[], cells: Cells): void {
  for (const mod of input.modules) {
    for (const dim of BASE_DIMS) {
      if (cells.get(mod.id)?.[dim]) continue;
      const prev = previous.find((p) => p.moduleId === mod.id && p.dimension === dim);
      if (!prev) continue;
      const reasons = prev.reasons.startsWith(CARRY_PREFIX)
        ? prev.reasons
        : `${CARRY_PREFIX}${prev.createdAt.slice(0, 10)}: ${prev.reasons}`;
      set(cells, mod.id, dim, { score: prev.score, reasons });
    }
  }
}

function addOverallAndProject(input: PersistInput, cells: Cells): void {
  const plain = new Map<string, Partial<Record<Dimension, number>>>();
  for (const mod of input.modules) {
    const c = cells.get(mod.id) ?? {};
    const present = BASE_DIMS.filter((d) => c[d] !== undefined);
    const overall = overallScore(present.map((d) => c[d]!.score));
    if (overall !== null) set(cells, mod.id, 'overall', { score: overall, reasons: `Mean of ${present.join(', ')}` });
    plain.set(mod.id, Object.fromEntries(present.map((d) => [d, c[d]!.score])));
  }
  const project = projectScores(plain);
  for (const dim of [...BASE_DIMS, 'overall'] as const) {
    const score = project[dim];
    if (score === undefined) continue;
    const reasons = dim === 'overall' ? 'Mean of the project dimensions' : `Mean of module ${dim} scores`;
    set(cells, PROJECT_MODULE_ID, dim, { score, reasons });
  }
}

function writeScores(review: ReviewStore, runId: string, cells: Cells): ScoreCell[] {
  const out: ScoreCell[] = [];
  for (const [moduleId, dims] of cells) {
    for (const [dimension, cell] of Object.entries(dims) as [Dimension, Cell][]) {
      review.recordScore({ runId, moduleId, dimension, score: cell.score, reasons: cell.reasons });
      out.push({ moduleId, dimension, score: cell.score, reasons: cell.reasons });
    }
  }
  return out;
}

/** Test counts for this run; when no suite produced counts, the previous run's values are carried (else 0). */
function testMetrics(review: ReviewStore, report: CheckReport): { passed: number; failed: number } {
  if (testsCounted(report)) return { passed: report.testsPassed, failed: report.testsFailed };
  const prev = review.latestMetrics();
  const value = (key: string): number => prev.find((m) => m.key === key)?.value ?? 0;
  return { passed: value('tests_passed'), failed: value('tests_failed') };
}

function writeMetrics(review: ReviewStore, input: PersistInput): void {
  const { runId, measures, report } = input;
  const tests = testMetrics(review, report);
  review.recordMetric({ runId, key: 'routes_built', value: measures.routes.built });
  review.recordMetric({ runId, key: 'routes_total', value: measures.routes.total });
  review.recordMetric({ runId, key: 'tests_passed', value: tests.passed });
  review.recordMetric({ runId, key: 'tests_failed', value: tests.failed });
}

const findingKey = (f: Pick<FindingRow, 'moduleId' | 'fingerprint'>): string => `${f.moduleId}\u0000${f.fingerprint}`;

/** Write one run's findings, resolutions, scores and metrics atomically. */
export function persistRun(review: ReviewStore, input: PersistInput): PersistResult {
  return review.transaction(() => {
    const previous = review.latestScores().current;
    const before = new Set(review.openFindings().map(findingKey));
    const kept = erroredCheckFindings(review, input);
    for (const f of [...reviewerFindings(input), ...projectFindings(input), ...kept]) review.upsertFinding(f);
    resolveStale(review, input);
    const cells: Cells = new Map();
    judgedCells(review, input, cells);
    testsCells(input, cells);
    carryOver(input, previous, cells);
    addOverallAndProject(input, cells);
    const scores = writeScores(review, input.runId, cells);
    writeMetrics(review, input);
    const newFindings = review.openFindings().filter((f) => !before.has(findingKey(f)));
    return { scores, newFindings };
  });
}
