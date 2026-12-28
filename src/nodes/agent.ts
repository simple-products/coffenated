import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createCardStore, type Card } from '../approvals/cardStore.js';
import { createClaudeRunner, type ClaudeRunner } from '../claude/runner.js';
import { loadConfig } from '../config.js';
import { createExec, type Exec } from '../exec.js';
import { createFeedbackStore } from '../feedback/store.js';
import { loadModules } from '../modules.js';
import { createOrchestrator, PAUSE_KEY } from '../orchestrator.js';
import { scopeProjectState } from '../projects/state.js';
import { createRedactor } from '../redact.js';
import { ensureObservedClone } from '../reporter/observed.js';
import { loadRoles } from '../roles.js';
import { createReviewStore } from '../store/reviewStore.js';
import { createTraceStore, openDatabase, type TraceStore } from '../store/traceStore.js';
import type { Notifier } from '../telegram/notifier.js';
import type { HubConfig } from '../types.js';
import type { Handoff, WorkerDeps } from '../workers/cardRun.js';
import { runCard as defaultRunCard } from '../workers/runCard.js';
import { setSandboxMode } from '../workers/seatbelt.js';
import type { JobBundle, NodeInvocation, NodeReport } from './coordinator.js';
import { NODE_API_PREFIX } from './server.js';

/**
 * `hub node`: a worker node. It tells the coordinator what it can run (heartbeat), leases cards while it has free
 * slots, runs each one with the hub's own card runner in its own clone of the project (its own Claude login, git
 * credentials and CPU), pushes the hub/* branch and hands the merge into hub/integration back to the coordinator.
 * Its database (data dir/node.db) is a scratch record of its own runs; the coordinator keeps the real one.
 */
export interface NodeAgentOptions {
  /** Base URL of the coordinator's node API, e.g. http://192.168.1.10:4410. */
  coordinator: string;
  token: string;
  dataDir: string;
  slots: number;
  /** Containment of agent-written code during the checks (process-wide, as bootstrap sets it on the coordinator). */
  sandbox: 'none' | 'seatbelt';
  claudeBin?: string;
  heartbeatMs?: number;
  /** This agent's version (the installed bundle's; see bundle.ts), reported in the heartbeat. */
  version?: string;
  /** The agent version the coordinator serves, from each heartbeat (the installed agent updates itself to it). */
  onAgentVersion?: (version: string) => void;
  log?: (line: string) => void;
  /** Tests. */
  fetch?: typeof fetch;
  runner?: ClaudeRunner;
  exec?: Exec;
  runCard?: (d: WorkerDeps, card: Card) => Promise<Card>;
  onPath?: (cmd: string) => boolean;
  /** Tests: skip cloning the project (the clone exists). */
  skipClone?: boolean;
  now?: () => number;
}

export interface NodeAgent {
  /** Cards running now. */
  running(): string[];
  /** One heartbeat and as many leases as there are free slots (the timer does this on its own). */
  tick(): Promise<void>;
  /** Stop leasing and wait for the running cards. */
  stop(): Promise<void>;
}

const ROLE_FILE = /^[a-z0-9][a-z0-9-]{0,63}\.md$/;
const quiet: Notifier = new Proxy({} as Notifier, { get: () => async () => undefined });

/** Is `cmd` a program on PATH (PATHEXT on Windows)? */
export function onPath(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!/^[A-Za-z0-9._+-]+$/.test(cmd)) return false;
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, cmd + ext.toLowerCase());
      const g = path.join(dir, cmd + ext);
      try {
        if ((existsSync(f) && statSync(f).isFile()) || (existsSync(g) && statSync(g).isFile())) return true;
      } catch {
        // unreadable entry
      }
    }
  }
  return false;
}

/** Replace `dir`'s Markdown files with `files` (names checked: no paths). */
function writeRoles(dir: string, files: { file: string; text: string }[]): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of files) if (ROLE_FILE.test(f.file)) writeFileSync(path.join(dir, f.file), f.text);
}

/** The node's own config for a job's project: its clone and data under data dir/projects/<id>/. */
function projectConfig(o: NodeAgentOptions, job: JobBundle): HubConfig {
  const id = job.project.id;
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Error(`bad project id ${id.slice(0, 40)}`);
  const dir = path.join(o.dataDir, 'projects', id);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'hub.config.json');
  writeFileSync(file, JSON.stringify({
    projectId: id, observedRepoPath: 'observed', dataDir: '.', observedRemote: job.project.repoUrl, observedBranch: job.project.branch,
    sandbox: o.sandbox, workerSlots: 1, contextFiles: job.project.contextFiles, secretEnvFiles: [],
    ...(o.claudeBin ? { claudeBin: o.claudeBin } : {}),
  }, null, 2));
  const conventions = path.join(dir, 'conventions.md');
  writeFileSync(conventions, job.project.conventions);
  const base = loadConfig(file);
  return {
    ...base, budgets: { ...base.budgets, worker: job.project.workerBudget }, conventionsFile: conventions,
    ...(job.project.profile ? { profile: job.project.profile } : {}),
  };
}

