import { HUB_HOME } from '../hubDir.js';
import { STOPPED_RESULT, type Card } from '../approvals/cardStore.js';
import type { ModuleDef } from '../modules.js';
import { assertNotShuttingDown, HubStoppingError } from '../exec.js';
import { HubPausedError } from '../orchestrator.js';
import { packagesToCheck, runChecksWithRerun, summarizeChecks, type CheckReport } from '../reporter/checks.js';
import { EXCLUDED_DIRS } from '../reporter/measures.js';
import { fetchObserved, syncObserved } from '../reporter/observed.js';
import { acquireRunLock } from '../runLock.js';
import { PROJECT_MODULE_ID } from '../store/reviewStore.js';
import type { Notifier } from '../telegram/notifier.js';
import type { AgentCallResult } from '../types.js';
import {
  agentProblem, askAgent, cleanup, commit, current, fail, failAndTidy, message, pause, timed, type Ctx, type WorkerDeps,
} from './cardRun.js';
import { createPhaseRecorder } from '../productivity/phases.js';
import { complexityOfDiff, COMPLEXITY_VERSION } from '../productivity/complexity.js';
import { parseNumstat } from '../productivity/size.js';
import { pushHubBranch } from './push.js';
import { releaseWork } from './release.js';
import {
  assertGitFileIntact, gitFileProblem, worktreeProblem, WorktreeTamperedError, type Worktree,
} from './integrity.js';
import { installDeps } from './depCache.js';
import { checkIntegration, integrate, INTEGRATION_CHECK_EVERY, integrationStatus, worktreeBase } from './integration.js';
import { lockObservedGit, withObservedGit } from '../observedGit.js';
import { generateMigration, MIGRATIONS_DIR, needsMigration } from './migration.js';
import { committedSourceCount, researchProblem, sourcesText } from './researchScan.js';
import { createWorktree, worktreeGit } from './worktree.js';
import { workerFeedback } from '../feedback/actions.js';
import { isFollowUp, NOTHING_TO_CHANGE_RESULT } from '../approvals/cardDeps.js';

export type { WorkerDeps } from './cardRun.js';

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

function moduleLines(modules: ModuleDef[], moduleId: string): string[] {
  if (moduleId === PROJECT_MODULE_ID) return ['Module: whole repo'];
  const m = modules.find((x) => x.id === moduleId);
  if (!m) return [`Module: ${moduleId} (paths unknown; search the repo)`];
  const list = (paths: string[]): string => (paths.length ? paths.join(', ') : '(none)');
  return [
    `Module: ${m.name} (${m.id})`,
    `Frontend paths: ${list(m.frontendPaths)}`,
    `Backend paths: ${list(m.backendPaths)}`,
    `Docs paths: ${list(m.docsPaths)}`,
  ];
}

const NO_MIGRATIONS = 'A database schema change needs a migration generated with npm run migration:generate against a live '
  + 'Postgres, which you do not have. Never write a migration by hand: if the card needs one, change nothing and say so.';
const HUB_MIGRATIONS = 'A database schema change: edit the entities in backend/src/models/ (register a new entity in '
  + 'backend/src/config/database.ts) and stop there. Never write a migration: the hub generates it from your entity '
  + 'change after you finish, against a scratch Postgres.';

/** Edit rules are anchored to the worktree root; a `cd` only breaks relative paths, so workers must not. */
export const NO_CD = 'Use paths relative to the worktree root (e.g. frontend/src/..., backend/src/...) and do not cd; '
  + 'to run a check in a subfolder use one command like cd backend && npx jest <file> (the shell returns to the '
  + 'worktree root after every command).';

const isResearch =(card: Card): boolean => card.workerRole === 'researcher';

/** Closing lines of a researcher card: it has no code, tests or checks, only docs/ and the web. */
const RESEARCH_LINES = [
  'Your working directory holds only docs/. Write the report as Markdown under docs/research/.',
  'Cite every outside claim with its source link and access date; mark anything unsourced as (unverified).',
  "Don't commit or push; the hub commits.",
  'End with a short plain-text summary of what you wrote and which sources you used.',
];

