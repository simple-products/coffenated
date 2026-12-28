import { TaskInputError } from '../approvals/cardStore.js';
import type { Bootstrapped } from '../bootstrap.js';
import { comment, FeedbackError, rejectWithReason, requestChanges, type FeedbackDeps } from '../feedback/actions.js';
import { decideConventions, proposeConventions, readConventions, conventionsPath } from '../feedback/learn.js';
import { projectBoot } from '../projects/runtime.js';

export interface FeedbackIo {
  out(line: string): void;
  err(line: string): void;
}

export const CARD_FEEDBACK_USAGE = 'usage: hub card comment|changes <id> <text> | hub card reject <id> [reason] | hub card feedback <id>';
export const CONVENTIONS_USAGE = 'usage: hub project conventions <id> [learn|accept|reject]';

/** The card's own project bundle (cards and feedback scoped to it), resolving an id prefix hub-wide. */
function cardProject(boot: Bootstrapped, ref: string): { pb: Bootstrapped; d: FeedbackDeps; id: string } {
  const id = boot.cards.resolveId(ref);
  const card = boot.cards.get(id);
  if (!card) throw new FeedbackError(`no card ${ref}`);
  const pb = projectBoot(boot, card.projectId);
  if (!pb?.feedback) throw new FeedbackError(`card ${id} belongs to project ${card.projectId}, which is not active`);
  return { pb, d: { cards: pb.cards, feedback: pb.feedback }, id };
}

/** `hub card comment|changes|reject|feedback`. */
export function cardFeedbackCommand(boot: Bootstrapped, sub: string, ref: string | undefined, words: string[], io: FeedbackIo): number {
  if (!ref) {
    io.err(CARD_FEEDBACK_USAGE);
    return 1;
  }
  const text = words.join(' ').trim();
  try {
    const { pb, d, id } = cardProject(boot, ref);
    if (sub === 'feedback') {
      const rows = d.feedback.forCard(id);
      if (rows.length === 0) io.out(`card ${id}: no feedback`);
      for (const f of rows) io.out(`${f.at} ${f.kind}${f.followUpId ? ` → card ${f.followUpId}` : ''} (${f.via}): ${f.text}`);
      return 0;
    }
    if ((sub === 'comment' || sub === 'changes') && text === '') {
      io.err(CARD_FEEDBACK_USAGE);
      return 1;
    }
    if (sub === 'comment') {
      comment(d, id, text, 'cli');
      const card = pb.cards.get(id);
      io.out(`card ${id}: comment saved${card && ['open', 'approved', 'queued'].includes(card.status) ? '; its worker will see it' : ''}`);
      return 0;
    }
    if (sub === 'changes') {
      const { followUp } = requestChanges(d, id, text, 'cli');
      io.out(`card ${id}: changes requested; follow-up card ${followUp.id} is approved (hub serve runs it)`);
      return 0;
    }
    if (sub === 'reject') {
      const r = rejectWithReason(d, id, text, 'cli');
      if (!r.ok) {
        io.err(`card ${id}: not rejected (${r.reason})`);
        return 1;
      }
      io.out(`card ${id}: rejected${r.feedback ? ' (reason saved)' : ''}`);
      return 0;
    }
    io.err(CARD_FEEDBACK_USAGE);
    return 1;
  } catch (err) {
    if (err instanceof FeedbackError || err instanceof TaskInputError) {
      io.err(err.message);
      return 1;
    }
    throw err;
  }
}

/** `hub project conventions <id> [learn|accept|reject]`. */
export async function conventionsCommand(boot: Bootstrapped, id: string | undefined, action: string | undefined, io: FeedbackIo): Promise<number> {
  const pb = id ? projectBoot(boot, id) : null;
  if (!id || !pb?.feedback) {
    io.err(id ? `project ${id} is not active` : CONVENTIONS_USAGE);
    return 1;
  }
  const deps = { boot: pb, log: (l: string) => io.out(l) };
  const fb = pb.feedback;
  if (action === undefined) {
    const current = readConventions(conventionsPath(deps));
    io.out(`# ${conventionsPath(deps)}`);
    io.out(current.trim() === '' ? '(no conventions yet)' : current.trimEnd());
    io.out(`${fb.unlearned().length} feedback item(s) not learned yet`);
    const p = fb.pending();
    if (p) {
      io.out('');
      io.out(`Proposal ${p.id} waits for you (hub project conventions ${id} accept|reject):`);
      for (const c of p.changes) io.out(`- ${c}`);
      io.out('');
      io.out(p.conventions.trimEnd());
    }
    return 0;
  }
  if (action === 'learn') {
    const o = await proposeConventions(deps, { force: true });
    if (o.status === 'proposed') io.out(`proposal ${o.proposal.id}: ${o.proposal.changes.length} change(s); review it with hub project conventions ${id}`);
    else if (o.status === 'unchanged') io.out('nothing general to learn from the feedback; conventions unchanged');
    else io.out(`${o.status}: ${o.reason}`);
    return o.status === 'failed' ? 1 : 0;
  }
  if (action === 'accept' || action === 'reject') {
    const p = fb.pending();
    const done = p ? decideConventions(deps, p.id, action) : null;
    if (!done) {
      io.err(`project ${id}: no conventions proposal is waiting`);
      return 1;
    }
    io.out(action === 'accept' ? `conventions updated: ${conventionsPath(deps)}` : `proposal ${done.id} rejected`);
    return 0;
  }
  io.err(CONVENTIONS_USAGE);
  return 1;
}
