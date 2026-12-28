import path from 'node:path';
import { HUB_ENV_FILE } from '../hubDir.js';
import type { Card, CardStore } from '../approvals/cardStore.js';
import { isolationViolation } from '../claude/streamParser.js';
import { discoverEnvFiles, discoverEnvTemplates } from '../envFiles.js';
import { HubPausedError, PAUSE_KEY } from '../orchestrator.js';
import type { ProductivityBundle } from '../bootstrap.js';
import type { PhaseRecorder } from '../productivity/phases.js';
import type { ReviewDeps } from '../reporter/run.js';
import type { Notifier } from '../telegram/notifier.js';
import { loadKnownSecrets } from '../redact.js';
import type { AgentCallResult, HubConfig } from '../types.js';
import { scanStaged, stagedGitlink, type WorktreeGitFn } from './secretScan.js';
import { composeDefaults, isPlaceholderSecret } from './publishedSecrets.js';
import { worktreeProblem, WorktreeTamperedError, type Worktree } from './integrity.js';
import type { FeedbackStore } from '../feedback/store.js';
import { withObservedGit } from '../observedGit.js';
import { branchName, deleteLocalBranch, removeWorktree, worktreeDir, worktreeGit } from './worktree.js';

/** Shared plumbing of one worker card run (runCard.ts, release.ts). */

/** A card pushed by a worker node: the coordinator merges it into hub/integration and finishes the card. */
export interface Handoff {
  branch: string;
  sha: string;
  /** The checks line ("checks passed …", "no code checks …", or failures). */
  checks: string;
  /** The card result without the integration outcome. */
  result: string;
}

export type WorkerDeps = ReviewDeps & {
  cards: CardStore; notifier: Notifier; productivity?: ProductivityBundle; feedback?: FeedbackStore;
  /** Set on a worker node: after the push, hand the card to the coordinator instead of integrating and finishing it. */
  handoff?: (h: Handoff) => void;
};

export interface Ctx {
  deps: WorkerDeps;
  card: Card;
  runId: string;
  /** Set once the worktree exists. */
  wt: Worktree | null;
  /**
   * Ends the setup phase: releases the run lock and the observed-clone mutex so another worker slot (or a review)
   * can start. Called once the card's worktree exists and the card is marked running; idempotent. Must also run
   * before any cleanup, which takes the mutex again.
   */
  endSetup?: () => void;
  /** Phase timings of this run; absent when productivity recording is off. */
  phases?: PhaseRecorder;
}

/** Run `fn` as a timed phase when recording is on; recording never changes the outcome. */
export function timed<T>(ctx: Ctx, phase: Parameters<PhaseRecorder['time']>[0], fn: () => Promise<T>): Promise<T> {
  return ctx.phases ? ctx.phases.time(phase, fn) : fn();
}

/** The hub's commit identity; worker agents never commit. */
export const HUB_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Development Hub', GIT_AUTHOR_EMAIL: 'hub@development-hub.invalid',
  GIT_COMMITTER_NAME: 'Development Hub', GIT_COMMITTER_EMAIL: 'hub@development-hub.invalid',
};

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function current(ctx: Ctx): Card {
  return ctx.deps.cards.get(ctx.card.id) ?? ctx.card;
}

/** Card failed, run failed; the worktree (if any) is kept for inspection. */
export function fail(ctx: Ctx, why: string): Card {
  ctx.deps.cards.finish(ctx.card.id, 'failed', why);
  ctx.deps.store.finishRun(ctx.runId, 'failed', why);
  return current(ctx);
}

/** Best-effort cleanup of the worktree and its local hub/* branch; failures are ignored. */
export async function cleanup(ctx: Ctx): Promise<void> {
  const { config, exec } = ctx.deps;
  const wt = ctx.wt;
  if (!wt) return;
  ctx.endSetup?.();
  await withObservedGit(async () => {
    await removeWorktree(config, exec, wt.dir).catch(() => undefined);
    await deleteLocalBranch(config, exec, wt.branch).catch(() => undefined);
  });
}

/**
 * Fail the card and, when the attempt left nothing behind (no changes, no commits; or a worktree that was never
 * fully created), remove its worktree and branch: each one is a full checkout plus node_modules (about 1.3 GB),
 * and a broken login or a full disk fails every card in turn. A worktree with work in it is kept for inspection.
 */
export async function failAndTidy(ctx: Ctx, why: string): Promise<Card> {
  const out = fail(ctx, why);
  const { config, exec } = ctx.deps;
  if (!ctx.wt) {
    ctx.endSetup?.();
    await withObservedGit(async () => {
      await removeWorktree(config, exec, worktreeDir(config, ctx.card.id)).catch(() => undefined);
      await deleteLocalBranch(config, exec, branchName(ctx.card)).catch(() => undefined);
    });
    return out;
  }
  const changed = await worktreeGit(exec, ctx.wt, ['status', '--porcelain']).catch(() => 'unknown');
  const ahead = await worktreeGit(exec, ctx.wt, ['rev-list', '--count', `origin/${config.observedBranch}..HEAD`]).catch(() => 'unknown');
  if (changed.trim() === '' && ahead.trim() === '0') await cleanup(ctx);
  return out;
}

