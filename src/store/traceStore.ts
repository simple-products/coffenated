import { randomUUID } from 'node:crypto';
import { DEFAULT_PROJECT_ID } from '../projects/ids.js';
import { DatabaseSync } from 'node:sqlite';
import { currentOwner, type ProcessOwner } from '../processOwner.js';
import type { Redactor } from '../redact.js';
import type { AgentCallResult, PlanUsageReading, RunType, TokenUsage } from '../types.js';
import { MIGRATIONS } from './schema.js';
import { createReads, type ThreadEntry } from './traceReads.js';

export type { ThreadEntry } from './traceReads.js';

export type RunStatus = 'running' | 'ok' | 'partial' | 'failed' | 'paused';

export interface TraceStore {
  /** A new running run of `projectId` (default DEFAULT_PROJECT_ID). */
  createRun(type: RunType, trigger: string, projectId?: string): string;
  finishRun(runId: string, status: Exclude<RunStatus, 'running'>, summary?: string): void;
  /**
   * Runs still `running` → failed with `summary`; returns their ids. Call only while holding the run lock.
   * Smoke runs (which take no lock) started after `spareSmokeSince` are left alone.
   */
  failRunningRuns(summary: string, spareSmokeSince: string): string[];
  /**
   * Runs and invocations still `running` whose owner process `alive` says is gone → failed with `summary`
   * (invocations: status error). Rows without a recorded owner are left alone. Returns the failed run ids.
   */
  failOrphanedRuns(summary: string, alive: (o: ProcessOwner) => boolean): string[];
  addMessage(m: { runId: string; fromAgent: string; toAgent: string; body: string; parentId: string | null }): string;
  createInvocation(i: { runId: string; role: string; requestMessageId: string; systemPrompt: string }): string;
  finishInvocation(invocationId: string, result: AgentCallResult, replyMessageId: string): void;
  runTokens(runId: string): TokenUsage;
  getThread(runId: string): ThreadEntry[];
  latestPlanUsage(): PlanUsageReading[];
  getState(key: string): string | null;
  setState(key: string, value: string): void;
  close(): void;
}

type Row = Record<string, unknown>;

const now = (): string => new Date().toISOString();

/** Resolves to `never` for promise-like T, so an async callback fails to typecheck. */
export type Sync<T> = T extends PromiseLike<unknown> ? never : T;

const isThenable = (v: unknown): boolean =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';

