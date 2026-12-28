import type http from 'node:http';
import type { CardStore } from '../approvals/cardStore.js';
import { comment, FeedbackError, rejectWithReason, requestChanges } from '../feedback/actions.js';
import { conventionsPath, decideConventions, proposeConventions, readConventions, type LearnDeps } from '../feedback/learn.js';
import type { FeedbackStore } from '../feedback/store.js';
import { readJsonBody } from './body.js';

/**
 * The owner's feedback from the dashboard:
 * - POST /api/cards/<id>/feedback { kind: comment|changes|reject, text }: on a card of any project (the card's own
 *   project is used); changes opens an approved follow-up card, reject rejects an open card and keeps the reason.
 * - GET  /api/conventions[?project=]: the project's conventions, unlearned feedback count, waiting proposal, history.
 * - POST /api/conventions/learn[?project=]: ask for a proposal now (background; one at a time per process).
 * - POST /api/conventions/<proposal id>/accept|reject[?project=].
 */
export const FEEDBACK_PATH = /^\/api\/cards\/([0-9a-f]{4,40})\/feedback$/;
export const CONVENTIONS_PATH = /^\/api\/conventions(?:\/(learn)|\/([0-9a-f]{8})\/(accept|reject))?$/;

/** One project's stores, as the dashboard serves it. */
export interface FeedbackScope {
  projectId: string;
  cards: CardStore;
  feedback: FeedbackStore;
  learner: LearnDeps['boot'];
  /** Tests: where conventions.md lives. */
  conventionsPath?: string;
}

export interface FeedbackRouteDeps {
  sendJson: (res: http.ServerResponse, status: number, value: unknown) => void;
  allowed: (req: http.IncomingMessage) => boolean;
  redact: (s: string) => string;
  log: (line: string) => void;
  /** The scope of project `id` (null when it is not active). */
  scope: (id: string) => FeedbackScope | null;
  /** The project the request is about (?project=, else the configured one). */
  current: string;
  onApproved?: () => void;
}

const MAX_BODY = 8_192;
let learning: string | null = null;

/** Tests only. */
export function resetLearning(): void {
  learning = null;
}

function writeGuard(req: http.IncomingMessage, res: http.ServerResponse, d: FeedbackRouteDeps): boolean {
  if (req.method !== 'POST') {
    req.resume();
    d.sendJson(res.setHeader('Allow', 'POST'), 405, { error: 'method not allowed' });
    return false;
  }
  if (!d.allowed(req)) {
    req.resume();
    d.sendJson(res, 403, { error: 'forbidden' });
    return false;
  }
  return true;
}

export async function feedbackRoute(match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: FeedbackRouteDeps): Promise<void> {
  if (!writeGuard(req, res, d)) return;
  const body = await readJsonBody(req, MAX_BODY);
  if (!body.ok) return d.sendJson(res.setHeader('Connection', 'close'), body.status, { error: 'bad_request' });
  const v = (body.value ?? {}) as Record<string, unknown>;
  const kind = v.kind;
  const text = typeof v.text === 'string' ? v.text : '';
  if (kind !== 'comment' && kind !== 'changes' && kind !== 'reject') return d.sendJson(res, 400, { error: 'bad_request', message: 'kind must be comment, changes or reject' });
  const home = d.scope(d.current);
  const card = home?.cards.get(match[1] as string) ?? null;
  if (!card) return d.sendJson(res, 404, { error: 'not_found' });
  const s = d.scope(card.projectId);
  if (!s) return d.sendJson(res, 409, { error: 'inactive_project', message: `project ${card.projectId} is not active` });
  const deps = { cards: s.cards, feedback: s.feedback };
  try {
    if (kind === 'comment') return d.sendJson(res, 201, { feedback: comment(deps, card.id, text, 'dashboard') });
    if (kind === 'changes') {
      const out = requestChanges(deps, card.id, text, 'dashboard');
      try {
        d.onApproved?.();
      } catch (err) {
        d.log(`dashboard: kick after request changes failed: ${d.redact(err instanceof Error ? err.message : String(err))}`);
      }
      return d.sendJson(res, 201, { feedback: out.feedback, followUp: { id: out.followUp.id, title: out.followUp.title } });
    }
    const r = rejectWithReason(deps, card.id, text, 'dashboard');
    if (!r.ok) return d.sendJson(res, r.reason === 'not_found' ? 404 : 409, { error: r.reason });
    return d.sendJson(res, 200, { rejected: card.id, feedback: r.feedback ?? null });
  } catch (err) {
    if (err instanceof FeedbackError) return d.sendJson(res, 409, { error: 'not_allowed', message: d.redact(err.message) });
    throw err;
  }
}

export async function conventionsRoute(match: RegExpExecArray, req: http.IncomingMessage, res: http.ServerResponse, d: FeedbackRouteDeps): Promise<void> {
  const [, learn, proposalId, decision] = match;
  const s = d.scope(d.current);
  if (!s) {
    req.resume();
    return d.sendJson(res, 404, { error: 'not_found' });
  }
  const ld: LearnDeps = { boot: s.learner, ...(s.conventionsPath ? { conventionsPath: s.conventionsPath } : {}), log: (l) => d.log(`dashboard: ${s.projectId}: ${d.redact(l)}`) };
  if (!learn && !proposalId) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume();
      return d.sendJson(res.setHeader('Allow', 'GET, HEAD'), 405, { error: 'method not allowed' });
    }
    return d.sendJson(res, 200, {
      projectId: s.projectId, conventions: d.redact(readConventions(conventionsPath(ld))), unlearned: s.feedback.unlearned().length,
      pending: s.feedback.pending(), proposals: s.feedback.proposals(5), learning: learning === s.projectId,
    });
  }
  if (!writeGuard(req, res, d)) return;
  req.resume();
  if (learn) {
    if (learning) return d.sendJson(res, 409, { error: 'busy', learning });
    learning = s.projectId;
    void proposeConventions(ld, { force: true }).then((o) => {
      if (o.status !== 'proposed') d.log(`dashboard: ${s.projectId}: learning conventions: ${o.status}${'reason' in o ? `: ${d.redact(o.reason)}` : ''}`);
    }).catch((err: unknown) => {
      d.log(`dashboard: ${s.projectId}: learning conventions failed: ${d.redact(err instanceof Error ? err.message : String(err))}`);
    }).finally(() => {
      learning = null;
    });
    return d.sendJson(res, 202, { learning: s.projectId });
  }
  const done = decideConventions(ld, proposalId as string, decision === 'accept' ? 'accept' : 'reject');
  if (!done) return d.sendJson(res, 409, { error: 'not_waiting' });
  return d.sendJson(res, 200, { proposal: done });
}
