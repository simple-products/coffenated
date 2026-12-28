import path from 'node:path';
import { TASK_DETAIL_MAX, TASK_TITLE_MAX, type Card, type CardStore } from '../approvals/cardStore.js';
import { isolationViolation } from '../claude/streamParser.js';
import type { Exec } from '../exec.js';
import { HUB_HOME } from '../hubDir.js';
import { withObservedGit } from '../observedGit.js';
import type { Orchestrator } from '../orchestrator.js';
import { runChecksWithRerun, summarizeChecks, TEST_WORKERS } from '../reporter/checks.js';
import { fetchObserved } from '../reporter/observed.js';
import type { TraceStore } from '../store/traceStore.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import { agentProblem, commitScanSecrets, HUB_IDENTITY } from '../workers/cardRun.js';
import { installDeps } from '../workers/depCache.js';
import { worktreeProblem, type Worktree } from '../workers/integrity.js';
import { worktreeBase } from '../workers/integration.js';
import { pushHubBranch } from '../workers/push.js';
import { sandboxed, sandboxEnv, type SandboxPolicy } from '../workers/seatbelt.js';
import { scanStaged, stagedGitlink } from '../workers/secretScan.js';
import {
  branchName, createWorktree, deleteLocalBranch, removeWorktree, runCmd, worktreeDir, worktreeGit,
} from '../workers/worktree.js';
import { finishAiRun, readAiLedger, writeAiLedger, type AiRunOutcome } from './aiLedger.js';
import { localOrigin } from './aiShip.js';
import { guardPolicy } from './guardPolicy.js';
import { DEFAULT_SUPERVISOR_AI } from './thresholds.js';

/**
 * Tier 2 run (F5/F6), started detached by `hub supervise --once` as `hub supervise --ai-run <card>`: the
 * `supervisor` role diagnoses the incident in its own worktree (branch hub/<card>-supervisor-ai-…) with its own token
 * budget; the hub commits its change (secret scan as for workers), runs the hub tests and the full checks sandboxed,
 * and asks the guard policy. A tighten-only fix that passes waits in the ledger to ship at the next boundary
 * (aiPass); anything else becomes an open card for the owner. Every step is a note on the supervisor card (F7).
 */

export interface AiRunDeps {
  config: HubConfig;
  store: TraceStore;
  cards: CardStore;
  exec: Exec;
  orchestrator: Orchestrator;
  notifier: Notifier;
  redact: (s: string) => string;
  now: () => number;
}

const NPM_TIMEOUT_MS = 15 * 60_000;
const HUB_CHECK_TIMEOUT_MS = 15 * 60_000;
/** Enough context that a changed guard list's whole declaration is inside its hunk (guardPolicy needs it). */
const DIFF_CONTEXT = '-U10000';

const short = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The run's prompt: the evidence on the card plus what to do. */
export function aiPrompt(card: Card): string {
  return [
    `Supervisor card ${card.id}: ${card.title}`,
    '',
    'Evidence:',
    card.detail,
    '',
    'Diagnose why the hub is blocked and, when the cause is in hub/ code or config, fix it there with the smallest change.',
    'Work only inside the current directory and only under hub/. Do not commit; the hub commits, tests and decides.',
    'End with a short plain-text diagnosis and what you changed.',
  ].join('\n');
}

interface HubCheck { name: string; ok: boolean; tail: string }

/** `npx vitest run` (capped at TEST_WORKERS like the product suites, not one worker per core) and `npx tsc --noEmit` in the worktree's hub/, sandboxed like a worker card's checks. */
async function hubChecks(exec: Exec, dir: string, policy: SandboxPolicy): Promise<HubCheck[]> {
  const cwd = path.join(dir, 'hub');
  const out: HubCheck[] = [];
  for (const [name, args] of [['hub-tests', ['vitest', 'run', `--maxWorkers=${TEST_WORKERS}`]], ['hub-typecheck', ['tsc', '--noEmit']]] as const) {
    const call = sandboxed('npx', [...args], policy);
    const r = await exec(call.cmd, call.args, { cwd, timeoutMs: HUB_CHECK_TIMEOUT_MS, env: sandboxEnv('npx', { CI: '1' }) });
    out.push({ name, ok: r.code === 0 && !r.timedOut, tail: `${r.stdout}\n${r.stderr}`.trim().slice(-600) });
  }
  return out;
}

interface Run {
  d: AiRunDeps;
  card: Card;
  note: (text: string) => void;
}

