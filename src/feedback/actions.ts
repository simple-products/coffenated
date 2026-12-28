import { FOLLOW_UP_PREFIX } from '../approvals/cardDeps.js';
import { TASK_DETAIL_MAX, TASK_TITLE_MAX, type Card, type CardStore, type DecideResult } from '../approvals/cardStore.js';
import type { Feedback, FeedbackStore, FeedbackVia } from './store.js';

/** A feedback action the card's state does not allow (or bad input); the message is for the owner. */
export class FeedbackError extends Error {}

export interface FeedbackDeps {
  cards: CardStore;
  feedback: FeedbackStore;
}

function cardOf(d: FeedbackDeps, id: string): Card {
  const card = d.cards.get(id);
  if (!card || card.projectId !== d.feedback.projectId) throw new FeedbackError(`no card ${id} in project ${d.feedback.projectId}`);
  return card;
}

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** A comment on any card of the project. One not run yet (open, approved, queued) passes it to its worker. */
export function comment(d: FeedbackDeps, cardId: string, text: string, via: FeedbackVia): Feedback {
  const card = cardOf(d, cardId);
  try {
    return d.feedback.add({ cardId: card.id, kind: 'comment', text, via });
  } catch (err) {
    throw new FeedbackError(err instanceof Error ? err.message : String(err));
  }
}

/** The follow-up a "request changes" opens: the owner's words first, then what the earlier card was and did. */
export function followUpDetail(card: Card, text: string): string {
  const head = [
    `${FOLLOW_UP_PREFIX}${card.id} (${card.status}${card.branch ? `, branch ${card.branch}` : ''}), requested by the owner.`,
    '', "Owner's requested changes:", text.trim(), '',
  ].join('\n');
  const rest = ['Original card:', card.title, card.detail, '', 'Its result:', card.result ?? '(none)'].join('\n');
  return clip(`${head}\n${rest}`, TASK_DETAIL_MAX);
}

/**
 * "Request changes" on a finished hub card (done or failed, not a release): records the feedback and opens an approved
 * follow-up task in the same module, carried out by the same kind of worker (researcher stays researcher).
 */
export function requestChanges(d: FeedbackDeps, cardId: string, text: string, via: FeedbackVia): { feedback: Feedback; followUp: Card } {
  const card = cardOf(d, cardId);
  if (card.status !== 'done' && card.status !== 'failed') throw new FeedbackError(`card ${card.id} is ${card.status}; request changes on a done or failed card`);
  if (card.kind === 'release') throw new FeedbackError('a release card cannot be changed; reject the release and propose a new one');
  if (card.runner !== 'hub') throw new FeedbackError(`card ${card.id} was carried out by the Claude session; comment on it instead`);
  if (text.trim() === '') throw new FeedbackError('say what should change');
  const followUp = d.cards.createTask({
    title: clip(`Changes: ${card.title.replace(/^Changes: /, '')}`, TASK_TITLE_MAX),
    detail: followUpDetail(card, text), runner: 'hub', source: 'owner', moduleId: card.moduleId,
    role: card.workerRole === 'researcher' ? 'researcher' : 'fixer', status: 'approved', via: via === 'cli' ? 'cli' : 'dashboard',
  });
  const feedback = d.feedback.add({ cardId: card.id, kind: 'changes', text, via, followUpId: followUp.id });
  return { feedback, followUp };
}

/** Reject an open card and keep the reason (it teaches conventions). The reason is optional. */
export function rejectWithReason(
  d: FeedbackDeps, cardId: string, reason: string, via: FeedbackVia,
): DecideResult & { feedback?: Feedback } {
  const card = cardOf(d, cardId);
  const result = d.cards.decide(card.id, 'reject', via);
  if (!result.ok || reason.trim() === '') return result;
  return { ...result, feedback: d.feedback.add({ cardId: card.id, kind: 'reject', text: reason, via }) };
}

/** Comments a worker should see: the owner's comments on this card, oldest first (at most the last 10). */
export function workerFeedback(feedback: Pick<FeedbackStore, 'forCard'> | undefined, cardId: string): string[] {
  if (!feedback) return [];
  return feedback.forCard(cardId).filter((f) => f.kind === 'comment').slice(-10).map((f) => f.text);
}
