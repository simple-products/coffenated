import { randomBytes } from 'node:crypto';
import { DEFAULT_PROJECT_ID } from '../projects/ids.js';
export { DEFAULT_PROJECT_ID };
import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../redact.js';
import { parseTag } from '../release/semver.js';
import { PROJECT_MODULE_ID, type FindingRow } from '../store/reviewStore.js';
import { inTransaction } from '../store/traceStore.js';
import {
  dependencyState, notIntegratedReason, parseDependsOn, waitingText, type BranchIntegration, type DependencyState, type WaitingOn,
} from './cardDeps.js';
import { checkDependsOn, resolveCardId } from './dependsOnDb.js';

export type CardStatus =
  | 'queued' | 'open' | 'approved' | 'running' | 'done' | 'failed' | 'rejected' | 'obsolete';
export type CardKind = 'fix' | 'tests' | 'docs' | 'release' | 'task';
/** Who asked for the card: a review finding, a release proposal, the owner, or Claude. */
export type CardSource = 'finding' | 'release' | 'owner' | 'claude';
/** Who carries out an approved card: the hub worker queue, or the interactive Claude session (`hub task`). */
export type CardRunner = 'hub' | 'claude';
export type WorkerRole = 'fixer' | 'tester' | 'documenter' | 'release-manager' | 'researcher';
/** Roles a task card may name (default fixer); a researcher reads docs/ only and writes docs/research/. */
export const TASK_ROLES = ['fixer', 'researcher'] as const;
export type TaskRole = (typeof TASK_ROLES)[number];
export const isTaskRole = (v: unknown): v is TaskRole => (TASK_ROLES as readonly unknown[]).includes(v);

export interface Card {
  id: string;
  kind: CardKind;
  moduleId: string;
  fingerprint: string;
  title: string;
  detail: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  workerRole: WorkerRole;
  status: CardStatus;
  createdAt: string;
  decidedAt: string | null;
  /** 'auto': a medium/low finding card, approved on creation and run after the owner-approved cards (owner may still skip it). */
  decidedVia: 'telegram' | 'dashboard' | 'cli' | 'auto' | null;
  runId: string | null;
  branch: string | null;
  result: string | null;
  /** Set only on release cards: the version (no `v`) and the full 40-hex target sha. */
  release: { version: string; target: string } | null;
  source: CardSource;
  runner: CardRunner;
  /** Newest task note's time (task cards only; null without notes). */
  lastNoteAt: string | null;
  /** When the work started (claim, task start, or worker start) and ended; null until then. */
  startedAt: string | null;
  finishedAt: string | null;
  /** Cards this one waits for: it is approved, and run, only once each is done and integrated (see cardDeps). */
  dependsOn: string[];
  /** The project the card belongs to (projects.id). */
  projectId: string;
  /** The worker node (its name) that holds or ran the card; null when this hub ran it. */
  nodeId: string | null;
}

export interface TaskNote {
  at: string;
  text: string;
}

export interface NewTask {
  title: string;
  detail: string;
  runner: CardRunner;
  source: 'owner' | 'claude';
  moduleId?: string;
  /** The worker role that carries it out (default 'fixer'). */
  role?: TaskRole;
  status: 'open' | 'approved' | 'running';
  /** Recorded as decided_via when the task is created already approved. */
  via?: 'dashboard' | 'cli';
  /** Card ids or id prefixes (at least 4 hex chars) this task waits for; TaskInputError when one names no card. */
  dependsOn?: string[];
}

/** A task's title or detail is invalid, or Claude already has too many open proposals. */
export class TaskInputError extends Error {}

export type DecideResult =
  | { ok: true; card: Card }
  | { ok: false; reason: 'not_found' | 'already_decided' | 'not_open' }
  /** Approving (or claiming) a card whose dependencies are not done and integrated yet. */
  | { ok: false; reason: 'waiting_on'; waitingOn: WaitingOn[] };

