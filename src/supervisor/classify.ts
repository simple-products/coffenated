import { failureOf } from '../dashboard/branchStage.js';
import { isTransient } from '../workers/queue.js';

/**
 * Why a card failed, classified once for the supervisor. Tier 1 acts only on `infra` (the machine or the network,
 * not the card): `npm ci` / `git worktree` timeouts, network errors, a hub stopped mid-run.
 */
export type FailureClass = 'infra' | 'isolation' | 'secret' | 'checks' | 'conflict' | 'no-changes' | 'unknown';

/** A card result (or a halt reason) → its failure class. */
export function classifyFailure(result: string | null): FailureClass {
  const r = (result ?? '').trim();
  if (r === '') return 'unknown';
  if (/isolation (breach|check)|^isolation:/i.test(r)) return 'isolation';
  if (/^secret detected\b/.test(r)) return 'secret';
  if (/^interrupted\b/.test(r) || isTransient(r)) return 'infra';
  const failure = failureOf(r);
  if (!failure) return 'unknown';
  if (failure.kind === 'checks') return 'checks';
  if (failure.kind === 'conflict') return 'conflict';
  if (failure.kind === 'no-changes') return 'no-changes';
  return 'unknown';
}

/**
 * A short, stable signature of a failure, so the same cause on two cards compares equal: the dashboard's failure
 * reason (else the first line), with numbers, hex ids and quoted paths blurred.
 */
export function failureSignature(result: string | null): string {
  const r = (result ?? '').trim();
  const reason = failureOf(r)?.reason ?? r.split('\n')[0] ?? '';
  return reason
    .replace(/\b[0-9a-f]{7,40}\b/g, '<id>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}
