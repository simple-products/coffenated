import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Bootstrapped } from '../bootstrap.js';
import { projectDir } from '../hubDir.js';
import { extractJson } from '../onboarding/proposal.js';
import { HubPausedError } from '../orchestrator.js';
import type { ConventionProposal, FeedbackStore } from './store.js';

/**
 * Learned conventions: once a project has LEARN_MIN feedback rows no proposal has used, the read-only
 * conventions-keeper agent rewrites the project's conventions.md from them, and the owner accepts or rejects the
 * result. Every agent of the project reads the accepted file (orchestrator: "Project conventions").
 */
export const LEARN_MIN = 3;
/** Automatic proposals at most this often per project (an explicit `learn` ignores it). */
export const LEARN_EVERY_MS = 6 * 60 * 60_000;
export const CONVENTIONS_MAX = 8_000;
const CHANGES_MAX = 20;
/** Project-scoped state key (matches ROLE_RUN_AT in projects/state.ts). */
export const LEARN_AT_KEY = 'last_learn_at';
export const CONVENTIONS_FILE_NAME = 'conventions.md';

export type LearnOutcome =
  | { status: 'proposed'; proposal: ConventionProposal }
  | { status: 'unchanged'; runId: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; runId?: string };

export interface LearnDeps {
  boot: Pick<Bootstrapped, 'config' | 'store' | 'orchestrator' | 'feedback'>;
  /** Where the project's conventions.md lives (default `<project dir>/conventions.md`, as the orchestrator reads it). */
  conventionsPath?: string;
  now?: () => number;
  log?: (line: string) => void;
}

export const conventionsPath = (d: LearnDeps): string =>
  d.conventionsPath ?? path.join(projectDir(d.boot.config.projectId), CONVENTIONS_FILE_NAME);

export function readConventions(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

function store(d: LearnDeps): FeedbackStore {
  if (!d.boot.feedback) throw new Error('feedback is not available for this project');
  return d.boot.feedback;
}

function learnPrompt(projectId: string, current: string, items: ReturnType<FeedbackStore['unlearned']>): string {
  const kind = { comment: 'Comment', changes: 'Requested changes', reject: 'Rejected because' } as const;
  return [
    `Project: ${projectId}`, '',
    '## Current conventions.md', '', current.trim() === '' ? '(empty: there is no file yet)' : current.trim(), '',
    "## The owner's feedback since the last update (oldest first)", '',
    ...items.map((f) => `- ${kind[f.kind]} on "${f.cardTitle || f.cardId}": ${f.text.replace(/\s*\n\s*/g, ' ')}`), '',
    'Propose the new conventions.md as described in your instructions.',
  ].join('\n');
}

export function parseLearned(raw: unknown): { conventions: string; changes: string[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the reply is not a JSON object');
  const { conventions, changes } = raw as Record<string, unknown>;
  if (typeof conventions !== 'string') throw new Error('conventions must be a string');
  if (conventions.length > CONVENTIONS_MAX) throw new Error(`conventions are longer than ${CONVENTIONS_MAX} characters`);
  if (!Array.isArray(changes) || !changes.every((c) => typeof c === 'string')) throw new Error('changes must be a list of strings');
  return { conventions: conventions.trim() === '' ? '' : `${conventions.trim()}\n`, changes: (changes as string[]).slice(0, CHANGES_MAX) };
}

/**
 * Ask the conventions-keeper for a new conventions.md when there is enough feedback. `force` (the owner asked) needs
 * one feedback row and ignores LEARN_EVERY_MS. Never more than one proposal waits per project.
 */
export async function proposeConventions(d: LearnDeps, opts: { force?: boolean } = {}): Promise<LearnOutcome> {
  const fb = store(d);
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => undefined);
  const { store: state, orchestrator, config } = d.boot;
  if (fb.pending()) return { status: 'skipped', reason: 'a conventions proposal is waiting for the owner' };
  const items = fb.unlearned();
  const min = opts.force ? 1 : LEARN_MIN;
  if (items.length < min) return { status: 'skipped', reason: `${items.length} new feedback item(s); ${min} needed` };
  const last = Number(state.getState(LEARN_AT_KEY) ?? 0);
  if (!opts.force && now() - last < LEARN_EVERY_MS) return { status: 'skipped', reason: 'proposed recently' };
  state.setState(LEARN_AT_KEY, String(now()));
  const file = conventionsPath(d);
  const current = readConventions(file);
  const runId = state.createRun('learn', `learn conventions from ${items.length} feedback item(s)`, config.projectId);
  log(`learning conventions from ${items.length} feedback item(s)`);
  let text: string;
  try {
    const { result } = await orchestrator.send({
      runId, runType: 'learn', from: 'hub', to: 'conventions-keeper', prompt: learnPrompt(config.projectId, current, items), parentMessageId: null,
    });
    if (result.status !== 'ok') {
      state.finishRun(runId, 'failed', `conventions-keeper ended ${result.status}`);
      return { status: 'failed', reason: `the conventions-keeper ended ${result.status}`, runId };
    }
    text = result.text;
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    state.finishRun(runId, err instanceof HubPausedError ? 'paused' : 'failed', m);
    return { status: 'failed', reason: m, runId };
  }
  let learned: { conventions: string; changes: string[] };
  try {
    learned = parseLearned(extractJson(text));
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    state.finishRun(runId, 'failed', `invalid reply: ${m}`);
    return { status: 'failed', reason: `invalid reply: ${m}`, runId };
  }
  const ids = items.map((f) => f.id);
  if (learned.conventions.trim() === current.trim() || learned.conventions.trim() === '') {
    fb.dismiss(ids);
    state.finishRun(runId, 'ok', 'nothing general to learn');
    return { status: 'unchanged', runId };
  }
  const proposal = fb.propose({ conventions: learned.conventions, changes: learned.changes, runId, feedbackIds: ids });
  state.finishRun(runId, 'ok', `conventions proposal ${proposal.id}: ${learned.changes.length} change(s)`);
  log(`conventions proposal ${proposal.id} is waiting for the owner`);
  return { status: 'proposed', proposal };
}

/** Accept (write conventions.md) or reject the waiting proposal `id`. Null when it is not waiting. */
export function decideConventions(d: LearnDeps, id: string, decision: 'accept' | 'reject'): ConventionProposal | null {
  const fb = store(d);
  const waiting = fb.getProposal(id);
  if (!waiting || waiting.status !== 'proposed') return null;
  if (decision === 'accept') {
    const file = conventionsPath(d);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, waiting.conventions);
  }
  return fb.decideProposal(id, decision);
}
