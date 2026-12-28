import { proposeRelease, type ProposeDeps, type ProposeResult } from '../release/propose.js';
import type { ReviewOutcome } from '../reporter/run.js';
import type { ReviewStore } from '../store/reviewStore.js';
import type { Notifier } from '../telegram/notifier.js';
import type { Card, CardStore } from './cardStore.js';

export interface AfterReviewDeps {
  review: ReviewStore;
  cards: CardStore;
  notifier: Notifier;
  /** When set, a release is proposed after ok/partial reviews. */
  release?: Omit<ProposeDeps, 'cards' | 'notifier'>;
}

export interface AfterReviewResult {
  created: Card[];
  promoted: Card[];
  obsoleted: Card[];
  release: ProposeResult | null;
}

/** Findings from these agents never become approval cards. */
const NO_CARD_AGENTS = new Set(['product-owner']);

/**
 * Turn the review's open critical/high findings into approval cards and send the notifications.
 * Order matters: obsolete resolved cards first (frees open slots and the per-finding uniqueness), then promote
 * already-queued cards into the freed slots (older cards open before brand-new ones), then create, then promote
 * again (covers any slot still free).
 */
export async function afterReview(
  d: AfterReviewDeps, outcome: ReviewOutcome, pausedUntil: number | null,
): Promise<AfterReviewResult> {
  const obsoleted = d.cards.obsoleteResolved();
  const promotedFirst = d.cards.promoteQueued();
  const created: Card[] = [];
  for (const f of d.review.openFindings()) {
    if (NO_CARD_AGENTS.has(f.agent)) continue;
    const card = d.cards.createForFinding(f);
    if (card) created.push(card);
  }
  const promoted = [...promotedFirst, ...d.cards.promoteQueued()];
  for (const card of [...promoted, ...created]) {
    if (card.status === 'open') await d.notifier.cardOpened(card);
  }
  if (outcome.status === 'failed') await d.notifier.runFailed(outcome.runId ?? 'none', outcome.summary);
  if (outcome.status === 'paused' && pausedUntil !== null) await d.notifier.paused(pausedUntil);
  const release = await maybeProposeRelease(d, outcome);
  return { created, promoted, obsoleted, release };
}

/** A release proposal after a completed review; its failure never affects the finding cards. */
async function maybeProposeRelease(d: AfterReviewDeps, outcome: ReviewOutcome): Promise<ProposeResult | null> {
  if (!d.release || (outcome.status !== 'ok' && outcome.status !== 'partial')) return null;
  try {
    return await proposeRelease({ ...d.release, cards: d.cards, notifier: d.notifier });
  } catch (err) {
    return { skipped: `error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
