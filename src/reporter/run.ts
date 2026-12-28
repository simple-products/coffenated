import { isolationViolation } from '../claude/streamParser.js';
import type { Exec } from '../exec.js';
import type { AgentCallResult } from '../types.js';
import { acquireRunLock } from '../runLock.js';
import type { ModuleDef } from '../modules.js';
import { HubPausedError, PAUSE_KEY, RunBudgetExceededError, type AgentReply, type Orchestrator } from '../orchestrator.js';
import type { FindingRow, ReviewStore } from '../store/reviewStore.js';
import type { TraceStore } from '../store/traceStore.js';
import type { HubConfig } from '../types.js';
import { parseAgentReply } from './agentOutput.js';
import { formatCheckReport, runChecksWithRerun, type CheckReport } from './checks.js';
import { measure, type Measures } from './measures.js';
import { syncObserved } from './observed.js';
import { persistRun, type OkReply, type PersistResult, type ScoreCell } from './persist.js';
import { buildReviewPrompt, buildSummaryPrompt } from './prompts.js';
import type { ReviewerRow } from './reviewers.js';

export interface ReviewDeps {
  config: HubConfig;
  store: TraceStore;
  review: ReviewStore;
  orchestrator: Orchestrator;
  modules: ModuleDef[];
  reviewers: ReviewerRow[];
  exec: Exec;
  now: () => number;
}

export interface ReviewOutcome {
  runId: string | null;
  status: 'ok' | 'partial' | 'failed' | 'paused' | 'skipped';
  summary: string;
}

type ReviewType = 'light' | 'full';

const LAST_SHA = 'last_reviewed_sha';
const LAST_FULL = 'last_full_at';
const LAST_PO = 'last_po_at';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** The sync's own commands time out (git 2 min each, npm ci 15 min each); this bounds a sync that never settles. */
const SYNC_TIMEOUT_MS = 45 * 60_000;

/** `p`, or a rejection naming `what` once `ms` pass. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${String(ms)} ms`)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface Ctx {
  deps: ReviewDeps;
  type: ReviewType;
  runId: string;
  report: CheckReport;
  checksText: string;
  checksMessageId: string;
  measures: Measures;
  replies: OkReply[];
  /** Reviewer roles asked this run (a call cut by the run budget does not count). */
  asked: string[];
  failures: string[];
  /** The run token budget ran out before every due reviewer was asked. */
  budgetSpent: boolean;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** State key holding when a weekly-cadence reviewer last replied ok. */
const weeklyKey = (role: string): string => (role === 'product-owner' ? LAST_PO : `last_${role}_at`);

function isDue(deps: ReviewDeps, row: ReviewerRow): boolean {
  if (row.cadence !== 'weekly') return true;
  const last = Date.parse(deps.store.getState(weeklyKey(row.role)) ?? '');
  return !Number.isFinite(last) || deps.now() - last > WEEK_MS;
}

function failRun(deps: ReviewDeps, runId: string, summary: string): ReviewOutcome {
  deps.store.finishRun(runId, 'failed', summary);
  return { runId, status: 'failed', summary };
}

function pauseRun(deps: ReviewDeps, runId: string, err: HubPausedError): ReviewOutcome {
  const summary = `Paused for the usage limit until ${new Date(err.resumeAt).toISOString()}; no scores or findings written`;
  deps.store.finishRun(runId, 'paused', summary);
  return { runId, status: 'paused', summary };
}

/** Run the checks, record them as the thread root, and measure the clone. */
async function prepare(deps: ReviewDeps, type: ReviewType, runId: string): Promise<Ctx> {
  const repo = deps.config.observedRepoPath;
  const { report } = await runChecksWithRerun(repo, deps.exec, deps.config.profile ? { profile: deps.config.profile } : {});
  const checksText = formatCheckReport(report);
  const checksMessageId = deps.store.addMessage({
    runId, fromAgent: 'checks', toAgent: 'reporter', body: checksText, parentId: null,
  });
  const measures = measure(repo, deps.modules);
  return { deps, type, runId, report, checksText, checksMessageId, measures, replies: [], asked: [], failures: [], budgetSpent: false };
}

