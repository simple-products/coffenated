import { randomUUID } from 'node:crypto';
import { DEFAULT_PROJECT_ID } from '../projects/ids.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../redact.js';
import { inTransaction, type Sync } from './traceStore.js';

/**
 * Read contract between the Reporter (writer) and the dashboard (reader).
 *
 * A single Reporter run writes ALL project and module scores and all four METRIC_KEYS inside one
 * `transaction`; the dashboard reads the newest run that has scores / metrics, so a partial run
 * would show a mix of old and new data. Metrics are project-level only (no per-module metrics);
 * only scores use PROJECT_MODULE_ID for the project-wide rows, so no real module may use that id.
 */
export const PROJECT_MODULE_ID = 'project';
export const METRIC_KEYS = ['routes_built', 'routes_total', 'tests_passed', 'tests_failed'] as const;
export type MetricKey = (typeof METRIC_KEYS)[number];

export const DIMENSIONS = ['domain', 'tests', 'security', 'docs', 'overall'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface ScoreRow {
  runId: string;
  moduleId: string;
  dimension: Dimension;
  score: number;
  reasons: string;
  createdAt: string;
}

export interface FindingRow {
  id: string;
  runId: string;
  moduleId: string;
  severity: Severity;
  title: string;
  detail: string;
  agent: string;
  fingerprint: string;
  status: 'open' | 'resolved';
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface MetricRow {
  runId: string;
  key: string;
  value: number;
  createdAt: string;
}

export type FindingInput = Pick<
  FindingRow,
  'runId' | 'moduleId' | 'severity' | 'title' | 'detail' | 'agent' | 'fingerprint'
>;

export interface ReviewStore {
  recordScore(s: Omit<ScoreRow, 'createdAt'>): void;
  recordMetric(m: Omit<MetricRow, 'createdAt'>): void;
  upsertFinding(f: FindingInput): void;
  /**
   * Resolve open findings in `moduleIds` raised by one of `agents` and not last seen in `runId`.
   * Call it only after a COMPLETE review of those modules by those agents, inside the same
   * `transaction` as that run's upserts; otherwise a partial review would wrongly resolve findings
   * it never re-checked. Empty `moduleIds` or `agents` resolves nothing.
   */
  resolveFindingsNotSeen(runId: string, moduleIds: string[], agents: string[]): number;
  /**
   * Resolve open findings in `moduleIds` not last seen in `runId`, from any agent except `keepAgents`. Call it only
   * for modules whose full review completed in `runId` (every reviewer asked about the module returned it), inside
   * that run's `transaction`; `keepAgents` are the module's reviewers that were not asked this run.
   * Both resolves stamp `resolved_at` and `resolved_run_id`; `upsertFinding` reopens and clears them.
   */
  resolveModuleFindingsNotSeen(runId: string, moduleIds: string[], keepAgents: string[]): number;
  /** Run `fn` atomically: COMMIT on return, ROLLBACK and rethrow on error. */
  transaction<T>(fn: () => Sync<T>): T;
  latestScores(): { current: ScoreRow[]; previous: ScoreRow[] };
  latestMetrics(): MetricRow[];
  openFindings(opts?: { moduleId?: string; limit?: number }): FindingRow[];
  lastReviewAt(): string | null;
  /** Newest score written by a `full` run; judged scores are only fresh as of this time. */
  lastFullReviewAt(): string | null;
}

type Row = Record<string, unknown>;

const now = (): string => new Date().toISOString();

const toScore = (r: Row): ScoreRow => ({
  runId: r.run_id as string,
  moduleId: r.module_id as string,
  dimension: r.dimension as Dimension,
  score: r.score as number,
  reasons: r.reasons as string,
  createdAt: r.created_at as string,
});

const toMetric = (r: Row): MetricRow => ({
  runId: r.run_id as string,
  key: r.key as string,
  value: r.value as number,
  createdAt: r.created_at as string,
});

const toFinding = (r: Row): FindingRow => ({
  id: r.id as string,
  runId: r.run_id as string,
  moduleId: r.module_id as string,
  severity: r.severity as Severity,
  title: r.title as string,
  detail: r.detail as string,
  agent: r.agent as string,
  fingerprint: r.fingerprint as string,
  status: r.status as 'open' | 'resolved',
  firstSeenAt: r.first_seen_at as string,
  lastSeenAt: r.last_seen_at as string,
});

type Writes = Pick<ReviewStore, 'recordScore' | 'recordMetric' | 'upsertFinding'>;

function createWrites(db: DatabaseSync, redactor: Redactor, P: string): Writes {
  const insScore = db.prepare(
    'INSERT INTO scores (run_id, module_id, dimension, score, reasons, created_at, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insMetric = db.prepare('INSERT INTO metrics (run_id, key, value, created_at, project_id) VALUES (?, ?, ?, ?, ?)');
  const upFinding = db.prepare(
    `INSERT INTO findings (id, run_id, module_id, severity, title, detail, agent, fingerprint, status, first_seen_at, last_seen_at, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
     ON CONFLICT(project_id, module_id, fingerprint) DO UPDATE SET
       run_id = excluded.run_id, severity = excluded.severity, title = excluded.title, detail = excluded.detail,
       status = 'open', last_seen_at = excluded.last_seen_at, resolved_at = NULL, resolved_run_id = NULL`,
  );
  return {
    recordScore(s) {
      if (!Number.isInteger(s.score) || s.score < 0 || s.score > 100) {
        throw new RangeError(`score must be an integer in 0..100, got ${s.score}`);
      }
      if (!(DIMENSIONS as readonly string[]).includes(s.dimension)) {
        throw new RangeError(`unknown dimension "${s.dimension}"`);
      }
      insScore.run(s.runId, s.moduleId, s.dimension, s.score, redactor.text(s.reasons), now(), P);
    },
    recordMetric(m) {
      if (!(METRIC_KEYS as readonly string[]).includes(m.key)) throw new RangeError(`unknown metric key "${m.key}"`);
      if (!Number.isFinite(m.value)) throw new RangeError(`metric ${m.key} must be finite, got ${m.value}`);
      insMetric.run(m.runId, m.key, m.value, now(), P);
    },
    upsertFinding(f) {
      const t = now();
      upFinding.run(
        randomUUID(), f.runId, f.moduleId, f.severity, redactor.text(f.title), redactor.text(f.detail),
        f.agent, f.fingerprint, t, t, P,
      );
    },
  };
}

type Reads = Pick<ReviewStore, 'latestScores' | 'latestMetrics' | 'openFindings' | 'lastReviewAt' | 'lastFullReviewAt'>;

const SEVERITY_RANK = `CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END`;

function createReads(db: DatabaseSync, P: string): Reads {
  const recentScoreRuns = db.prepare('SELECT run_id FROM scores WHERE project_id = ? GROUP BY run_id ORDER BY MAX(id) DESC LIMIT 2');
  const scoresForRun = db.prepare('SELECT * FROM scores WHERE run_id = ? ORDER BY id');
  const newestMetricRun = db.prepare('SELECT run_id FROM metrics WHERE project_id = ? ORDER BY id DESC LIMIT 1');
  const metricsForRun = db.prepare('SELECT * FROM metrics WHERE run_id = ? ORDER BY id');
  const lastReview = db.prepare('SELECT MAX(created_at) AS at FROM scores WHERE project_id = ?');
  const lastFull = db.prepare(
    "SELECT MAX(s.created_at) AS at FROM scores s JOIN runs r ON r.id = s.run_id WHERE s.project_id = ? AND r.type = 'full'",
  );
  return {
    latestScores() {
      const runs = recentScoreRuns.all(P).map((r) => r.run_id as string);
      const load = (id: string | undefined): ScoreRow[] => (id ? scoresForRun.all(id).map(toScore) : []);
      return { current: load(runs[0]), previous: load(runs[1]) };
    },
    latestMetrics() {
      const row = newestMetricRun.get(P);
      return row ? metricsForRun.all(row.run_id as string).map(toMetric) : [];
    },
    openFindings(opts = {}) {
      const params: (string | number)[] = [P];
      let sql = `SELECT * FROM findings WHERE project_id = ? AND status = 'open'`;
      if (opts.moduleId !== undefined) {
        sql += ' AND module_id = ?';
        params.push(opts.moduleId);
      }
      sql += ` ORDER BY ${SEVERITY_RANK}, last_seen_at DESC, rowid DESC`;
      if (opts.limit !== undefined) {
        sql += ' LIMIT ?';
        params.push(opts.limit);
      }
      return db.prepare(sql).all(...params).map(toFinding);
    },
    lastReviewAt() {
      return ((lastReview.get(P) as Row).at as string | null) ?? null;
    },
    lastFullReviewAt() {
      return ((lastFull.get(P) as Row).at as string | null) ?? null;
    },
  };
}

/**
 * Scores, metrics and findings of one project (default DEFAULT_PROJECT_ID): writes are tagged with it, reads and
 * resolutions see only its rows.
 */
export function createReviewStore(db: DatabaseSync, redactor: Redactor, projectId = DEFAULT_PROJECT_ID): ReviewStore {
  const P = projectId;
  return {
    ...createWrites(db, redactor, P),
    ...createReads(db, P),
    transaction: (fn) => inTransaction(db, fn),
    resolveFindingsNotSeen(runId, moduleIds, agents) {
      if (moduleIds.length === 0 || agents.length === 0) return 0;
      return resolveWhere(db, P, runId, moduleIds, `agent IN (${marks(agents)})`, agents);
    },
    resolveModuleFindingsNotSeen(runId, moduleIds, keepAgents) {
      if (moduleIds.length === 0) return 0;
      const keep = keepAgents.length > 0 ? `agent NOT IN (${marks(keepAgents)})` : '1 = 1';
      return resolveWhere(db, P, runId, moduleIds, keep, keepAgents);
    },
  };
}

const marks = (xs: string[]): string => xs.map(() => '?').join(',');

function resolveWhere(db: DatabaseSync, P: string, runId: string, moduleIds: string[], agentSql: string, agents: string[]): number {
  const res = db
    .prepare(
      `UPDATE findings SET status = 'resolved', resolved_at = ?, resolved_run_id = ?
       WHERE project_id = ? AND status = 'open' AND run_id != ? AND module_id IN (${marks(moduleIds)}) AND ${agentSql}`,
    )
    .run(now(), runId, P, runId, ...moduleIds, ...agents);
  return Number(res.changes);
}
