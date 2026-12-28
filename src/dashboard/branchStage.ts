import type { Card } from '../approvals/cardStore.js';

/**
 * Where a card's branch stands, from the card row (its free-text `result`) and, when known, git facts about the branch
 * tip. Pure: no I/O, so every result shape the worker writes can be tested here.
 */

/** The steps every branch walks through, in order. */
export const STEPS = ['queued', 'running', 'checks', 'integrated', 'main'] as const;
export type Step = (typeof STEPS)[number];
/** A step, or 'failed' (the step it failed at is `failedAt`). */
export type BranchStage = Step | 'failed';
export const FAILURE_KINDS = ['checks', 'push', 'conflict', 'timeout', 'no-changes', 'interrupted', 'other'] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export const FAILURE_LABELS: Record<FailureKind, string> = {
  checks: 'Checks failed', push: 'Push rejected', conflict: 'Merge conflict', timeout: 'Timed out',
  'no-changes': 'No changes', interrupted: 'Interrupted', other: 'Other',
};

export interface Failure {
  kind: FailureKind;
  /** Plain words, one line. */
  reason: string;
  /** checks: the first failing check and its first failing test, when the result names them. */
  check: string | null;
  test: string | null;
}

export interface ParsedResult {
  /** `branch hub/…` at the start: the worker committed and pushed the branch. */
  branch: string | null;
  checks: 'passed' | 'failed' | 'none' | null;
  checksText: string | null;
  diffstat: string | null;
  integration: 'integrated' | 'not-integrated' | null;
  /** Text inside `not integrated (…)`. */
  notIntegratedWhy: string | null;
  /** Text after `merged by session` (a sha, a date, a note), or null. */
  mergedBySession: string | null;
}

/** Git facts about a branch tip (null fields: git could not say). */
export interface BranchGit {
  sha: string;
  committedAt: string | null;
  /** Commits on the branch that hub/integration does not have. */
  ahead: number | null;
  inIntegration: boolean | null;
  onMain: boolean | null;
}

export interface StageInfo {
  stage: BranchStage;
  failedAt: Step | null;
  failure: Failure | null;
  /** Who got the branch merged: the worker, the Claude session by hand, or only git shows it. */
  mergedBy: 'worker' | 'session' | 'git' | null;
  /** Extra context, e.g. what went wrong before a hand merge. */
  note: string | null;
}

const SEP = /\s+·\s+/;

function segment(result: string, re: RegExp): string | null {
  for (const part of result.split(SEP)) if (re.test(part.trim())) return part.trim();
  return null;
}

/** Text after `not integrated (`, up to its closing paren (or the end); keeps nested parens and newlines. */
function notIntegratedWhy(result: string): string | null {
  const at = result.indexOf('not integrated (');
  if (at < 0) return null;
  let body = result.slice(at + 'not integrated ('.length);
  const tail = body.search(/\)?\s*·\s*merged by session\b/);
  if (tail >= 0) body = body.slice(0, tail);
  return body.replace(/\)\s*$/, '').trim();
}

export function parseResult(result: string | null): ParsedResult {
  const r = result ?? '';
  const checksText = segment(r, /^(checks passed|checks failed:|no code checks)/);
  const checks = checksText === null ? null
    : checksText.startsWith('checks passed') ? 'passed' : checksText.startsWith('no code checks') ? 'none' : 'failed';
  const why = notIntegratedWhy(r);
  const session = /merged by session\b[ \t]*([^\n·]*)/.exec(r);
  const integrated = why === null && r.split(SEP).some((p) => p.trim() === 'integrated');
  return {
    branch: /^branch (hub\/\S+)/.exec(r)?.[1] ?? null,
    checks, checksText,
    diffstat: segment(r, /^\d+ files? changed\b/),
    integration: why !== null ? 'not-integrated' : integrated ? 'integrated' : null,
    notIntegratedWhy: why,
    mergedBySession: session ? (session[1] ?? '').trim() || 'yes' : null,
  };
}

