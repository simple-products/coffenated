import type { DatabaseSync } from 'node:sqlite';
import { MAX_DEPENDENCIES, parseDependsOn } from './cardDeps.js';
import { TaskInputError } from './cardStore.js';

/** Shortest id prefix accepted for a dependency (card ids are 8 hex chars). */
export const MIN_ID_PREFIX = 4;

/** A card id or an id prefix → the one full id it names; TaskInputError when none or several match. */
export function resolveCardId(db: DatabaseSync, ref: string): string {
  const p = ref.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(p) || p.length < MIN_ID_PREFIX) {
    throw new TaskInputError(`not a card id: ${ref} (use at least ${MIN_ID_PREFIX} hex characters)`);
  }
  const rows = db.prepare('SELECT id FROM approvals WHERE substr(id, 1, ?) = ? ORDER BY id LIMIT 2')
    .all(p.length, p) as { id: string }[];
  if (rows.length === 0) throw new TaskInputError(`no card matches ${ref}`);
  if (rows.length > 1) throw new TaskInputError(`${ref} matches more than one card; give more of the id`);
  return (rows[0] as { id: string }).id;
}

/** Ids `start` reaches through depends_on (itself excluded), breadth first. */
function reachable(db: DatabaseSync, start: string[]): Set<string> {
  const sel = db.prepare('SELECT depends_on FROM approvals WHERE id = ?');
  const seen = new Set<string>();
  const todo = [...start];
  while (todo.length > 0) {
    const id = todo.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = sel.get(id) as { depends_on: string } | undefined;
    if (row) todo.push(...parseDependsOn(row.depends_on));
  }
  return seen;
}

/**
 * Resolve and check a dependency list for card `id` (null: a card not created yet): every ref names one card,
 * no duplicates (dropped), not the card itself, at most MAX_DEPENDENCIES, and no cycle back to `id`.
 */
export function checkDependsOn(db: DatabaseSync, id: string | null, refs: readonly string[]): string[] {
  const ids = [...new Set(refs.map((r) => resolveCardId(db, r)))];
  if (ids.length > MAX_DEPENDENCIES) throw new TaskInputError(`at most ${MAX_DEPENDENCIES} dependencies`);
  if (id !== null && ids.includes(id)) throw new TaskInputError('a card cannot depend on itself');
  if (id !== null && reachable(db, ids).has(id)) throw new TaskInputError('dependency cycle: a dependency already waits for this card');
  return ids;
}