export interface CardStore {
  /**
   * Null when ANY non-obsolete card exists for (moduleId, fingerprint). A new card is allowed only once every
   * earlier card for the pair is obsolete. Critical/high cards open for the owner; medium/low cards are created
   * approved (decided_via 'auto') and never count toward MAX_OPEN_CARDS.
   */
  createForFinding(f: FindingRow): Card | null;
  /**
   * Null while another release card is queued/open/approved/running. Never counts toward MAX_OPEN_CARDS.
   * Rejected/failed release cards for the same version+target become obsolete first (atomically); a done one
   * still collides and throws, so callers check for it.
   * Throws on a version `parseTag('v' + version)` rejects or a target that is not 40 lowercase hex chars.
   */
  createRelease(p: { version: string; target: string; title: string; detail: string }): Card | null;
  /**
   * A task card (kind 'task', severity 'info', fingerprint `task:<id>`, module 'project' by default). Throws
   * TaskInputError for a title outside 1–120 chars (trimmed), a detail over 4,000 chars, or a 21st open Claude
   * proposal. Task cards never count toward MAX_OPEN_CARDS.
   */
  createTask(p: NewTask): Card;
  /** The card's dependencies: ready, or which ones it still waits for. */
  dependencies(card: Pick<Card, 'dependsOn'>): DependencyState;
  /** A card id or prefix (at least 4 hex chars) → the full id; TaskInputError when none or several match. */
  resolveId(ref: string): string;
  /**
   * Replace a queued/open/approved card's dependencies (an empty list clears them). TaskInputError for an unknown
   * or ambiguous id, the card itself, or a cycle; Error for an unknown card or one already running or finished.
   */
  setDependsOn(id: string, refs: string[]): Card;
  /** approved Claude-runner task → running (refused while it waits on dependencies). */
  claim(id: string): DecideResult;
  /** Appends a redacted progress note; throws unless the card is a running task. */
  addNote(id: string, text: string): void;
  /** Oldest first. */
  notes(id: string): TaskNote[];
  /** A running Claude-session task → done/failed; throws for anything else. */
  finishTask(id: string, status: 'done' | 'failed', result: string, branch?: string): void;
  /** Also rejects (skips) an auto-approved card that has not started. Approve is refused while dependencies wait. */
  decide(id: string, decision: 'approve' | 'reject', via: 'telegram' | 'dashboard' | 'cli'): DecideResult;
  markRunning(id: string, runId: string, branch: string): void;
  /** running → approved, clearing runId and branch (a worker run hit a usage pause). */
  requeue(id: string): void;
  /** failed → approved for another attempt (a timeout, not the card's fault); the run row keeps the failure. */
  retryFailed(id: string): void;
  /**
   * A worker card (runner hub, not a release) becomes done only when its branch is on hub/integration (see
   * notIntegratedReason); otherwise it is stored failed with a `not integrated (…)` reason in its result.
   */
  finish(id: string, status: 'done' | 'failed', result: string): void;
  /** Open/queued (and auto-approved, not started) cards whose finding is no longer open become obsolete; returns them. */
  obsoleteResolved(): Card[];
  /** queued → open, oldest first, while fewer than MAX_OPEN_CARDS are open; returns the promoted cards. */
  promoteQueued(): Card[];
  /**
   * The approved hub card to run next: owner-approved first (by decision time), then, with `includeAuto`,
   * auto-approved ones (medium before low, oldest first). `excludeIds` / `excludeModules`: cards other worker slots
   * are running, and their modules (two cards of one module never run at once). A card whose dependencies are not
   * done and integrated is passed over (it stays approved); the next eligible card runs instead.
   */
  nextApproved(opts?: { includeAuto?: boolean; excludeIds?: string[]; excludeModules?: string[] }): Card | null;
  /** Hub-runner cards left running → failed with INTERRUPTED_RESULT (a hub crash/kill left them); returns them. */
  failInterrupted(): Card[];
  /** done/failed cards whose worker run finished at or after `sinceIso`. */
  finishedSince(sinceIso: string): Card[];
  /**
   * Newest first. `order: 'created'` (default) sorts by creation; `'activity'` by the latest of the worker
   * run's finish, the decision, then creation (for history lists).
   */
  list(opts?: { statuses?: CardStatus[]; kinds?: CardKind[]; limit?: number; order?: 'created' | 'activity' }): Card[];
  get(id: string): Card | null;
}