/** `migrations`: the hub generates schema migrations for this worker (config scratchDb). */
export function buildWorkerPrompt(card: Card, modules: ModuleDef[], migrations = false, ownerNotes: string[] = []): string {
  const notes = ownerNotes.length > 0 ? ['', "Owner's comments on this card (follow them):", ...ownerNotes.map((n) => `- ${n.replace(/\s*\n\s*/g, ' ')}`)] : [];
  if (isResearch(card)) {
    return [
      `Approved research task ${card.id} · from ${card.source === 'owner' ? 'the owner' : 'Claude'}`,
      `Title: ${card.title}`, ...moduleLines(modules, card.moduleId), '', 'Detail:', card.detail, ...notes, '', ...RESEARCH_LINES,
    ].join('\n');
  }
  const reference = card.title.startsWith('Reference cases:')
    ? [`This is a Reference cases card: write the cited reference set under docs/reference/${card.moduleId}/.`]
    : [];
  const header = card.kind === 'task'
    ? `Approved task ${card.id} · from ${card.source === 'owner' ? 'the owner' : 'Claude'}`
    : `Approved card ${card.id} · ${card.kind} · severity ${card.severity}`;
  return [
    header,
    `Title: ${card.title}`,
    ...moduleLines(modules, card.moduleId),
    '',
    'Detail:',
    card.detail,
    ...notes,
    '',
    ...reference,
    `Ignore these directories entirely: ${EXCLUDED_DIRS.join(', ')}.`,
    'Work only inside the current directory.',
    NO_CD,
    'Make the smallest change that resolves the card, and add or adjust tests.',
    'Run the relevant checks.',
    "Don't commit or push; the hub commits.",
    migrations ? HUB_MIGRATIONS : NO_MIGRATIONS,
    'End with a short plain-text summary of what changed and what you ran.',
  ].join('\n');
}

async function askWorker(ctx: Ctx, dir: string): Promise<AgentCallResult> {
  return askAgent(ctx, dir, buildWorkerPrompt(ctx.card, ctx.deps.modules, ctx.deps.config.scratchDb !== null, workerFeedback(ctx.deps.feedback, ctx.card.id)));
}

/** Task cards commit as chore (no release bump on their own) and have no finding to cite. */
function commitMessage(card: Card): string {
  if (card.kind === 'task') return `chore(hub): ${oneLine(card.title)}\n\nHub-Card: ${card.id}`;
  return `${card.kind}(hub): ${oneLine(card.title)}\n\nHub-Card: ${card.id}\nFinding: ${card.fingerprint}`;
}

const NO_CODE_CHECKS = 'no code checks (docs only)';

type ChecksOptions = Parameters<typeof runChecksWithRerun>[2];

/** Run the checks as one timed span; a rerun's own time is split out as the `rerun` phase. */
async function runTimedChecks(ctx: Ctx, dir: string, opts: ChecksOptions): ReturnType<typeof runChecksWithRerun> {
  const start = Date.now();
  const out = await runChecksWithRerun(dir, ctx.deps.exec, opts);
  const end = Date.now();
  const rerunMs = out.report.results.filter((r) => r.rerun).reduce((n, r) => n + r.durationMs, 0);
  const split = Math.max(start, end - rerunMs);
  ctx.phases?.span('checks', new Date(start).toISOString(), new Date(split).toISOString());
  if (rerunMs > 0) ctx.phases?.span('rerun', new Date(split).toISOString(), new Date(end).toISOString());
  return out;
}

/** Structured size and complexity of the hub's commit, stored once per card. Best effort: never fails a card. */
async function recordSize(ctx: Ctx, wt: Worktree): Promise<void> {
  if (!ctx.deps.productivity) return;
  try {
    const numstat = await worktreeGit(ctx.deps.exec, wt, ['diff', '--numstat', 'HEAD~1', 'HEAD']);
    const diff = await worktreeGit(ctx.deps.exec, wt, ['diff', '-U0', 'HEAD~1', 'HEAD']);
    const c = complexityOfDiff(diff);
    ctx.deps.productivity.writes.saveSize(ctx.card.id, parseNumstat(numstat), { points: c.points, version: COMPLEXITY_VERSION });
  } catch {
    // size is optional data
  }
}

function checksLine(report: CheckReport, rerun: boolean): string {
  return report.results.length === 0 ? NO_CODE_CHECKS : summarizeChecks(report, rerun);
}

