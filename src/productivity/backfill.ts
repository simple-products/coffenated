import type { DatabaseSync } from 'node:sqlite';
import { parseResultLine } from './size.js';

/** Default backfill window: the last 8 weeks cover the slowdown (approved Q4). */
export const BACKFILL_DAYS = 56;

/**
 * Store the change size of finished hub cards that have none, read from the result line the hub wrote
 * (`15 files changed, 965 insertions(+), 40 deletions(-)`). Idempotent: cards that already have a size are skipped.
 * Per-class and complexity figures stay empty; phase timings that were never recorded stay absent ("not recorded").
 */
export function backfillSizes(db: DatabaseSync, now: Date, days = BACKFILL_DAYS): number {
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const rows = db.prepare(
    `SELECT a.id, a.project_id, a.result FROM approvals a LEFT JOIN card_size s ON s.card_id = a.id
     WHERE s.card_id IS NULL AND a.runner = 'hub' AND a.status = 'done' AND a.finished_at >= ?`).all(since) as
    { id: string; project_id: string; result: string | null }[];
  const ins = db.prepare(
    `INSERT OR IGNORE INTO card_size (card_id, project_id, files, added, removed, source) VALUES (?, ?, ?, ?, ?, 'result-line')`);
  let n = 0;
  for (const r of rows) {
    const size = parseResultLine(r.result);
    if (!size) continue;
    ins.run(r.id, r.project_id, size.files, size.added, size.removed);
    n += 1;
  }
  return n;
}
