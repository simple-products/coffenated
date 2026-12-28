import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../redact.js';

/**
 * The owner's feedback on a project's cards:
 * - comment: a note on any card; one not run yet carries it into its worker's prompt;
 * - changes: "request changes" on a finished card, which opens a follow-up card (follow_up_id);
 * - reject: the reason given when rejecting a card.
 * Feedback not yet used by a conventions proposal is "unlearned"; a proposal claims the rows it was built from.
 */
export type FeedbackKind = 'comment' | 'changes' | 'reject';
export type FeedbackVia = 'dashboard' | 'cli' | 'telegram';

export interface Feedback {
  id: number;
  cardId: string;
  kind: FeedbackKind;
  text: string;
  via: FeedbackVia;
  followUpId: string | null;
  proposalId: string | null;
  at: string;
}

export type ProposalStatus = 'proposed' | 'accepted' | 'rejected';

export interface ConventionProposal {
  id: string;
  projectId: string;
  status: ProposalStatus;
  /** The whole proposed conventions.md. */
  conventions: string;
  /** What changed and why, one line each. */
  changes: string[];
  runId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface FeedbackStore {
  projectId: string;
  add(p: { cardId: string; kind: FeedbackKind; text: string; via: FeedbackVia; followUpId?: string }): Feedback;
  forCard(cardId: string): Feedback[];
  /** This project's feedback no proposal has used yet, oldest first, with the card title it is about. */
  unlearned(limit?: number): (Feedback & { cardTitle: string })[];
  /** A new proposal built from `feedbackIds` (they become learned). */
  propose(p: { conventions: string; changes: string[]; runId: string | null; feedbackIds: number[] }): ConventionProposal;
  /** Mark feedback as used without a proposal (it taught nothing general). */
  dismiss(feedbackIds: number[]): void;
  /** The proposal waiting for the owner, if any. */
  pending(): ConventionProposal | null;
  proposals(limit?: number): ConventionProposal[];
  getProposal(id: string): ConventionProposal | null;
  /** Accept or reject a waiting proposal; null when it is not waiting. */
  decideProposal(id: string, decision: 'accept' | 'reject'): ConventionProposal | null;
}

export const FEEDBACK_MAX = 2000;
type Row = Record<string, unknown>;

const toFeedback = (r: Row): Feedback => ({
  id: Number(r.id), cardId: r.card_id as string, kind: r.kind as FeedbackKind, text: r.text as string, via: r.via as FeedbackVia,
  followUpId: (r.follow_up_id as string | null) ?? null, proposalId: (r.proposal_id as string | null) ?? null, at: r.created_at as string,
});

const toProposal = (r: Row): ConventionProposal => {
  let changes: string[] = [];
  try {
    const v = JSON.parse(r.changes_json as string) as unknown;
    if (Array.isArray(v)) changes = v.filter((x): x is string => typeof x === 'string');
  } catch {
    // none
  }
  return {
    id: r.id as string, projectId: r.project_id as string, status: r.status as ProposalStatus, conventions: r.conventions as string,
    changes, runId: (r.run_id as string | null) ?? null, createdAt: r.created_at as string, decidedAt: (r.decided_at as string | null) ?? null,
  };
};

export function createFeedbackStore(db: DatabaseSync, redactor: Redactor, projectId: string, now: () => Date = () => new Date()): FeedbackStore {
  const getProposal = (id: string): ConventionProposal | null => {
    const r = db.prepare('SELECT * FROM convention_proposals WHERE id = ? AND project_id = ?').get(id, projectId) as Row | undefined;
    return r ? toProposal(r) : null;
  };
  return {
    projectId,
    add(p) {
      const text = p.text.trim();
      if (text === '') throw new Error('feedback is empty');
      if (text.length > FEEDBACK_MAX) throw new Error(`feedback is longer than ${FEEDBACK_MAX} characters`);
      const r = db.prepare(
        `INSERT INTO card_feedback (card_id, project_id, kind, text, via, follow_up_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      ).get(p.cardId, projectId, p.kind, redactor.text(text), p.via, p.followUpId ?? null, now().toISOString()) as Row;
      return toFeedback(r);
    },
    forCard(cardId) {
      return (db.prepare('SELECT * FROM card_feedback WHERE card_id = ? ORDER BY id').all(cardId) as Row[]).map(toFeedback);
    },
    unlearned(limit = 50) {
      return (db.prepare(
        `SELECT f.*, COALESCE(a.title, '') AS card_title FROM card_feedback f LEFT JOIN approvals a ON a.id = f.card_id
         WHERE f.project_id = ? AND f.proposal_id IS NULL ORDER BY f.id LIMIT ?`,
      ).all(projectId, limit) as Row[]).map((r) => ({ ...toFeedback(r), cardTitle: r.card_title as string }));
    },
    propose(p) {
      const id = randomBytes(4).toString('hex');
      db.exec('BEGIN');
      try {
        db.prepare(
          `INSERT INTO convention_proposals (id, project_id, status, conventions, changes_json, run_id, created_at)
           VALUES (?, ?, 'proposed', ?, ?, ?, ?)`,
        ).run(id, projectId, redactor.text(p.conventions), JSON.stringify(p.changes.map((c) => redactor.text(c))), p.runId, now().toISOString());
        const claim = db.prepare('UPDATE card_feedback SET proposal_id = ? WHERE id = ? AND project_id = ? AND proposal_id IS NULL');
        for (const f of p.feedbackIds) claim.run(id, f, projectId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return getProposal(id) as ConventionProposal;
    },
    dismiss(ids) {
      const mark = db.prepare("UPDATE card_feedback SET proposal_id = '-' WHERE id = ? AND project_id = ? AND proposal_id IS NULL");
      for (const f of ids) mark.run(f, projectId);
    },
    pending() {
      const r = db.prepare(
        "SELECT * FROM convention_proposals WHERE project_id = ? AND status = 'proposed' ORDER BY created_at DESC LIMIT 1",
      ).get(projectId) as Row | undefined;
      return r ? toProposal(r) : null;
    },
    proposals(limit = 10) {
      return (db.prepare('SELECT * FROM convention_proposals WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(projectId, limit) as Row[]).map(toProposal);
    },
    getProposal,
    decideProposal(id, decision) {
      const done = db.prepare(
        "UPDATE convention_proposals SET status = ?, decided_at = ? WHERE id = ? AND project_id = ? AND status = 'proposed'",
      ).run(decision === 'accept' ? 'accepted' : 'rejected', now().toISOString(), id, projectId);
      return Number(done.changes) === 1 ? getProposal(id) : null;
    },
  };
}