export interface NotificationStore {
  /** true if (kind, ref) was not recorded before; records it. Used for once-only sends. */
  claim(kind: string, ref: string): boolean;
  markSent(kind: string, ref: string, telegramMessageId: number | null, error: string | null): void;
}

export const MAX_OPEN_CARDS = 10;
/** Finding severities that wait for the owner's approval; the rest are approved automatically. */
const OWNER_SEVERITIES = new Set(['critical', 'high']);
const AUTO_DEFAULT: readonly string[] = ['low', 'medium'];
/** Open Claude proposals allowed at once (owner tasks are never capped). */
export const MAX_OPEN_CLAUDE_PROPOSALS = 20;
export const TASK_TITLE_MAX = 120;
export const TASK_DETAIL_MAX = 4000;
/** Every card read selects this: the row plus its newest task note's time. */
const CARD_COLS = 'approvals.*, (SELECT MAX(n.created_at) FROM task_notes n WHERE n.card_id = approvals.id) AS last_note_at';
/** Statuses in which a release card blocks creating another. */
export const RELEASE_ACTIVE: CardStatus[] = ['queued', 'open', 'approved', 'running'];
export const INTERRUPTED_RESULT = 'interrupted: hub stopped while the worker was running';
/** Result of a card whose worker run saw the hub stopping (SIGINT/SIGTERM) and stopped before pushing. */
export const STOPPED_RESULT = 'interrupted: hub stopped during the worker run';

type Row = Record<string, unknown>;

const now = (): string => new Date().toISOString();

function toCard(r: Row): Card {
  return {
    id: r.id as string, kind: r.kind as CardKind, moduleId: r.module_id as string,
    fingerprint: r.fingerprint as string, title: r.title as string, detail: r.detail as string,
    severity: r.severity as Card['severity'], workerRole: r.worker_role as WorkerRole,
    status: r.status as CardStatus, createdAt: r.created_at as string,
    decidedAt: (r.decided_at as string | null) ?? null,
    decidedVia: (r.decided_via as Card['decidedVia']) ?? null,
    runId: (r.run_id as string | null) ?? null, branch: (r.branch as string | null) ?? null,
    result: (r.result as string | null) ?? null,
    release: r.release_version == null || r.release_target == null
      ? null : { version: r.release_version as string, target: r.release_target as string },
    source: r.source as CardSource, runner: r.runner as CardRunner,
    lastNoteAt: (r.last_note_at as string | null) ?? null,
    startedAt: (r.started_at as string | null) ?? null, finishedAt: (r.finished_at as string | null) ?? null,
    dependsOn: parseDependsOn(r.depends_on),
    projectId: (r.project_id as string | undefined) ?? DEFAULT_PROJECT_ID,
    nodeId: typeof r.node_id === 'string' && r.node_id !== 'local' ? r.node_id : null,
  };
}

/** The trimmed title, or TaskInputError. */
function taskTitle(raw: string): string {
  const title = raw.trim();
  if (title.length < 1 || title.length > TASK_TITLE_MAX) {
    throw new TaskInputError(`title must be 1–${TASK_TITLE_MAX} characters`);
  }
  return title;
}

/** qa or checks:*-tests → tests/tester; docs → docs/documenter; everything else → fix/fixer. */
export function classifyFinding(agent: string): { kind: CardKind; workerRole: WorkerRole } {
  if (agent === 'qa' || /^checks:.*-tests$/.test(agent)) return { kind: 'tests', workerRole: 'tester' };
  if (agent === 'docs') return { kind: 'docs', workerRole: 'documenter' };
  return { kind: 'fix', workerRole: 'fixer' };
}