/** Stage all, refuse a gitlink or a secret, commit as the hub. Returns why it refused, or null. */
async function commitFix(r: Run, wt: Worktree): Promise<string | null> {
  const git = (args: string[]): Promise<string> => worktreeGit(r.d.exec, wt, args);
  await git(['add', '-A']);
  const gitlink = await stagedGitlink(git);
  if (gitlink) return gitlink;
  const secret = await scanStaged(git, wt.dir, commitScanSecrets(r.d.config));
  if (secret) return secret;
  const tampered = worktreeProblem(wt);
  if (tampered) return tampered;
  const msg = `fix(hub): ${r.card.title.replace(/\s+/g, ' ')}\n\nHub-Card: ${r.card.id}`;
  await worktreeGit(r.d.exec, wt, ['commit', '--no-verify', '--no-gpg-sign', '-m', msg], HUB_IDENTITY);
  return null;
}

/** Ends the supervisor card (and the ledger entry) and tells the owner. */
async function finish(r: Run, status: 'done' | 'failed', outcome: AiRunOutcome, result: string, branch?: string): Promise<void> {
  const { d, card } = r;
  finishAiRun(d.store, card.id, outcome, d.now());
  d.cards.finishTask(card.id, status, short(d.redact(result), TASK_DETAIL_MAX), branch);
  const done = d.cards.get(card.id);
  if (done && outcome !== 'owner') await d.notifier.supervisorAi(done, 'failed').catch(() => undefined);
}

async function dropWorktree(d: AiRunDeps, wt: Worktree, keepBranch: boolean): Promise<void> {
  await withObservedGit(async () => {
    await removeWorktree(d.config, d.exec, wt.dir).catch(() => undefined);
    if (!keepBranch) await deleteLocalBranch(d.config, d.exec, wt.branch).catch(() => undefined);
  });
}

/** The open card that hands a fix to the owner: where it is, which commit, and why it could not ship. */
export function openOwnerCard(
  d: Pick<AiRunDeps, 'cards' | 'redact'>, card: Card, where: string, sha: string, why: string[],
): Card {
  return d.cards.createTask({
    title: short(`Review supervisor fix: ${card.title.replace(/^Supervisor AI: /, '')}`, TASK_TITLE_MAX),
    detail: short(d.redact(`The AI supervisor (card ${card.id}) wrote a fix it may not ship on its own: ${where}, commit `
      + `${sha.slice(0, 12)}.\nWhy it needs you:\n${why.map((w) => `- ${w}`).join('\n')}\n\nReview the diff; approve this `
      + 'card to have the Claude session merge it, or reject it.'), TASK_DETAIL_MAX),
    runner: 'claude', source: 'claude', status: 'open',
  });
}

/** Not shippable: an open card for the owner names the branch (pushed to a local origin), the verdict and checks. */
async function toOwner(r: Run, wt: Worktree, sha: string, why: string[]): Promise<void> {
  const { d, card } = r;
  const origin = await localOrigin(d.config, d.exec);
  const pushed = origin ? await withObservedGit(() => pushHubBranch(d.config, d.exec, wt.dir, wt.branch, wt.gitDir)) : null;
  const where = pushed?.ok ? `branch ${wt.branch} (pushed to the local origin)` : `branch ${wt.branch} in the hub's observed clone`;
  const owner = openOwnerCard(d, card, where, sha, why);
  await dropWorktree(d, wt, true);
  await finish(r, 'done', 'owner', `needs the owner: card ${owner.id} (${why[0] ?? ''})`, wt.branch);
  await d.notifier.supervisorAi(owner, 'owner').catch(() => undefined);
}