/** `a (1 failed: x; y), b` → items split on commas outside parentheses. */
function splitTop(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function checksFailure(text: string): Failure {
  const items = splitTop(text.replace(/^checks failed:\s*/, '')).map((item) => {
    const m = /^([^(]+?)\s*\((\d+) failed(?::\s*(.*))?\)$/s.exec(item);
    if (!m) return { name: item, failed: null, tests: [] as string[] };
    return { name: (m[1] ?? '').trim(), failed: Number(m[2]), tests: (m[3] ?? '').split(';').map((t) => t.trim()).filter(Boolean) };
  });
  const first = items[0];
  const words = items.map((i) => (i.failed === null ? `${i.name} failed`
    : `${i.name}: ${i.failed} test${i.failed === 1 ? '' : 's'} failed${i.tests[0] ? ` (first: ${i.tests[0]})` : ''}`));
  return { kind: 'checks', reason: words.join('; ') || 'Checks failed', check: first?.name ?? null, test: first?.tests[0] ?? null };
}

const fail = (kind: FailureKind, reason: string): Failure => ({ kind, reason, check: null, test: null });
const firstLine = (s: string, max = 200): string => {
  const line = s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function timeoutFailure(r: string): Failure | null {
  if (/worker ended with status timeout/.test(r)) return fail('timeout', 'The worker agent ran out of time');
  if (!/timed out/.test(r)) return null;
  const what = /npm ci/.test(r) ? 'npm ci (installing dependencies)'
    : /git fetch/.test(r) ? 'git fetch (syncing the observed clone)'
      : /git worktree/.test(r) ? 'git worktree (creating the work folder)'
        : /push/.test(r) ? 'git push' : 'a worker step';
  return fail('timeout', `${what} timed out`);
}

/** Why a branch did not get merged by the worker (`not integrated (…)`). */
function integrationFailure(why: string): Failure {
  if (why.startsWith('checks failed')) return fail('checks', 'Checks failed');
  if (/conflict/.test(why)) {
    return fail('conflict', /blocked/.test(why)
      ? 'hub/integration is blocked: main conflicts with it'
      : 'The branch conflicts with hub/integration (already redone once)');
  }
  if (/non-fast-forward|\[rejected\]/.test(why)) {
    return fail('push', 'Push of hub/integration was rejected (non-fast-forward): it moved while this card merged');
  }
  if (/push .*failed/.test(why)) return timeoutFailure(why) ?? fail('push', `Push failed: ${firstLine(why.replace(/^push of \S+ failed:\s*/, ''))}`);
  return timeoutFailure(why) ?? fail('other', `Not integrated: ${firstLine(why)}`);
}

/** The failure a finished card's result describes, or null when it describes none. */
export function failureOf(result: string | null, parsed: ParsedResult = parseResult(result)): Failure | null {
  const r = (result ?? '').trim();
  if (parsed.checks === 'failed' && parsed.checksText) return checksFailure(parsed.checksText);
  if (parsed.notIntegratedWhy !== null) return integrationFailure(parsed.notIntegratedWhy);
  if (parsed.branch !== null) return null;
  if (/^nothing to change\b/.test(r)) return null; // a follow-up that only checked (cardDeps NOTHING_TO_CHANGE)
  if (/^no changes\b/.test(r)) return fail('no-changes', 'The worker finished without changing any file');
  if (/^interrupted\b/.test(r)) return fail('interrupted', 'The hub stopped while the worker was running');
  const timeout = timeoutFailure(r);
  if (timeout) return timeout;
  if (/^push failed:/.test(r)) {
    return /non-fast-forward|\[rejected\]/.test(r) ? fail('push', 'Push of the card branch was rejected')
      : fail('push', `Push failed: ${firstLine(r.replace(/^push failed:\s*/, ''))}`);
  }
  if (/^secret detected/.test(r)) return fail('other', `Secret scan stopped the commit: ${firstLine(r.replace(/^secret detected:\s*/, ''))}`);
  if (/worker ended with status max_turns/.test(r)) return fail('other', 'The worker agent hit its turn limit');
  if (/^migration not generated/.test(r)) return fail('other', 'The database migration could not be generated');
  return r ? fail('other', firstLine(r.replace(/^Worker run failed:\s*/, 'Worker run failed: '))) : null;
}

const STEP_OF: Record<FailureKind, Step> = {
  checks: 'checks', push: 'integrated', conflict: 'integrated', timeout: 'running', 'no-changes': 'running',
  interrupted: 'running', other: 'running',
};

type StageCard = Pick<Card, 'status' | 'result' | 'runner' | 'branch'> & { kind?: Card['kind'] };

/** Git facts count only when the branch carries the card's own work (a 'no changes' branch tip is just its base). */
function gitCounts(card: StageCard, parsed: ParsedResult): boolean {
  if (card.status === 'done' && card.runner === 'claude') return true;
  return parsed.branch !== null || parsed.mergedBySession !== null;
}

function merged(card: StageCard, parsed: ParsedResult, git: BranchGit | null): StageInfo['mergedBy'] {
  if (parsed.mergedBySession !== null) return 'session';
  if (parsed.integration === 'integrated') return 'worker';
  if (git && gitCounts(card, parsed) && (git.inIntegration === true || git.onMain === true)) return 'git';
  return null;
}

function mergedNote(parsed: ParsedResult, failure: Failure | null, mergedBy: StageInfo['mergedBy']): string | null {
  if (mergedBy === 'session') {
    const what = parsed.mergedBySession && parsed.mergedBySession !== 'yes' ? ` (${parsed.mergedBySession})` : '';
    return `Merged by the Claude session${what}${failure ? ` after: ${failure.reason}` : ''}`;
  }
  if (mergedBy === 'git') return `Git shows this branch merged${failure ? ` although the worker reported: ${failure.reason}` : ''}`;
  return null;
}

/** The card's stage. `git` (may be null) can move a card forward: a branch on main is on main whatever its result says. */
export function branchStage(card: StageCard, git: BranchGit | null): StageInfo {
  const none = { failedAt: null, failure: null, mergedBy: null, note: null };
  if (card.status === 'approved' || card.status === 'open' || card.status === 'queued') return { stage: 'queued', ...none };
  if (card.status === 'running') {
    // The hub commits once the agent is done, then runs the checks: a commit on the branch means checks are under way.
    return { stage: git !== null && (git.ahead ?? 0) > 0 ? 'checks' : 'running', ...none };
  }
  const parsed = parseResult(card.result);
  const release = card.status === 'done' ? /^tag (v\d+\.\d+\.\d+)/.exec(card.result ?? '') : null;
  if (release) {
    // A release tags main itself; its branch only carries the changelog.
    const onMain = git?.onMain === true;
    return {
      stage: onMain ? 'main' : 'integrated', failedAt: null, failure: null, mergedBy: null,
      note: `Released ${release[1]}${onMain ? '' : '; the changelog branch is not on main yet'}`,
    };
  }
  // A Claude-session task's result is a free-text report, not a failure line.
  const failure = card.runner === 'claude' && card.status === 'done' ? null : failureOf(card.result, parsed);
  const mergedBy = merged(card, parsed, git);
  if (mergedBy !== null) {
    const onMain = git !== null && gitCounts(card, parsed) && git.onMain === true;
    return { stage: onMain ? 'main' : 'integrated', failedAt: null, failure: null, mergedBy, note: mergedNote(parsed, failure, mergedBy) };
  }
  if (failure) return { stage: 'failed', failedAt: STEP_OF[failure.kind], failure, mergedBy: null, note: null };
  // Done, nothing failed, never merged: an older card (before automatic integration) or a Claude task left on its branch.
  const why = parsed.branch !== null ? 'Finished before automatic integration and never merged' : `Not merged: ${firstLine(card.result ?? 'no result')}`;
  return { stage: 'failed', failedAt: 'integrated', failure: fail('other', why), mergedBy: null, note: null };
}