/** Usage pause: drop the attempt so a retry can recreate it, card back to approved, run paused. */
export async function pause(ctx: Ctx, err: HubPausedError): Promise<Card> {
  await cleanup(ctx);
  ctx.deps.cards.requeue(ctx.card.id);
  const summary = `Paused for the usage limit until ${new Date(err.resumeAt).toISOString()}; card requeued`;
  ctx.deps.store.finishRun(ctx.runId, 'paused', summary);
  return current(ctx);
}

export function pausedFromState(ctx: Ctx): HubPausedError {
  const until = Number(ctx.deps.store.getState(PAUSE_KEY));
  return new HubPausedError(Number.isFinite(until) && until > 0 ? until : ctx.deps.now());
}

/** Why the agent's reply rules out committing, or null when it may proceed. */
export function agentProblem(result: AgentCallResult): string | null {
  const breach = isolationViolation(result.init);
  if (breach) return `worker isolation breach: ${breach}`;
  if (result.status !== 'ok') {
    // The CLI often reports the reason (an expired login, an API error) in its result text, not stderr.
    const why = (result.stderr.trim() || result.text.trim()).replace(/\s+/g, ' ').slice(-500);
    return `worker ended with status ${result.status}: ${why}`.trim();
  }
  return null;
}

/** Ask the card's worker role in `dir`; a usage-limited reply throws the pause. */
export async function askAgent(ctx: Ctx, dir: string, prompt: string): Promise<AgentCallResult> {
  const { card, deps } = ctx;
  const reply = await deps.orchestrator.send({
    runId: ctx.runId, runType: 'worker', from: 'reporter', to: card.workerRole, cwd: dir,
    prompt, parentMessageId: null,
  });
  if (reply.result.status === 'usage_limited') throw pausedFromState(ctx);
  return reply.result;
}

/** Known secret values, from the same env files the redactor uses plus hub/.env. */
export function knownSecrets(config: HubConfig, hubEnvFile: string | null = HUB_ENV_FILE): string[] {
  const files = [...config.secretEnvFiles, ...discoverEnvFiles(config.observedRepoPath), ...(hubEnvFile ? [hubEnvFile] : [])];
  return loadKnownSecrets([...new Set(files)]);
}

/**
 * The known secrets a commit is scanned for, less the values already committed in the observed repo's env
 * templates: a local `.env` still holding the `.env.example` placeholder would otherwise block every edit of
 * the template. Dev defaults committed in the root compose files and placeholder values (`change-me…`,
 * `<your-secret>`) are left out too. Redaction (Telegram, dashboard, release notes) keeps masking all of knownSecrets.
 */
export function commitScanSecrets(config: HubConfig, hubEnvFile?: string | null): string[] {
  const root = config.observedRepoPath;
  const published = new Set([...loadKnownSecrets(discoverEnvTemplates(root)), ...composeDefaults(root)]);
  return knownSecrets(config, hubEnvFile).filter((s) => !published.has(s) && !isPlaceholderSecret(s));
}

/** Throws WorktreeTamperedError when the `.git` pointer changed or a symlink leads outside the worktree. */
function assertWorktreeSound(wt: Worktree): void {
  const problem = worktreeProblem(wt);
  if (problem) throw new WorktreeTamperedError(problem);
}

/** A further check of what is staged (the researcher's path guard and report scan): why to refuse, or null. */
export type StagedCheck = (git: WorktreeGitFn, dir: string) => Promise<string | null>;

/**
 * Stage everything, refuse when a secret is staged or `extra` objects (returns why), else commit as the hub with
 * `msg`.
 */
export async function commit(ctx: Ctx, wt: Worktree, msg: string, extra?: StagedCheck): Promise<string | null> {
  const { deps } = ctx;
  const git = (args: string[]): Promise<string> => worktreeGit(deps.exec, wt, args);
  await git(['add', '-A']);
  const gitlink = await stagedGitlink(git);
  if (gitlink) return gitlink;
  const secret = await scanStaged(git, wt.dir, commitScanSecrets(deps.config));
  if (secret) return secret;
  const refused = extra ? await extra(git, wt.dir) : null;
  if (refused) return refused;
  assertWorktreeSound(wt);
  await worktreeGit(deps.exec, wt, ['commit', '--no-verify', '--no-gpg-sign', '-m', msg], HUB_IDENTITY);
  return null;
}