function previousFindings(ctx: Ctx, row: ReviewerRow): FindingRow[] {
  return ctx.deps.review.openFindings().filter((f) => f.agent === row.role && row.modules.includes(f.moduleId));
}

function sendReview(ctx: Ctx, row: ReviewerRow): Promise<AgentReply> {
  const { deps } = ctx;
  return deps.orchestrator.send({
    runId: ctx.runId, runType: ctx.type, from: 'reporter', to: row.role,
    prompt: buildReviewPrompt(row, deps.modules, ctx.checksText, previousFindings(ctx, row)),
    parentMessageId: ctx.checksMessageId,
  });
}

/** Record a failure line when the call loaded the owner's setup (auto-memory, plugins); the run becomes partial. */
function checkIsolation(ctx: Ctx, role: string, result: AgentCallResult): string | null {
  const breach = isolationViolation(result.init);
  if (!breach) return null;
  const line = `isolation: ${role}: ${breach}`;
  ctx.failures.push(line);
  return line;
}

function pausedFromState(ctx: Ctx): HubPausedError {
  const until = Number(ctx.deps.store.getState(PAUSE_KEY));
  return new HubPausedError(Number.isFinite(until) && until > 0 ? until : ctx.deps.now());
}

/**
 * Ask one reviewer. Returns 'budget' when the run budget is spent; throws HubPausedError when the
 * hub is (or just became) paused; any other failure is recorded and the run carries on.
 */
async function askOne(ctx: Ctx, row: ReviewerRow): Promise<'ok' | 'failed' | 'budget'> {
  let reply: AgentReply;
  try {
    reply = await sendReview(ctx, row);
  } catch (err) {
    if (err instanceof HubPausedError) throw err;
    if (err instanceof RunBudgetExceededError) return 'budget';
    ctx.failures.push(`${row.role}: ${message(err)}`);
    return 'failed';
  }
  const { result } = reply;
  if (result.status === 'usage_limited') throw pausedFromState(ctx);
  checkIsolation(ctx, row.role, result);
  if (result.status !== 'ok') {
    ctx.failures.push(`${row.role}: agent ended with status ${result.status}`);
    return 'failed';
  }
  const parsed = parseAgentReply(result.text, row);
  if (!parsed.ok) {
    ctx.failures.push(`${row.role}: ${parsed.error}`);
    return 'failed';
  }
  ctx.replies.push({ row, modules: parsed.modules });
  const returned = new Set(parsed.modules.map((m) => m.moduleId));
  const omitted = row.modules.filter((id) => !returned.has(id));
  if (omitted.length > 0) ctx.failures.push(`${row.role}: omitted ${omitted.join(', ')}`);
  return 'ok';
}

/** Full runs: ask every due reviewer in table order until done or the budget is spent. */
async function askReviewers(ctx: Ctx): Promise<void> {
  const due = ctx.deps.reviewers.filter((row) => isDue(ctx.deps, row));
  for (const [i, row] of due.entries()) {
    if ((await askOne(ctx, row)) !== 'budget') {
      ctx.asked.push(row.role);
      continue;
    }
    ctx.budgetSpent = true;
    const skipped = due.slice(i).map((r) => r.role).join(', ');
    ctx.failures.push(`run token budget spent; not reviewed: ${skipped}`);
    return;
  }
}

function formatScores(scores: ScoreCell[]): string {
  const byModule = new Map<string, string[]>();
  for (const s of scores) {
    const carried = s.reasons.startsWith('Carried from ') ? ' (carried)' : '';
    byModule.set(s.moduleId, [...(byModule.get(s.moduleId) ?? []), `${s.dimension} ${s.score}${carried}`]);
  }
  return [...byModule].map(([id, parts]) => `${id}: ${parts.join(', ')}`).join('\n');
}

function formatFindings(findings: FindingRow[]): string {
  return findings.map((f) => `- [${f.severity}] ${f.moduleId} (${f.agent}): ${f.title}`).join('\n');
}