/** The leased card as a local row (the node's store only knows the cards it runs). */
function insertCard(db: DatabaseSync, c: Card): void {
  db.prepare('DELETE FROM task_notes WHERE card_id = ?').run(c.id);
  db.prepare('DELETE FROM card_feedback WHERE card_id = ?').run(c.id);
  db.prepare('DELETE FROM approvals WHERE id = ?').run(c.id);
  db.prepare(`INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at,
    decided_at, decided_via, source, runner, project_id, depends_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, 'hub', ?, '[]')`)
    .run(c.id, c.kind, c.moduleId, c.fingerprint, c.title, c.detail, c.severity, c.workerRole, c.createdAt, c.decidedAt, c.decidedVia, c.source, c.projectId);
}

function invocationsOf(db: DatabaseSync, cardId: string, sinceIso: string): NodeInvocation[] {
  return (db.prepare(
    `SELECT i.role, i.status, i.started_at, i.finished_at, i.input_tokens, i.output_tokens, i.cache_creation_tokens, i.cache_read_tokens,
       i.cost_usd, i.num_turns, i.duration_ms, i.model FROM invocations i JOIN runs r ON r.id = i.run_id
     WHERE r.trigger = ? AND r.started_at >= ? ORDER BY i.started_at LIMIT 50`,
  ).all(`card ${cardId}`, sinceIso) as Record<string, unknown>[]).map((r) => ({
    role: r.role as string, status: r.status as string, startedAt: r.started_at as string, finishedAt: (r.finished_at as string | null) ?? null,
    input: Number(r.input_tokens), output: Number(r.output_tokens), cacheCreation: Number(r.cache_creation_tokens), cacheRead: Number(r.cache_read_tokens),
    costUsd: r.cost_usd === null ? null : Number(r.cost_usd), numTurns: Number(r.num_turns), durationMs: Number(r.duration_ms), model: (r.model as string | null) ?? null,
  }));
}