export interface CardStoreOptions {
  /**
   * The project this store writes cards for and lists, counts and queues cards of (default DEFAULT_PROJECT_ID).
   * Lookups by card id (get, decide, finish, ...) work across projects: ids are unique hub-wide.
   */
  projectId?: string;
  /** Finding severities approved without the owner (default low and medium); critical and high always wait. */
  autoApprove?: readonly ('low' | 'medium')[];
  /** Git: is this card branch an ancestor of hub/integration? Without it only the result text and branch are checked. */
  branchIntegration?: (branch: string) => BranchIntegration;
}

export function createCardStore(db: DatabaseSync, redactor: Redactor, opts: CardStoreOptions = {}): CardStore {
  const P = opts.projectId ?? DEFAULT_PROJECT_ID;
  const selId = db.prepare(`SELECT ${CARD_COLS} FROM approvals WHERE id = ?`);
  const selLive = db.prepare(
    "SELECT 1 AS x FROM approvals WHERE project_id = ? AND module_id = ? AND fingerprint = ? AND status != 'obsolete'",
  );
  const countOpen = db.prepare(
    "SELECT COUNT(*) AS n FROM approvals WHERE project_id = ? AND status = 'open' AND kind NOT IN ('release', 'task')",
  );
  const ins = db.prepare(
    `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role,
       status, created_at, decided_at, decided_via, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const countClaudeOpen = db.prepare(
    "SELECT COUNT(*) AS n FROM approvals WHERE project_id = ? AND kind = 'task' AND source = 'claude' AND status = 'open'",
  );
  const insTask = db.prepare(
    `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at,
       decided_at, decided_via, source, runner, started_at, project_id)
     VALUES (?, 'task', ?, ?, ?, ?, 'info', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const openCount = (): number => (countOpen.get(P) as { n: number }).n;
  const get = (id: string): Card | null => {
    const r = selId.get(id) as Row | undefined;
    return r ? toCard(r) : null;
  };
  const must = (id: string): Card => {
    const c = get(id);
    if (!c) throw new Error(`approval card not found: ${id}`);
    return c;
  };
  const dependencies = (card: Pick<Card, 'dependsOn'>): DependencyState =>
    dependencyState(card, card.dependsOn.map(get).filter((c): c is Card => c !== null));
  const waiting = (c: Card): DecideResult | null => {
    const deps = dependencies(c);
    return deps.ready ? null : { ok: false, reason: 'waiting_on', waitingOn: deps.waitingOn };
  };
  const freshId = (): string => {
    for (let i = 0; i < 20; i++) {
      const id = randomBytes(4).toString('hex');
      if (!selId.get(id)) return id;
    }
    throw new Error('could not allocate a unique card id');
  };

  return {
    createForFinding(f) {
      return inTransaction(db, () => {
        if (selLive.get(P, f.moduleId, f.fingerprint)) return null;
        const id = freshId();
        const { kind, workerRole } = classifyFinding(f.agent);
        const at = now();
        const auto = !OWNER_SEVERITIES.has(f.severity) && (opts.autoApprove ?? AUTO_DEFAULT).includes(f.severity as 'low' | 'medium');
        const status = auto ? 'approved' : (openCount() < MAX_OPEN_CARDS ? 'open' : 'queued');
        ins.run(id, kind, f.moduleId, f.fingerprint, redactor.text(f.title), redactor.text(f.detail),
          f.severity, workerRole, status, at, auto ? at : null, auto ? 'auto' : null, P);
        return must(id);
      });
    },
    createRelease(p) {
      if (parseTag(`v${p.version}`) === null) throw new Error(`invalid release version: ${p.version}`);
      if (!/^[0-9a-f]{40}$/.test(p.target)) throw new Error('invalid release target: expected 40 lowercase hex chars');
      return inTransaction(db, () => {
        const marks = RELEASE_ACTIVE.map(() => '?').join(',');
        if (db.prepare(`SELECT 1 AS x FROM approvals WHERE project_id = ? AND kind = 'release' AND status IN (${marks})`)
          .get(P, ...RELEASE_ACTIVE)) return null;
        // A rejected/failed card for the same version+target frees the live fingerprint for a retry.
        db.prepare(
          `UPDATE approvals SET status = 'obsolete' WHERE project_id = ? AND kind = 'release' AND module_id = ? AND fingerprint = ?
             AND status IN ('rejected', 'failed')`,
        ).run(P, PROJECT_MODULE_ID, `release:v${p.version}:${p.target.slice(0, 12)}`);
        const id = freshId();
        db.prepare(
          `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role,
             status, created_at, release_version, release_target, project_id)
           VALUES (?, 'release', ?, ?, ?, ?, 'info', 'release-manager', 'open', ?, ?, ?, ?)`,
        ).run(id, PROJECT_MODULE_ID, `release:v${p.version}:${p.target.slice(0, 12)}`,
          redactor.text(p.title), redactor.text(p.detail), now(), p.version, p.target, P);
        return must(id);
      });
    },
    createTask(p) {
      const title = taskTitle(p.title);
      if (p.detail.length > TASK_DETAIL_MAX) throw new TaskInputError(`detail must be at most ${TASK_DETAIL_MAX} characters`);
      return inTransaction(db, () => {
        if (p.source === 'claude' && p.status === 'open'
          && (countClaudeOpen.get(P) as { n: number }).n >= MAX_OPEN_CLAUDE_PROPOSALS) {
          throw new TaskInputError(`too many open proposals (max ${MAX_OPEN_CLAUDE_PROPOSALS})`);
        }
        const deps = checkDependsOn(db, null, p.dependsOn ?? []);
        const pending = dependencies({ dependsOn: deps });
        // Approved ahead of its dependencies is fine (the queue holds it); only work starting now needs them done.
        if (p.status === 'running' && !pending.ready) throw new TaskInputError(`waits for: ${waitingText(pending.waitingOn)}`);
        const id = freshId();
        const at = now();
        const decided = p.status === 'open' ? null : at;
        insTask.run(id, p.moduleId ?? PROJECT_MODULE_ID, `task:${id}`, redactor.text(title), redactor.text(p.detail),
          p.role ?? 'fixer', p.status, at, decided, decided === null ? null : (p.via ?? null), p.source, p.runner,
          p.status === 'running' ? at : null, P);
        if (deps.length > 0) db.prepare('UPDATE approvals SET depends_on = ? WHERE id = ?').run(JSON.stringify(deps), id);
        return must(id);
      });
    },
    dependencies,
    resolveId: (ref) => resolveCardId(db, ref),
    setDependsOn(id, refs) {
      return inTransaction(db, () => {
        const c = must(id);
        if (!['queued', 'open', 'approved'].includes(c.status)) throw new Error(`card ${id} is ${c.status}; dependencies can no longer change`);
        const deps = checkDependsOn(db, id, refs);
        db.prepare('UPDATE approvals SET depends_on = ? WHERE id = ?').run(JSON.stringify(deps), id);
        return must(id);
      });
    },
    claim(id) {
      return inTransaction(db, (): DecideResult => {
        const c = get(id);
        if (!c) return { ok: false, reason: 'not_found' };
        if (c.kind !== 'task' || c.runner !== 'claude' || c.status !== 'approved') {
          return { ok: false, reason: 'already_decided' };
        }
        const blocked = waiting(c);
        if (blocked) return blocked;
        db.prepare("UPDATE approvals SET status = 'running', started_at = ? WHERE id = ?").run(now(), id);
        return { ok: true, card: must(id) };
      });
    },
    addNote(id, text) {
      const c = get(id);
      if (!c || c.kind !== 'task' || c.status !== 'running') throw new Error(`not a running task: ${id}`);
      db.prepare('INSERT INTO task_notes (card_id, text, created_at) VALUES (?, ?, ?)').run(id, redactor.text(text), now());
    },
    notes(id) {
      return (db.prepare('SELECT text, created_at FROM task_notes WHERE card_id = ? ORDER BY id').all(id) as Row[])
        .map((r) => ({ at: r.created_at as string, text: r.text as string }));
    },
    finishTask(id, status, result, branch) {
      const c = get(id);
      // Only the session ends its own running tasks: an open proposal still needs the owner, and a hub worker
      // finishes its card itself.
      if (!c || c.kind !== 'task' || c.runner !== 'claude' || c.status !== 'running') {
        throw new Error(`not a running Claude-session task: ${id}`);
      }
      db.prepare('UPDATE approvals SET status = ?, result = ?, branch = COALESCE(?, branch), finished_at = ? WHERE id = ?')
        .run(status, redactor.text(result), branch ?? null, now(), id);
    },
    decide(id, decision, via) {
      return inTransaction(db, (): DecideResult => {
        const c = get(id);
        if (!c) return { ok: false, reason: 'not_found' };
        if (c.status === 'queued' || c.status === 'obsolete') return { ok: false, reason: 'not_open' };
        const skipAuto = decision === 'reject' && c.status === 'approved' && c.decidedVia === 'auto';
        if (c.status !== 'open' && !skipAuto) return { ok: false, reason: 'already_decided' };
        db.prepare('UPDATE approvals SET status = ?, decided_at = ?, decided_via = ? WHERE id = ?')
          .run(decision === 'approve' ? 'approved' : 'rejected', now(), via, id);
        return { ok: true, card: must(id) };
      });
    },
    markRunning(id, runId, branch) {
      db.prepare("UPDATE approvals SET status = 'running', run_id = ?, branch = ?, started_at = ? WHERE id = ?")
        .run(runId, branch, now(), id);
    },
    requeue(id) {
      db.prepare(
        "UPDATE approvals SET status = 'approved', run_id = NULL, branch = NULL, started_at = NULL WHERE id = ? AND status = 'running'",
      ).run(id);
    },
    retryFailed(id) {
      db.prepare(
        "UPDATE approvals SET status = 'approved', run_id = NULL, branch = NULL, result = NULL, started_at = NULL, finished_at = NULL WHERE id = ? AND status = 'failed'",
      ).run(id);
    },
    finish(id, status, result) {
      const c = get(id);
      const why = status === 'done' && c ? notIntegratedReason(c, result, opts.branchIntegration) : null;
      const final = why === null || /\bnot integrated\b/.test(result) ? result : `${result} · ${why}`;
      db.prepare('UPDATE approvals SET status = ?, result = ?, finished_at = ? WHERE id = ?')
        .run(why === null ? status : 'failed', redactor.text(final), now(), id);
    },
    obsoleteResolved() {
      return inTransaction(db, () => {
        const rows = db.prepare(
          `SELECT a.id FROM approvals a WHERE a.project_id = ? AND (a.status IN ('open', 'queued') OR (a.status = 'approved' AND a.decided_via = 'auto'))
             AND a.kind NOT IN ('release', 'task')
             AND NOT EXISTS (
             SELECT 1 FROM findings f WHERE f.project_id = a.project_id AND f.module_id = a.module_id
               AND f.fingerprint = a.fingerprint AND f.status = 'open')
           ORDER BY a.created_at, a.rowid`,
        ).all(P) as Row[];
        const upd = db.prepare("UPDATE approvals SET status = 'obsolete' WHERE id = ?");
        for (const r of rows) upd.run(r.id as string);
        return rows.map((r) => must(r.id as string));
      });
    },
    promoteQueued() {
      return inTransaction(db, () => {
        const room = MAX_OPEN_CARDS - openCount();
        if (room <= 0) return [];
        const rows = db.prepare(
          "SELECT id FROM approvals WHERE project_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT ?",
        ).all(P, room) as Row[];
        const upd = db.prepare("UPDATE approvals SET status = 'open' WHERE id = ?");
        for (const r of rows) upd.run(r.id as string);
        return rows.map((r) => must(r.id as string));
      });
    },
    nextApproved(opts) {
      const auto = opts?.includeAuto ? '' : "AND decided_via IS NOT 'auto'";
      const ids = opts?.excludeIds ?? [];
      const mods = opts?.excludeModules ?? [];
      const notIn = (col: string, n: number): string => (n ? `AND ${col} NOT IN (${Array(n).fill('?').join(', ')})` : '');
      // Rows without dependencies decide in SQL; only cards that name some are checked one by one.
      const rows = db.prepare(
        `SELECT ${CARD_COLS} FROM approvals WHERE project_id = ? AND status = 'approved' AND runner = 'hub' ${auto}
           ${notIn('id', ids.length)} ${notIn('module_id', mods.length)}
           ORDER BY decided_via IS 'auto', CASE severity WHEN 'low' THEN 1 ELSE 0 END, decided_at, rowid`,
      ).all(P, ...ids, ...mods) as Row[];
      for (const r of rows) {
        const c = toCard(r);
        if (dependencies(c).ready) return c;
      }
      return null;
    },
    failInterrupted() {
      return inTransaction(db, () => {
        // Claude-session tasks run outside the hub process, so a hub restart says nothing about them.
        const rows = db.prepare(
          // A card a node holds survives a hub restart: its lease expires if the node is gone too.
          "SELECT id FROM approvals WHERE project_id = ? AND status = 'running' AND runner = 'hub' AND node_id = 'local' ORDER BY rowid",
        ).all(P) as Row[];
        const upd = db.prepare("UPDATE approvals SET status = 'failed', result = ?, finished_at = ? WHERE id = ?");
        const at = now();
        for (const r of rows) upd.run(INTERRUPTED_RESULT, at, r.id as string);
        return rows.map((r) => must(r.id as string));
      });
    },
    finishedSince(sinceIso) {
      return (db.prepare(
        `SELECT ${CARD_COLS} FROM approvals JOIN runs r ON r.id = approvals.run_id
         WHERE approvals.project_id = ? AND approvals.status IN ('done', 'failed') AND r.finished_at IS NOT NULL AND r.finished_at >= ?
         ORDER BY r.finished_at, approvals.rowid`,
      ).all(P, sinceIso) as Row[]).map(toCard);
    },
    list(opts = {}) {
      const st = opts.statuses ?? [];
      const kd = opts.kinds ?? [];
      const conds = [
        'project_id = ?',
        ...(st.length ? [`status IN (${st.map(() => '?').join(',')})`] : []),
        ...(kd.length ? [`kind IN (${kd.map(() => '?').join(',')})`] : []),
      ];
      const where = `WHERE ${conds.join(' AND ')}`;
      const lim = opts.limit !== undefined ? 'LIMIT ?' : '';
      const args = [P, ...st, ...kd, ...(opts.limit !== undefined ? [opts.limit] : [])];
      const key = opts.order === 'activity'
        ? 'COALESCE((SELECT r.finished_at FROM runs r WHERE r.id = approvals.run_id), decided_at, created_at)'
        : 'created_at';
      const rows = db.prepare(`SELECT ${CARD_COLS} FROM approvals ${where} ORDER BY ${key} DESC, rowid DESC ${lim}`)
        .all(...args) as Row[];
      return rows.map(toCard);
    },
    get,
  };
}

export function createNotificationStore(db: DatabaseSync): NotificationStore {
  const ins = db.prepare('INSERT OR IGNORE INTO notifications (kind, ref, created_at) VALUES (?, ?, ?)');
  const upd = db.prepare(
    'UPDATE notifications SET sent_at = ?, telegram_message_id = ?, error = ? WHERE kind = ? AND ref = ?',
  );
  return {
    claim(kind, ref) {
      return Number(ins.run(kind, ref, now()).changes) === 1;
    },
    markSent(kind, ref, telegramMessageId, error) {
      upd.run(error === null ? now() : null, telegramMessageId, error, kind, ref);
    },
  };
}