async function diffstat(ctx: Ctx, wt: Worktree): Promise<string> {
  // The hub's commit only, not the working tree (checks may have left files behind).
  const out = await worktreeGit(ctx.deps.exec, wt, ['diff', '--stat', 'HEAD~1', 'HEAD']);
  const lines = out.trim().split('\n');
  return (lines[lines.length - 1] ?? '').trim();
}

/**
 * A schema change: the hub generates its migration (the agent has no database) and folds it into the card's
 * commit. Returns why the card fails, or null. A migration the agent wrote itself fails the card.
 */
async function addMigration(ctx: Ctx, wt: Worktree, changed: string[], msg: string): Promise<string | null> {
  const { config, exec } = ctx.deps;
  if (!config.scratchDb) return null;
  if (changed.some((p) => p.startsWith(`${MIGRATIONS_DIR}/`))) return 'hand-written migration (the hub generates migrations)';
  if (!needsMigration(changed)) return null;
  try {
    const res = await generateMigration(config, exec, {
      dir: wt.dir, git: (args) => worktreeGit(exec, wt, args), cardId: ctx.card.id, title: ctx.card.title, env: process.env,
    });
    if (!res) return null;
    await worktreeGit(exec, wt, ['reset', '--soft', 'HEAD~1']);
    return await commit(ctx, wt, msg);
  } catch (err) {
    return `migration not generated: ${message(err)}`;
  }
}

/** hub_state key: cards already requeued once after their branch conflicted with hub/integration. */
const REDONE_KEY = 'integration_redone';