/** Run `fn` atomically. `fn` must be synchronous: an async one would COMMIT before its work finishes. */
export function inTransaction<T>(db: DatabaseSync, fn: () => Sync<T>): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    if (isThenable(result)) throw new TypeError('transaction callback must be synchronous');
    db.exec('COMMIT');
    return result as T;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    inTransaction(db, () => {
      db.exec(MIGRATIONS[v] as string);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
  }
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

type RunWrites = Pick<
  TraceStore, 'createRun' | 'finishRun' | 'failRunningRuns' | 'failOrphanedRuns' | 'addMessage' | 'setState'
>;

const ownerOf = (r: Row): ProcessOwner | null =>
  typeof r.owner_pid === 'number' && typeof r.owner_started_at === 'string'
    ? { pid: r.owner_pid, startedAt: r.owner_started_at }
    : null;

function createRunWrites(db: DatabaseSync, redactor: Redactor, owner: ProcessOwner): RunWrites {
  const insRun = db.prepare(
    'INSERT INTO runs (id, type, trigger, status, started_at, owner_pid, owner_started_at, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const updRun = db.prepare('UPDATE runs SET status = ?, summary = ?, finished_at = ? WHERE id = ?');
  const failRun = db.prepare(
    "UPDATE runs SET status = 'failed', summary = ?, finished_at = ? WHERE id = ? AND status = 'running'",
  );
  const failRunInvs = db.prepare(
    "UPDATE invocations SET status = 'error', result_text = COALESCE(result_text, ?), finished_at = ? WHERE run_id = ? AND status = 'running'",
  );
  const failInv = db.prepare(
    "UPDATE invocations SET status = 'error', result_text = COALESCE(result_text, ?), finished_at = ? WHERE id = ? AND status = 'running'",
  );
  const owned = (table: 'runs' | 'invocations'): Row[] => db.prepare(
    `SELECT id, owner_pid, owner_started_at FROM ${table} WHERE status = 'running' AND owner_pid IS NOT NULL ORDER BY rowid`,
  ).all() as Row[];
  const deadIds = (rows: Row[], dead: (o: ProcessOwner) => boolean): string[] =>
    rows.filter((r) => { const o = ownerOf(r); return o !== null && dead(o); }).map((r) => r.id as string);
  const nextSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE run_id = ?');
  const insMsg = db.prepare(
    'INSERT INTO messages (id, run_id, parent_id, from_agent, to_agent, body, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const upState = db.prepare(
    'INSERT INTO hub_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  return {
    createRun(type, trigger, projectId = DEFAULT_PROJECT_ID) {
      const id = randomUUID();
      insRun.run(id, type, redactor.text(trigger), 'running', now(), owner.pid, owner.startedAt, projectId);
      return id;
    },
    finishRun(runId, status, summary) {
      updRun.run(status, summary === undefined ? null : redactor.text(summary), now(), runId);
    },
    failRunningRuns(summary, spareSmokeSince) {
      return inTransaction(db, () => {
        const ids = (db.prepare(
          "SELECT id FROM runs WHERE status = 'running' AND NOT (type = 'smoke' AND started_at > ?) ORDER BY rowid",
        ).all(spareSmokeSince) as Row[]).map((r) => r.id as string);
        for (const id of ids) {
          updRun.run('failed', redactor.text(summary), now(), id);
          failRunInvs.run(redactor.text(summary), now(), id);
        }
        return ids;
      });
    },
    failOrphanedRuns(summary, alive) {
      // One liveness check per owner (it may run `ps`); a dead process usually leaves a run and its invocation.
      const verdicts = new Map<string, boolean>();
      const dead = (o: ProcessOwner): boolean => {
        const key = `${o.pid}@${o.startedAt}`;
        if (!verdicts.has(key)) verdicts.set(key, !alive(o));
        return verdicts.get(key) === true;
      };
      const runIds = deadIds(owned('runs'), dead);
      const invIds = deadIds(owned('invocations'), dead);
      if (runIds.length === 0 && invIds.length === 0) return [];
      const text = redactor.text(summary);
      return inTransaction(db, () => {
        const at = now();
        // `AND status = 'running'` again: the owner may have finished the row since the select.
        const failed = runIds.filter((id) => failRun.run(text, at, id).changes > 0);
        for (const id of failed) failRunInvs.run(text, at, id);
        for (const id of invIds) failInv.run(text, at, id);
        return failed;
      });
    },
    addMessage(m) {
      const id = randomUUID();
      const seq = (nextSeq.get(m.runId) as Row).n as number;
      insMsg.run(id, m.runId, m.parentId, m.fromAgent, m.toAgent, redactor.text(m.body), seq, now());
      return id;
    },
    setState(key, value) {
      upState.run(key, value);
    },
  };
}

type InvocationWrites = Pick<TraceStore, 'createInvocation' | 'finishInvocation'>;

function prepareInvocationStatements(db: DatabaseSync) {
  return {
    insInv: db.prepare(
      `INSERT INTO invocations (id, run_id, role, request_message_id, system_prompt, status, started_at,
         owner_pid, owner_started_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
    ),
    updInv: db.prepare(
      `UPDATE invocations SET reply_message_id = ?, status = ?, result_text = ?, stderr = ?,
         input_tokens = ?, output_tokens = ?, cache_creation_tokens = ?, cache_read_tokens = ?,
         cost_usd = ?, duration_ms = ?, num_turns = ?, model = ?, session_id = ?, parse_errors = ?, finished_at = ?,
         init_info = ?
       WHERE id = ?`,
    ),
    getInvRun: db.prepare('SELECT run_id FROM invocations WHERE id = ?'),
    insTool: db.prepare(
      `INSERT INTO tool_calls (id, invocation_id, seq, tool_use_id, name, input_json, output, is_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    insPlan: db.prepare(
      `INSERT INTO plan_usage (run_id, invocation_id, window, utilization, status, resets_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
  };
}

type InvocationStatements = ReturnType<typeof prepareInvocationStatements>;

function writeResult(
  st: InvocationStatements,
  redactor: Redactor,
  w: { id: string; runId: string; result: AgentCallResult; replyMessageId: string },
): void {
  const { id, runId, result } = w;
  const u = result.usage;
  st.updInv.run(
    w.replyMessageId, result.status, redactor.text(result.text), redactor.text(result.stderr),
    u.input, u.output, u.cacheCreation, u.cacheRead,
    result.costUsd, result.durationMs, result.numTurns, result.model, result.sessionId,
    result.parseErrors, now(), result.init === null ? null : JSON.stringify(redactor.value(result.init)), id,
  );
  result.toolCalls.forEach((t, i) => {
    st.insTool.run(
      randomUUID(), id, i, t.toolUseId, t.name,
      JSON.stringify(redactor.value(t.input) ?? null), redactor.text(t.output), t.isError ? 1 : 0,
    );
  });
  for (const p of result.planUsage) {
    st.insPlan.run(runId, id, p.window, p.utilization, p.status, p.resetsAt, now());
  }
}

function createInvocationWrites(db: DatabaseSync, redactor: Redactor, owner: ProcessOwner): InvocationWrites {
  const st = prepareInvocationStatements(db);
  return {
    createInvocation(i) {
      const id = randomUUID();
      st.insInv.run(
        id, i.runId, i.role, i.requestMessageId, redactor.text(i.systemPrompt), now(), owner.pid, owner.startedAt,
      );
      return id;
    },
    finishInvocation(invocationId, result, replyMessageId) {
      const row = st.getInvRun.get(invocationId);
      if (!row) throw new Error(`unknown invocation ${invocationId}`);
      const w = { id: invocationId, runId: row.run_id as string, result, replyMessageId };
      inTransaction(db, () => writeResult(st, redactor, w));
    },
  };
}

/** `owner`: the process recorded on the runs and invocations this store creates (default this one). */
export function createTraceStore(db: DatabaseSync, redactor: Redactor, owner: ProcessOwner = currentOwner()): TraceStore {
  return {
    ...createRunWrites(db, redactor, owner),
    ...createInvocationWrites(db, redactor, owner),
    ...createReads(db),
    close() {
      db.close();
    },
  };
}

export function openStore(file: string, redactor: Redactor): TraceStore {
  return createTraceStore(openDatabase(file), redactor);
}