async function work(r: Run, runId: string): Promise<void> {
  const { d, card, note } = r;
  const ai = d.config.supervisor?.ai ?? DEFAULT_SUPERVISOR_AI;
  await fetchObserved(d.config, d.exec);
  const base = await worktreeBase(d.config, d.exec);
  const wt = await withObservedGit(() => createWorktree(d.config, d.exec, card, { installDeps: false, base }));
  note(`worktree ${wt.dir} on ${wt.branch} from ${base}`);
  // Before the agent runs: dependencies come from the base's lockfiles, never from what the agent writes.
  await installDeps(d.config, d.exec, wt.dir);
  await runCmd(d.exec, 'npm', ['ci', '--no-audit', '--no-fund'], path.join(wt.dir, 'hub'), { timeoutMs: NPM_TIMEOUT_MS });
  const reply = await d.orchestrator.send({
    runId, runType: 'worker', from: 'reporter', to: 'supervisor', cwd: wt.dir, prompt: aiPrompt(card), parentMessageId: null,
    budget: { maxTokensPerRun: ai.maxTokens, maxTokensPerAgent: ai.maxTokens, timeoutMs: ai.timeoutMs },
  });
  const summary = short(reply.result.text.trim(), 1500);
  // An unknown plugin in the supervisor's own call is the incident it is fixing (2026-12-01): note it and go on.
  // What it may ship stays bound by the guard policy, the sandboxed checks and the hub's own commit scan.
  const breach = isolationViolation(reply.result.init);
  if (breach) note(`supervisor call isolation: ${breach} (noted; the fix is still bound by the guard policy)`);
  const problem = agentProblem({ ...reply.result, init: null }) ?? worktreeProblem(wt);
  if (problem) {
    await dropWorktree(d, wt, false);
    return finish(r, 'failed', 'failed', `supervisor agent: ${problem}`);
  }
  note(`diagnosis: ${summary || '(no text)'}`);
  if ((await worktreeGit(d.exec, wt, ['status', '--porcelain'])).trim() === '') {
    await dropWorktree(d, wt, false);
    return finish(r, 'done', 'no-fix', `no change; diagnosis: ${summary}`);
  }
  const refused = await commitFix(r, wt);
  if (refused) {
    await dropWorktree(d, wt, false);
    return finish(r, 'failed', 'failed', `fix not committed: ${refused}`);
  }
  const sha = (await worktreeGit(d.exec, wt, ['rev-parse', 'HEAD'])).trim();
  const verdict = guardPolicy(await worktreeGit(d.exec, wt, ['diff', DIFF_CONTEXT, 'HEAD~1', 'HEAD']));
  note(verdict.tightenOnly ? 'guard policy: tighten-only' : `guard policy: needs the owner: ${verdict.reasons.join('; ')}`);
  const policy: SandboxPolicy = { writableRoot: wt.dir, hubDir: HUB_HOME, dataDir: d.config.dataDir, dashboardPort: d.config.dashboard.port };
  const hub = await hubChecks(d.exec, wt.dir, policy);
  const { report, rerun } = await runChecksWithRerun(wt.dir, d.exec, { sandbox: policy, ...(d.config.profile ? { profile: d.config.profile } : {}) });
  const full = summarizeChecks(report, rerun);
  const hubLine = hub.every((c) => c.ok) ? 'hub checks passed' : `hub checks failed: ${hub.filter((c) => !c.ok).map((c) => c.name).join(', ')}`;
  note(`${hubLine}; ${full}`);
  const passed = hub.every((c) => c.ok) && full.startsWith('checks passed');
  if (!verdict.tightenOnly || !passed) {
    const why = [...verdict.reasons, ...(passed ? [] : [`${hubLine}; ${full}`])];
    return toOwner(r, wt, sha, why);
  }
  const l = readAiLedger(d.store);
  l.ship = { cardId: card.id, branch: wt.branch, dir: wt.dir, gitDir: wt.gitDir, sha, readyAt: new Date(d.now()).toISOString(), heldAt: null, heldByUs: false };
  const rec = l.runs.find((x) => x.cardId === card.id);
  if (rec) { rec.finishedAt = l.ship.readyAt; rec.outcome = 'ready'; }
  writeAiLedger(d.store, l);
  note(`ready to ship ${sha.slice(0, 12)}: it ships once no hub card is running (the queue is held until then)`);
}

/**
 * The body of `hub supervise --ai-run <card>`. Does nothing unless the card is a running supervisor card with an
 * unfinished run in the ledger (so a stray or repeated call is harmless).
 */
export async function runAiFix(d: AiRunDeps, cardId: string): Promise<AiRunOutcome | null> {
  const card = d.cards.get(cardId);
  const rec = readAiLedger(d.store).runs.find((x) => x.cardId === cardId);
  if (!card || card.status !== 'running' || card.runner !== 'claude' || !rec || rec.finishedAt !== null) return null;
  const r: Run = { d, card, note: (text) => { try { d.cards.addNote(card.id, d.redact(text)); } catch { /* card ended */ } } };
  const runId = d.store.createRun('worker', `supervisor ai ${card.id}`, card.projectId);
  try {
    await work(r, runId);
  } catch (err) {
    const why = `AI supervisor run failed: ${errText(err)}`;
    if (d.cards.get(card.id)?.status === 'running' && readAiLedger(d.store).ship?.cardId !== card.id) {
      await withObservedGit(async () => {
        await removeWorktree(d.config, d.exec, worktreeDir(d.config, card.id)).catch(() => undefined);
        await deleteLocalBranch(d.config, d.exec, branchName(card)).catch(() => undefined);
      });
      await finish(r, 'failed', 'failed', why);
    }
  }
  const out = readAiLedger(d.store).runs.find((x) => x.cardId === cardId)?.outcome ?? null;
  d.store.finishRun(runId, out === 'failed' || out === null ? 'failed' : 'ok', out ?? 'unknown');
  return out;
}