function redone(ctx: Ctx): string[] {
  try {
    return JSON.parse(ctx.deps.store.getState(REDONE_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

/**
 * Merge the pushed card into hub/integration when its checks passed (or it changed docs only). A conflict requeues
 * the card once, to redo on the new hub/integration; returns null then, else the text added to the card result.
 */
async function integrateCard(ctx: Ctx, wt: Worktree, checks: string): Promise<string | null> {
  if (!checks.startsWith('checks passed') && !checks.startsWith('no code checks')) return 'not integrated (checks failed)';
  const { config, exec, store } = ctx.deps;
  try {
    const sha = (await worktreeGit(exec, wt, ['rev-parse', 'HEAD'])).trim();
    const outcome = await withObservedGit(() => integrate(config, exec, store, wt.branch, sha));
    if (outcome === 'merged') {
      // Every INTEGRATION_CHECK_EVERY merges, the full checks on hub/integration, in the background.
      if (integrationStatus(store).sinceCheck >= INTEGRATION_CHECK_EVERY) {
        void checkIntegration(config, exec, store, { hubDir: HUB_HOME, dashboardPort: config.dashboard.port }).catch(() => undefined);
      }
      return 'integrated';
    }
    if (outcome === 'blocked') return 'not integrated (hub/integration is blocked: main conflicts with it)';
    const done = redone(ctx);
    if (done.includes(ctx.card.id)) return 'not integrated (conflicts with hub/integration)';
    store.setState(REDONE_KEY, JSON.stringify([...done, ctx.card.id].slice(-200)));
    return null;
  } catch (err) {
    return `not integrated (${message(err)})`;
  }
}

/**
 * Push the hub branch; done (worktree removed) or failed (worktree kept). `extra` (a researcher's source count)
 * goes after the checks in the result line.
 */
async function publish(ctx: Ctx, wt: Worktree, checks: string, extra: string | null = null): Promise<Card> {
  const stat = await diffstat(ctx, wt);
  assertNotShuttingDown();
  assertGitFileIntact(wt);
  await recordSize(ctx, wt);
  const pushed = await timed(ctx, 'push', () => withObservedGit(() => pushHubBranch(ctx.deps.config, ctx.deps.exec, wt.dir, wt.branch, wt.gitDir)));
  if (!pushed.ok) return fail(ctx, `push failed: ${pushed.error}`);
  if (ctx.deps.handoff) {
    // A worker node: the coordinator merges the pushed branch and finishes the card.
    const sha = (await worktreeGit(ctx.deps.exec, wt, ['rev-parse', 'HEAD'])).trim();
    const result = [`branch ${wt.branch}`, checks, extra, stat].filter(Boolean).join(' · ');
    ctx.deps.handoff({ branch: wt.branch, sha, checks, result });
    ctx.deps.store.finishRun(ctx.runId, 'ok', `${result} · handed to the coordinator`);
    await cleanup(ctx);
    return current(ctx);
  }
  const integration = await timed(ctx, 'integration', () => integrateCard(ctx, wt, checks));
  if (integration === null) {
    // Conflicted with hub/integration: run the card again from the new base (once).
    ctx.deps.store.finishRun(ctx.runId, 'ok', `branch ${wt.branch} conflicts with hub/integration; card requeued to redo on it`);
    await cleanup(ctx);
    ctx.deps.cards.requeue(ctx.card.id);
    return current(ctx);
  }
  const result = [`branch ${wt.branch}`, checks, extra, stat, integration].filter(Boolean).join(' · ');
  // The card store keeps a card whose branch is not on hub/integration failed (`not integrated (…)`), not done.
  ctx.deps.cards.finish(ctx.card.id, 'done', result);
  const after = current(ctx);
  ctx.deps.store.finishRun(ctx.runId, after.status === 'done' ? 'ok' : 'failed', after.result ?? result);
  await cleanup(ctx);
  return current(ctx);
}

/**
 * Steps 2–7 once the run row exists: worktree, worker, change check, commit, checks, push. A stopping hub
 * (HubStoppingError before commit, before/among the checks, before push) leaves the worktree and pushes nothing.
 */
async function work(ctx: Ctx): Promise<Card> {
  const { deps, card } = ctx;
  if (card.kind === 'release') return releaseWork(ctx);
  const workStart = Date.now();
  if (card.decidedAt) ctx.phases?.span('queued', card.decidedAt, new Date(workStart).toISOString());
  const base = await worktreeBase(deps.config, deps.exec);
  // A redo after a conflict with hub/integration gets its own branch: the first attempt's is already on origin.
  const branchSuffix = redone(ctx).includes(card.id) ? '-redo' : '';
  // A researcher gets a docs/-only sparse worktree: no code, root files or .env on disk, no dependencies, no checks.
  const research = isResearch(card);
  const wt = await createWorktree(deps.config, deps.exec, card, { installDeps: false, base, branchSuffix, docsOnly: research });
  ctx.wt = wt;
  deps.cards.markRunning(card.id, ctx.runId, wt.branch);
  // The worktree exists and the card is running: another slot (or a review) may set up now.
  ctx.endSetup?.();
  if (!research) await installDeps(deps.config, deps.exec, wt.dir);
  ctx.phases?.span('setup', new Date(workStart).toISOString(), new Date().toISOString());
  const reply = await timed(ctx, 'agent', () => askWorker(ctx, wt.dir));
  assertNotShuttingDown();
  const integrity = worktreeProblem(wt);
  if (integrity) return fail(ctx, integrity);
  const problem = agentProblem(reply);
  if (problem) return failAndTidy(ctx, problem);
  if ((await worktreeGit(deps.exec, wt, ['status', '--porcelain'])).trim() === '') {
    // A follow-up may only have asked for a check ("run the tests"): finding nothing to change is its answer.
    if (isFollowUp(card)) {
      deps.cards.finish(card.id, 'done', NOTHING_TO_CHANGE_RESULT);
      deps.store.finishRun(ctx.runId, 'ok', NOTHING_TO_CHANGE_RESULT);
      await cleanup(ctx);
      return current(ctx);
    }
    const out = fail(ctx, 'no changes');
    await cleanup(ctx);
    return out;
  }
  assertNotShuttingDown();
  const msg = commitMessage(card);
  // A researcher's change must stay inside docs/research/ and pass the report scan; else nothing is committed or merged.
  const secret = await commit(ctx, wt, msg, research ? researchProblem : undefined);
  if (secret) return fail(ctx, secret);
  assertNotShuttingDown();
  if (research) {
    const sources = await committedSourceCount((args) => worktreeGit(deps.exec, wt, args), wt.dir);
    return publish(ctx, wt, NO_CODE_CHECKS, sourcesText(sources));
  }
  const sandbox = {
    writableRoot: wt.dir, hubDir: HUB_HOME, dataDir: deps.config.dataDir, dashboardPort: deps.config.dashboard.port,
  };
  // Only the packages the hub's commit touches (a docs card skips the test suites).
  const changed = (await worktreeGit(deps.exec, wt, ['diff', '--name-only', 'HEAD~1', 'HEAD'])).split('\n').filter(Boolean);
  const migration = await timed(ctx, 'migration', () => addMigration(ctx, wt, changed, msg));
  if (migration) return fail(ctx, migration);
  assertNotShuttingDown();
  const { report, rerun } = await runTimedChecks(ctx, wt.dir, { sandbox, packages: packagesToCheck(changed, deps.config.profile), ...(deps.config.profile ? { profile: deps.config.profile } : {}) });
  const after = gitFileProblem(wt);
  if (after) return fail(ctx, after);
  return publish(ctx, wt, checksLine(report, rerun));
}

/** The card plus what to tell the owner: the worker result, or (on a usage pause) when the pause ends. */
interface Outcome {
  card: Card;
  notify: boolean;
  pausedUntil?: number;
}

async function runLocked(deps: WorkerDeps, card: Card, endSetup: () => void): Promise<Outcome> {
  let syncError: string | null = null;
  try {
    // A release reads the checkout (changelog, tags): full sync. Other cards only need origin/<branch>.
    if (card.kind === 'release') await syncObserved(deps.config, deps.exec, deps.store);
    else await fetchObserved(deps.config, deps.exec);
  } catch (err) {
    syncError = `Observed clone sync failed: ${message(err)}`;
  }
  const runId = deps.store.createRun('worker', `card ${card.id}`, card.projectId);
  const ctx: Ctx = {
    deps, card, runId, wt: null, endSetup,
    ...(deps.productivity ? { phases: createPhaseRecorder(deps.productivity.writes, { runId, cardId: card.id }) } : {}),
  };
  if (syncError) return { card: fail(ctx, syncError), notify: true };
  try {
    return { card: await work(ctx), notify: true };
  } catch (err) {
    endSetup();
    if (err instanceof HubPausedError) return { card: await pause(ctx, err), notify: false, pausedUntil: err.resumeAt };
    if (err instanceof WorktreeTamperedError) return { card: fail(ctx, err.message), notify: true };
    if (err instanceof HubStoppingError) return { card: fail(ctx, STOPPED_RESULT), notify: true };
    return { card: await failAndTidy(ctx, `Worker run failed: ${message(err)}`), notify: true };
  }
}

/** Worker result, or the pause notice (the notifier sends it once per pause). Errors are ignored. */
async function tell(notifier: Notifier, o: Outcome): Promise<void> {
  if (o.pausedUntil !== undefined) await notifier.paused(o.pausedUntil).catch(() => undefined);
  if (o.notify) await notifier.workerResult(o.card).catch(() => undefined);
}

/**
 * Run one approved card: a worker agent edits a hub/* worktree of the observed clone; the hub commits,
 * runs checks and pushes the hub branch through pushHubBranch. Release cards run releaseWork instead (changelog
 * branch, notes, one tag through pushReleaseTag).
 *
 * Several worker slots may call this at once. A card holds the observed-clone git mutex only while it fetches and
 * its worktree is set up (endSetup); the agent, checks and push then run alongside other slots and alongside a
 * review: a card never moves the clone's checkout, so it needs no run lock. A release card does sync the checkout:
 * it takes the run lock for its whole run, and a busy lock leaves it approved. The status is read again once the
 * card holds the mutex (or the lock).
 */
export async function runCard(deps: WorkerDeps, card: Card): Promise<Card> {
  const fresh = deps.cards.get(card.id);
  // A Claude-session task is carried out by the interactive session (`hub task claim`), never by a hub worker.
  if (!fresh || fresh.status !== 'approved' || fresh.runner !== 'hub') return fresh ?? card;
  const exclusive = fresh.kind === 'release';
  const lock = exclusive ? acquireRunLock(deps.config.dataDir) : null;
  if (exclusive && !lock) return fresh;
  // syncObserved takes the git mutex itself, so a release does not hold it here.
  const unlockGit = exclusive ? () => undefined : await lockObservedGit();
  const endSetup = (): void => { if (!exclusive) unlockGit(); };
  const locked = deps.cards.get(card.id);
  if (!locked || locked.status !== 'approved') {
    lock?.release();
    unlockGit();
    return locked ?? fresh;
  }
  let outcome: Outcome;
  try {
    outcome = await runLocked(deps, locked, endSetup);
  } finally {
    lock?.release();
    unlockGit();
  }
  await tell(deps.notifier, outcome);
  return outcome.card;
}