export function startNodeAgent(o: NodeAgentOptions): NodeAgent {
  const log = o.log ?? ((l: string) => console.log(l));
  const http = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const has = o.onPath ?? ((c: string) => onPath(c));
  const base = o.coordinator.replace(/\/+$/, '');
  // bootstrap() sets this on the coordinator; a node never bootstraps, so the checks would ask for sandbox-exec.
  setSandboxMode(o.sandbox);
  mkdirSync(o.dataDir, { recursive: true });
  const db = openDatabase(path.join(o.dataDir, 'node.db'));
  const redactor = createRedactor([o.token]);
  const trace: TraceStore = createTraceStore(db, redactor);
  const exec = o.exec ?? createExec();
  const runner = o.runner ?? createClaudeRunner();
  const jobs = new Map<string, Promise<void>>();
  /** Reports the coordinator has not taken yet (it was unreachable); sent again on each tick. */
  const unsent = new Map<string, NodeReport>();
  let wantTools: string[] = [];
  let stopping = false;
  let ticking: Promise<void> | null = null;

  async function call(p: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null }> {
    const res = await http(`${base}${NODE_API_PREFIX}${p}`, {
      method: 'POST', headers: { Authorization: `Bearer ${o.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
  }

  const pausedUntil = (): number => Number(trace.getState(PAUSE_KEY) ?? 0);

  async function heartbeat(): Promise<void> {
    const plan = trace.latestPlanUsage().map((p) => ({ window: p.window, utilization: p.utilization, resetsAt: p.resetsAt }));
    const tools = Object.fromEntries(wantTools.map((t) => [t, has(t)]));
    const r = await call('/heartbeat', {
      capabilities: {
        os: process.platform, arch: process.arch, slots: o.slots, sandbox: o.sandbox, tools, ...(o.version ? { version: o.version } : {}),
      },
      plan, running: [...jobs.keys()],
    });
    if (r.status === 401) throw new Error('the coordinator refused this node token (hub nodes add <name> on the coordinator)');
    if (r.status !== 200 || !r.json) throw new Error(`heartbeat failed (${r.status})`);
    const want = Array.isArray(r.json.wantTools) ? (r.json.wantTools as unknown[]).filter((t): t is string => typeof t === 'string') : [];
    const changed = want.join(' ') !== wantTools.join(' ');
    wantTools = want;
    if (typeof r.json.agentVersion === 'string' && /^[0-9a-f]{16}$/.test(r.json.agentVersion)) o.onAgentVersion?.(r.json.agentVersion);
    for (const id of Array.isArray(r.json.lost) ? (r.json.lost as string[]) : []) log(`card ${id}: the coordinator no longer gives it to this node; its result will be refused`);
    if (changed) await heartbeat(); // report the programs it just asked about before leasing
  }

  async function sendReport(id: string, report: NodeReport): Promise<void> {
    try {
      const r = await call(`/cards/${id}/finish`, report);
      unsent.delete(id);
      if (r.status === 200) log(`card ${id}: ${String((r.json?.card as { status?: string } | undefined)?.status ?? 'reported')}`);
      else log(`card ${id}: the coordinator refused the result (${r.status}: ${String(r.json?.message ?? '')})`);
    } catch (err) {
      unsent.set(id, report);
      log(`card ${id}: could not report (${err instanceof Error ? err.message : String(err)}); retrying on the next heartbeat`);
    }
  }

  async function run(job: JobBundle): Promise<void> {
    const card = job.card;
    const started = new Date(now()).toISOString();
    let report: NodeReport;
    try {
      const config = projectConfig(o, job);
      const dir = path.join(o.dataDir, 'projects', job.project.id);
      writeRoles(path.join(dir, 'agents-hub'), job.roles.filter((r) => r.scope === 'hub'));
      writeRoles(path.join(dir, 'agents'), job.roles.filter((r) => r.scope === 'project'));
      writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(job.project.modules));
      const roles = loadRoles(path.join(dir, 'agents-hub'), path.join(dir, 'agents'));
      const modules = loadModules(path.join(dir, 'modules.json'));
      if (!o.skipClone) await ensureObservedClone(config, exec, job.project.repoUrl);
      insertCard(db, card);
      const feedback = createFeedbackStore(db, redactor, card.projectId);
      for (const n of job.notes) feedback.add({ cardId: card.id, kind: 'comment', text: n, via: 'dashboard' });
      const store = scopeProjectState(trace, card.projectId);
      let handed: Handoff | null = null;
      const deps: WorkerDeps = {
        config, store, review: createReviewStore(db, redactor, card.projectId), orchestrator: createOrchestrator({ config, store, roles, runner }),
        modules, reviewers: [], exec, now, cards: createCardStore(db, redactor, { projectId: card.projectId }), notifier: quiet, feedback,
        handoff: (h) => { handed = h; },
      };
      const local = await (o.runCard ?? defaultRunCard)(deps, deps.cards.get(card.id) as Card);
      const invocations = invocationsOf(db, card.id, started);
      const h = handed as Handoff | null;
      if (h) {
        const checksPassed = h.checks.startsWith('checks passed') || h.checks.startsWith('no code checks');
        report = { status: 'done', result: h.result, handoff: { branch: h.branch, sha: h.sha, checksPassed }, invocations };
      } else if (local.status === 'done') {
        report = { status: 'done', result: local.result ?? 'done on the node', invocations }; // nothing to change
      } else if (pausedUntil() > now()) {
        report = { status: 'paused', result: 'usage limit on the node', resumeAt: pausedUntil(), invocations };
      } else {
        report = { status: 'failed', result: local.result ?? 'failed on the node', invocations };
      }
    } catch (err) {
      report = { status: 'failed', result: `node error: ${redactor.text(err instanceof Error ? err.message : String(err))}`.slice(0, 4000), invocations: invocationsOf(db, card.id, started) };
    }
    await sendReport(card.id, report);
  }

  async function lease(): Promise<boolean> {
    if (stopping || jobs.size >= o.slots || pausedUntil() > now()) return false;
    const r = await call('/lease', {});
    if (r.status === 204) return false;
    if (r.status !== 200 || !r.json?.job) throw new Error(`lease failed (${r.status})`);
    const job = r.json.job as JobBundle;
    log(`card ${job.card.id} (${job.project.id}): ${job.card.title}`);
    const p = run(job).finally(() => {
      jobs.delete(job.card.id);
      if (!stopping) void tick(); // a free slot: ask for the next card now
    });
    jobs.set(job.card.id, p);
    return true;
  }

  async function tickOnce(): Promise<void> {
    try {
      for (const [id, report] of [...unsent]) await sendReport(id, report);
      await heartbeat();
      while (await lease()) { /* fill every free slot */ }
    } catch (err) {
      log(`coordinator: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function tick(): Promise<void> {
    if (!ticking) ticking = tickOnce().finally(() => { ticking = null; });
    return ticking;
  }

  const timer = setInterval(() => { void tick(); }, o.heartbeatMs ?? 30_000);
  void tick();
  return {
    running: () => [...jobs.keys()],
    tick,
    async stop() {
      stopping = true;
      clearInterval(timer);
      await ticking;
      await Promise.all(jobs.values());
      for (const [id, report] of [...unsent]) await sendReport(id, report);
      trace.close();
    },
  };
}
