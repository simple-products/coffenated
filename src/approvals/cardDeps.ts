import { failureOf } from '../dashboard/branchStage.js';
import type { Card, CardStatus } from './cardStore.js';

/**
 * Card dependencies: a card may name other cards it waits for (a plan's "Depends on" column). Pure: no I/O, so
 * every result shape a dependency can finish with is tested here.
 */

/** Why a dependency holds the card back: no such card, not done yet, or done but its work never reached hub/integration. */
export type WaitingReason = 'missing' | 'not done' | 'done, not integrated';

/** A dependency that is not satisfied yet. `missing`: no card has that id. */
export interface WaitingOn {
  id: string;
  title: string;
  status: CardStatus | 'missing';
  reason: WaitingReason;
  /** 'done, not integrated': the short failure from its result (e.g. `backend-tests failed`), when it names one. */
  detail: string | null;
}

export interface DependencyState {
  /** True when every dependency is satisfied (always true without dependencies). */
  ready: boolean;
  /** The unsatisfied dependencies, in the card's dependsOn order. */
  waitingOn: WaitingOn[];
}

/** At most this many dependencies per card. */
export const MAX_DEPENDENCIES = 20;

/** Merged into hub/integration by the worker: a stand-alone `integrated` (docs-only cards included), never `not integrated`. */
const INTEGRATED = /(^|[^\w/-])integrated\b/;
const NOT_INTEGRATED = /\bnot integrated\b/;
/**
 * A "Request changes" follow-up whose worker checked and changed nothing: done, with nothing to integrate. Only
 * follow-ups end this way; any other card that changes nothing has failed ('no changes').
 */
export const NOTHING_TO_CHANGE_RESULT = 'nothing to change: the worker checked and no file needed changing';
export const NOTHING_TO_CHANGE = /^nothing to change\b/;
/** The first line of a follow-up card's detail (see followUpDetail). */
export const FOLLOW_UP_PREFIX = 'Follow-up to card ';

/** A follow-up the owner opened with "Request changes" on a finished card. */
export const isFollowUp = (c: Pick<Card, 'kind' | 'source' | 'detail'>): boolean =>
  c.kind === 'task' && c.source === 'owner' && c.detail.startsWith(FOLLOW_UP_PREFIX);

/** The Claude session merged the branch by hand (also after a `not integrated (…)`). */
const MERGED_BY_SESSION = /\bmerged by session\b/;

/**
 * A dependency is satisfied when its card is done AND its work reached hub/integration: the result says
 * `integrated` (but not `not integrated`), or `merged by session`.
 */
export function dependencySatisfied(dep: Pick<Card, 'status' | 'result'>): boolean {
  if (dep.status !== 'done') return false;
  const r = dep.result ?? '';
  if (MERGED_BY_SESSION.test(r) || NOTHING_TO_CHANGE.test(r)) return true;
  return !NOT_INTEGRATED.test(r) && INTEGRATED.test(r);
}

/** What git says about a card branch against hub/integration; 'unknown' when git cannot say. */
export type BranchIntegration = 'merged' | 'not merged' | 'missing' | 'unknown';

type GuardCard = Pick<Card, 'runner' | 'kind' | 'branch'>;

/** A hub worker card (not a release, not a Claude-session task): its work must reach hub/integration to be done. */
export const isWorkerCard = (c: Pick<Card, 'runner' | 'kind'>): boolean => c.runner === 'hub' && c.kind !== 'release';

/**
 * Why a worker card may not be marked done with `result`: a `not integrated (…)` line, or null when it may. Needs a
 * result that says `integrated` (or `merged by session`), a branch, and, when `git` can tell, that branch inside
 * hub/integration. Cards that are not worker cards are never held back.
 */
export function notIntegratedReason(
  card: GuardCard, result: string, git?: (branch: string) => BranchIntegration,
): string | null {
  if (!isWorkerCard(card) || NOTHING_TO_CHANGE.test(result)) return null;
  if (!dependencySatisfied({ status: 'done', result })) {
    return /\bnot integrated \(/.exec(result) ? result.slice(result.indexOf('not integrated (')) : 'not integrated (the result does not say integrated)';
  }
  const branch = card.branch ?? /^branch (hub\/\S+)/.exec(result)?.[1] ?? null;
  if (!branch) return 'not integrated (no branch)';
  const state = git ? git(branch) : 'unknown';
  if (state === 'not merged') return `not integrated (${branch} is not an ancestor of hub/integration)`;
  if (state === 'missing') return `not integrated (branch ${branch} not found)`;
  return null;
}

/**
 * Needs attention: a worker card whose work did not reach hub/integration (failed as `not integrated (…)`, or done
 * without integrating before the card store refused that).
 */
export function needsIntegration(c: Pick<Card, 'runner' | 'kind' | 'status' | 'result'>): boolean {
  if (!isWorkerCard(c)) return false;
  if (c.status === 'done') return !dependencySatisfied(c);
  return c.status === 'failed' && NOT_INTEGRATED.test(c.result ?? '') && !MERGED_BY_SESSION.test(c.result ?? '');
}

/** A done-but-not-integrated card's short failure (the first failed check, else the branch-stage reason), or null. */
export function notIntegratedDetail(result: string | null): string | null {
  const failure = failureOf(result);
  if (!failure) return null;
  return failure.kind === 'checks' && failure.check ? `${failure.check} failed` : failure.reason;
}

type DepCard = Pick<Card, 'id' | 'title' | 'status' | 'result'>;

function waitingOnDep(dep: DepCard): WaitingOn {
  const base = { id: dep.id, title: dep.title, status: dep.status };
  return dep.status === 'done'
    ? { ...base, reason: 'done, not integrated', detail: notIntegratedDetail(dep.result) }
    : { ...base, reason: 'not done', detail: null };
}

/** `card`'s dependencies against the dependency cards found (`deps`); an id with no card there is unsatisfied. */
export function dependencyState(card: Pick<Card, 'dependsOn'>, deps: readonly DepCard[]): DependencyState {
  const byId = new Map(deps.map((d) => [d.id, d]));
  const waitingOn: WaitingOn[] = [];
  for (const id of card.dependsOn) {
    const dep = byId.get(id);
    if (!dep) waitingOn.push({ id, title: '(unknown card)', status: 'missing', reason: 'missing', detail: null });
    else if (!dependencySatisfied(dep)) waitingOn.push(waitingOnDep(dep));
  }
  return { ready: waitingOn.length === 0, waitingOn };
}

/** The stored JSON array → card ids; anything malformed reads as no dependencies. */
export function parseDependsOn(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** `open`, `missing`, or `done, not integrated: backend-tests failed`. */
export function waitingLabel(w: WaitingOn): string {
  if (w.reason === 'done, not integrated') return w.detail ? `done, not integrated: ${w.detail}` : 'done, not integrated';
  return w.status;
}

/** One line for a CLI error or a tooltip: `a1b2c3d4 Title (open), e52e6aaa What-if 1 (done, not integrated: lint failed)`. */
export function waitingText(waitingOn: readonly WaitingOn[]): string {
  return waitingOn.map((w) => `${w.id} ${w.title} (${waitingLabel(w)})`).join(', ');
}