function fallbackSummary(ctx: Ctx, why: string): string {
  const first = ctx.checksText.split('\n')[0] ?? '';
  const failures = [...ctx.failures, `reporter summary: ${why}`];
  return [first, 'Agent failures:', ...failures.map((f) => `- ${f}`)].join('\n');
}

/** Ask the reporter role for the run summary; any failure falls back to a plain summary. */
async function summarise(ctx: Ctx, persisted: PersistResult): Promise<string> {
  const prompt = buildSummaryPrompt({
    type: ctx.type, checks: ctx.checksText, scores: formatScores(persisted.scores),
    newFindings: formatFindings(persisted.newFindings), failures: ctx.failures,
  });
  try {
    const reply = await ctx.deps.orchestrator.send({
      runId: ctx.runId, runType: ctx.type, from: 'reporter', to: 'reporter', prompt, parentMessageId: ctx.checksMessageId,
    });
    const breach = checkIsolation(ctx, 'reporter', reply.result);
    const text = reply.result.text.trim();
    if (reply.result.status === 'ok' && text) return breach ? `${text}\n\n${breach}` : text;
    return fallbackSummary(ctx, `agent ended with status ${reply.result.status}`);
  } catch (err) {
    return fallbackSummary(ctx, message(err));
  }
}

function finish(ctx: Ctx, sha: string, summary: string): ReviewOutcome {
  const { store } = ctx.deps;
  const status = ctx.budgetSpent || ctx.failures.length > 0 ? 'partial' : 'ok';
  store.finishRun(ctx.runId, status, summary);
  const at = new Date(ctx.deps.now()).toISOString();
  store.setState(LAST_SHA, sha);
  if (ctx.type === 'full') store.setState(LAST_FULL, at);
  for (const { row } of ctx.replies) {
    if (row.cadence === 'weekly') store.setState(weeklyKey(row.role), at);
  }
  return { runId: ctx.runId, status, summary };
}

async function reviewRun(deps: ReviewDeps, type: ReviewType, runId: string, sha: string): Promise<ReviewOutcome> {
  const ctx = await prepare(deps, type, runId);
  if (type === 'full') await askReviewers(ctx);
  const persisted = persistRun(deps.review, {
    runId, modules: deps.modules, replies: ctx.replies, reviewers: deps.reviewers, asked: ctx.asked,
    report: ctx.report, measures: ctx.measures,
  });
  return finish(ctx, sha, await summarise(ctx, persisted));
}

/**
 * One Reporter run: sync the observed clone, run checks, measure, (full runs) ask the read-only
 * reviewers, then write findings, scores and metrics in one transaction and summarise.
 * A pause writes nothing; judged scores not re-computed this run are carried over.
 */
export async function runReview(
  deps: ReviewDeps,
  type: ReviewType,
  trigger: string,
  opts: { force?: boolean; syncTimeoutMs?: number } = {},
): Promise<ReviewOutcome> {
  const lock = acquireRunLock(deps.config.dataDir);
  if (!lock) return { runId: null, status: 'skipped', summary: 'another review is running' };
  try {
    return await runLocked(deps, type, trigger, opts);
  } finally {
    lock.release();
  }
}

async function runLocked(
  deps: ReviewDeps,
  type: ReviewType,
  trigger: string,
  opts: { force?: boolean; syncTimeoutMs?: number },
): Promise<ReviewOutcome> {
  let sha: string;
  try {
    sha = (await within(syncObserved(deps.config, deps.exec, deps.store), opts.syncTimeoutMs ?? SYNC_TIMEOUT_MS, 'sync')).sha;
  } catch (err) {
    return failRun(deps, deps.store.createRun(type, trigger, deps.config.projectId), `Observed clone sync failed: ${message(err)}`);
  }
  if (type === 'light' && !opts.force && deps.store.getState(LAST_SHA) === sha) {
    return { runId: null, status: 'skipped', summary: `No new commits since ${sha}` };
  }
  const runId = deps.store.createRun(type, trigger, deps.config.projectId);
  try {
    return await reviewRun(deps, type, runId, sha);
  } catch (err) {
    if (err instanceof HubPausedError) return pauseRun(deps, runId, err);
    return failRun(deps, runId, `Review failed: ${message(err)}`);
  }
}
