import type { DatabaseSync } from 'node:sqlite';
import type { TraceStore } from '../store/traceStore.js';
import { inTransaction } from '../store/traceStore.js';
import { DEFAULT_PROJECT_ID, projectStateKey } from './ids.js';

/**
 * hub_state keys that belong to one project: its worker halt, integration branch status, review lane and review
 * schedule. Everything else (the subscription pause, the serve heartbeat, Telegram, the supervisor ledgers) is
 * hub-wide.
 */
export const PROJECT_STATE_KEYS: ReadonlySet<string> = new Set([
  'worker_halt', 'integration_status', 'integration_redone',
  'review_request', 'review_running',
  'last_reviewed_sha', 'last_full_slot', 'last_light_slot', 'last_daily_slot', 'tag_fetch_error',
]);

/**
 * `last_<role>_at`: when a weekly reviewer (or the last full review, `last_full_at`) last ran for the project. Keys
 * starting `deps_hash_` hold the lockfile last installed in the project's clone.
 */
const ROLE_RUN_AT = /^last_[a-z][a-z0-9-]*_at$/;

export function isProjectStateKey(key: string): boolean {
  return PROJECT_STATE_KEYS.has(key) || ROLE_RUN_AT.test(key) || key.startsWith('deps_hash_');
}

/** The hub_state key `key` is stored under for `projectId`: `p:<id>:<key>` for project keys, `key` otherwise. */
export function stateKeyFor(projectId: string, key: string): string {
  return isProjectStateKey(key) ? projectStateKey(projectId, key) : key;
}

/**
 * A view of `store` whose project-owned state keys are private to `projectId`. Hub-wide keys pass through, so code
 * written for one project keeps working unchanged inside a multi-project hub.
 */
export function scopeProjectState<T extends Pick<TraceStore, 'getState' | 'setState'>>(store: T, projectId: string): T {
  return {
    ...store,
    getState: (key: string) => store.getState(stateKeyFor(projectId, key)),
    setState: (key: string, value: string) => store.setState(stateKeyFor(projectId, key), value),
  };
}

const ADOPTED_KEY = 'legacy_project_adopted';

const PROJECT_TABLES = ['approvals', 'runs', 'findings', 'scores', 'metrics', 'phase_timings', 'card_size'] as const;

/**
 * Once per database: give the configured project what was written before projects were tracked. Rows still under
 * DEFAULT_PROJECT_ID move to `projectId` when that project has none of its own yet, and unscoped project state keys
 * move under `p:<id>:`. Recorded in hub_state, so a project added later never takes another project's history.
 * Returns whether anything was adopted.
 */
export function adoptLegacyProject(db: DatabaseSync, projectId: string): boolean {
  return inTransaction(db, () => {
    if (db.prepare('SELECT 1 AS x FROM hub_state WHERE key = ?').get(ADOPTED_KEY)) return false;
    if (projectId !== DEFAULT_PROJECT_ID) {
      const own = PROJECT_TABLES.some((t) => db.prepare(`SELECT 1 AS x FROM ${t} WHERE project_id = ? LIMIT 1`).get(projectId));
      if (!own) {
        for (const t of PROJECT_TABLES) {
          db.prepare(`UPDATE ${t} SET project_id = ? WHERE project_id = ?`).run(projectId, DEFAULT_PROJECT_ID);
        }
      }
    }
    const keys = (db.prepare("SELECT key FROM hub_state WHERE key NOT LIKE 'p:%'").all() as { key: string }[])
      .map((r) => r.key).filter(isProjectStateKey);
    const move = db.prepare('INSERT OR REPLACE INTO hub_state (key, value) SELECT ?, value FROM hub_state WHERE key = ?');
    const drop = db.prepare('DELETE FROM hub_state WHERE key = ?');
    for (const k of keys) {
      move.run(projectStateKey(projectId, k), k);
      drop.run(k);
    }
    db.prepare('INSERT INTO hub_state (key, value) VALUES (?, ?)').run(ADOPTED_KEY, projectId);
    return true;
  });
}
