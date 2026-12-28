import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Card } from '../approvals/cardStore.js';
import { NOTHING_TO_CHANGE } from '../approvals/cardDeps.js';
import type { ModuleDef } from '../modules.js';
import type { Bootstrapped } from '../bootstrap.js';
import { HUB_DIR, projectDir } from '../hubDir.js';
import { withObservedGit } from '../observedGit.js';
import { PRESSURE_AT, PRESSURE_MIN_WEIGHT, type Blocked } from '../projects/capacity.js';
import type { ProjectProfile } from '../projects/profile.js';
import type { Notifier } from '../telegram/notifier.js';
import type { AgentCallResult, RunBudget } from '../types.js';
import { integrate as integrateBranch } from '../workers/integration.js';
import { workerFeedback } from '../feedback/actions.js';
import type { HubNode, NodeRegistry } from './registry.js';

/**
 * The coordinator's side of worker nodes (runs inside hub serve, which owns the capacity and the database):
 * - lease: a node with a free slot gets the next approved hub card of the project with the lowest spend for its
 *   priority among those it can run (it has every check's program, the project has a git remote, the card is not a
 *   release, the project is not at its daily cap). Under the node's own subscription pressure only P0/P1 projects.
 * - renew/expire: a lease lasts LEASE_MS and is renewed by heartbeats; an expired one puts the card back to approved.
 * - finish: the node's token use is recorded as invocations of a local worker run, a pushed branch whose checks
 *   passed is merged into hub/integration here, then the card is finished (or requeued once after a conflict).
 */
export const LEASE_MS = 10 * 60_000;
/** hub_state key (project-scoped): cards already requeued once after a conflict (shared with runCard). */
const REDONE_KEY = 'integration_redone';

export interface JobBundle {
  card: Card;
  project: {
    id: string;
    repoUrl: string;
    branch: string;
    profile: ProjectProfile | null;
    modules: ModuleDef[];
    contextFiles: string[];
    conventions: string;
    workerBudget: RunBudget;
  };
  /** The owner's comments on the card (the worker follows them). */
  notes: string[];
  /** Agent definitions (Markdown with frontmatter): the hub's, then the project's own. */
  roles: { scope: 'hub' | 'project'; file: string; text: string }[];
}

export interface NodeInvocation {
  role: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  costUsd: number | null;
  numTurns: number;
  durationMs: number;
  model: string | null;
}

export interface NodeReport {
  status: 'done' | 'failed' | 'paused';
  /** The node's result line (done: without the integration outcome). */
  result: string;
  handoff?: { branch: string; sha: string; checksPassed: boolean };
  /** Paused for the node's usage limit until (epoch ms). */
  resumeAt?: number;
  invocations: NodeInvocation[];
}

export interface CoordinatorDeps {
  db: DatabaseSync;
  registry: NodeRegistry;
  /** The projects this hub serve runs. */
  projects: () => Bootstrapped[];
  /** Project weight and whether it may start work (the shared capacity). */
  weight: (projectId: string) => number;
  blocked: (projectId: string) => Blocked;
  /** Lowest spend-for-weight first. */
  rank: (projectIds: string[]) => string[];
  notifier: Notifier;
  now?: () => Date;
  log?: (line: string) => void;
  /** After a card finished or was requeued (kick the local queues). */
  onChanged?: () => void;
  /** Tests: the merge into hub/integration. */
  integrate?: (boot: Bootstrapped, branch: string, sha: string) => Promise<'merged' | 'conflict' | 'blocked'>;
  /** Tests: where a project's agents and conventions live (default its project directory). */
  projectFiles?: (projectId: string) => string;
}

export class CoordinatorError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const iso = (d: CoordinatorDeps): string => (d.now ? d.now() : new Date()).toISOString();
const nowMs = (d: CoordinatorDeps): number => (d.now ? d.now() : new Date()).getTime();

/** Programs a node needs for a project: git plus every check's program. */
export function projectTools(boot: Pick<Bootstrapped, 'config'>): string[] {
  const cmds = new Set<string>(['git']);
  for (const p of boot.config.profile?.packages ?? []) for (const c of p.checks) cmds.add(c.cmd);
  return [...cmds];
}

function canRun(node: HubNode, boot: Bootstrapped): boolean {
  const caps = node.capabilities;
  if (!caps || !boot.config.observedRemote) return false;
  return projectTools(boot).every((t) => caps.tools[t] === true);
}

const running = (db: DatabaseSync, nodeName: string): number =>
  Number((db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE node_id = ? AND status = 'running'").get(nodeName) as { n: number }).n);

function readRoles(dir: string, scope: 'hub' | 'project'): JobBundle['roles'] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((file) => ({ scope, file, text: readFileSync(path.join(dir, file), 'utf8') }));
}

function bundle(d: CoordinatorDeps, boot: Bootstrapped, card: Card): JobBundle {
  const dir = (d.projectFiles ?? projectDir)(boot.config.projectId);
  const conventions = path.join(dir, 'conventions.md');
  return {
    card,
    project: {
      id: boot.config.projectId, repoUrl: boot.config.observedRemote as string, branch: boot.config.observedBranch,
      profile: boot.config.profile ?? null, modules: boot.modules, contextFiles: boot.config.contextFiles,
      conventions: existsSync(conventions) ? readFileSync(conventions, 'utf8') : '', workerBudget: boot.config.budgets.worker,
    },
    notes: workerFeedback(boot.feedback, card.id),
    roles: [...readRoles(path.join(HUB_DIR, 'agents'), 'hub'), ...readRoles(path.join(dir, 'agents'), 'project')],
  };
}

export interface Coordinator {
  /** Programs nodes should report on (git and every enabled project's check programs). */
  wantTools(): string[];
  /** The next card for `node`, already marked running on it; null when there is none it can run. */
  lease(node: HubNode): JobBundle | null;
  /** Extend the leases of the cards the node still runs; returns those it no longer holds (it should stop them). */
  renew(node: HubNode, cardIds: string[]): string[];
  /** Put cards whose lease ran out back to approved; returns their ids. */
  expire(): string[];
  /** The node's outcome for a card it holds. Throws CoordinatorError (404/409) for a card it does not hold. */
  finish(node: HubNode, cardId: string, report: NodeReport): Promise<Card>;
}

export function createCoordinator(d: CoordinatorDeps): Coordinator {
  const log = d.log ?? (() => undefined);
  const bootOf = (projectId: string): Bootstrapped | null => d.projects().find((b) => b.config.projectId === projectId) ?? null;
  const integrate = d.integrate ?? ((boot, branch, sha) =>
    withObservedGit(() => integrateBranch(boot.config, boot.exec, boot.store, branch, sha)));

  const requeue = (id: string): void => {
    d.db.prepare(`UPDATE approvals SET status = 'approved', node_id = 'local', lease_expires_at = NULL, started_at = NULL, run_id = NULL,
      branch = NULL WHERE id = ? AND status = 'running'`).run(id);
  };

  function record(boot: Bootstrapped, node: HubNode, card: Card, report: NodeReport): string {
    const store = boot.store;
    const runId = store.createRun('worker', `card ${card.id} on node ${node.name}`, card.projectId);
    for (const inv of report.invocations.slice(0, 50)) {
      const ask = store.addMessage({ runId, fromAgent: 'hub', toAgent: inv.role, body: `(card ${card.id} ran on node ${node.name})`, parentId: null });
      const id = store.createInvocation({ runId, role: inv.role, requestMessageId: ask, systemPrompt: `(on node ${node.name})` });
      const reply = store.addMessage({ runId, fromAgent: inv.role, toAgent: 'hub', body: `(${inv.status} on node ${node.name})`, parentId: ask });
      const result: AgentCallResult = {
        status: inv.status === 'ok' ? 'ok' : 'error', text: '', toolCalls: [],
        usage: { input: inv.input, output: inv.output, cacheCreation: inv.cacheCreation, cacheRead: inv.cacheRead },
        costUsd: inv.costUsd, durationMs: inv.durationMs, numTurns: inv.numTurns, sessionId: null, model: inv.model,
        // The node's subscription is its own: its windows are not this hub's pressure.
        planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
      } as AgentCallResult;
      store.finishInvocation(id, result, reply);
    }
    d.db.prepare('UPDATE approvals SET run_id = ? WHERE id = ?').run(runId, card.id);
    d.db.prepare('UPDATE runs SET node_id = ? WHERE id = ?').run(node.name, runId);
    return runId;
  }

  return {
    wantTools() {
      const all = new Set<string>();
      for (const b of d.projects()) for (const t of projectTools(b)) all.add(t);
      return [...all].sort();
    },

    lease(node) {
      const caps = node.capabilities;
      if (!caps || running(d.db, node.name) >= Math.max(1, caps.slots)) return null;
      const pressured = node.plan.some((w) => w.utilization >= PRESSURE_AT);
      const ready = new Map<string, { boot: Bootstrapped; card: Card }>();
      for (const boot of d.projects()) {
        const id = boot.config.projectId;
        if (!canRun(node, boot) || d.blocked(id) === 'cap') continue;
        if (pressured && d.weight(id) < PRESSURE_MIN_WEIGHT) continue;
        const card = boot.cards.nextApproved({ includeAuto: true });
        if (card && card.kind !== 'release') ready.set(id, { boot, card });
      }
      for (const id of d.rank([...ready.keys()])) {
        const { boot, card } = ready.get(id) as { boot: Bootstrapped; card: Card };
        const at = iso(d);
        const claimed = d.db.prepare(
          `UPDATE approvals SET status = 'running', node_id = ?, lease_expires_at = ?, started_at = ? WHERE id = ? AND status = 'approved'`,
        ).run(node.name, new Date(nowMs(d) + LEASE_MS).toISOString(), at, card.id);
        if (Number(claimed.changes) !== 1) continue;
        log(`card ${card.id} (${id}) leased to node ${node.name}`);
        return bundle(d, boot, boot.cards.get(card.id) as Card);
      }
      return null;
    },

    renew(node, cardIds) {
      const until = new Date(nowMs(d) + LEASE_MS).toISOString();
      const lost: string[] = [];
      const upd = d.db.prepare("UPDATE approvals SET lease_expires_at = ? WHERE id = ? AND node_id = ? AND status = 'running'");
      for (const id of cardIds.slice(0, 100)) if (Number(upd.run(until, id, node.name).changes) !== 1) lost.push(id);
      return lost;
    },

    expire() {
      const rows = d.db.prepare(
        "SELECT id, node_id FROM approvals WHERE status = 'running' AND node_id != 'local' AND lease_expires_at < ?",
      ).all(iso(d)) as { id: string; node_id: string }[];
      for (const r of rows) {
        requeue(r.id);
        log(`card ${r.id}: node ${r.node_id} stopped renewing its lease; back to approved`);
      }
      if (rows.length) d.onChanged?.();
      return rows.map((r) => r.id);
    },

    async finish(node, cardId, report) {
      const row = d.db.prepare('SELECT project_id, node_id, status FROM approvals WHERE id = ?').get(cardId) as
        { project_id: string; node_id: string | null; status: string } | undefined;
      if (!row) throw new CoordinatorError(`no card ${cardId}`, 404);
      if (row.node_id !== node.name || row.status !== 'running') throw new CoordinatorError(`card ${cardId} is not held by node ${node.name}`, 409);
      const boot = bootOf(row.project_id);
      if (!boot) throw new CoordinatorError(`project ${row.project_id} is not run by this hub`, 409);
      const card = boot.cards.get(cardId) as Card;
      const runId = record(boot, node, card, report);
      const done = (status: 'ok' | 'failed' | 'paused', summary: string): void => boot.store.finishRun(runId, status, summary);
      if (report.status === 'paused') {
        requeue(cardId);
        done('paused', `node ${node.name} hit its usage limit; card back to approved`);
        d.onChanged?.();
        return boot.cards.get(cardId) as Card;
      }
      let result = `${report.result} · on node ${node.name}`;
      let status: 'done' | 'failed' = report.status;
      if (status === 'done' && report.handoff) {
        const { branch, sha, checksPassed } = report.handoff;
        if (!checksPassed) {
          result += ' · not integrated (checks failed)';
        } else {
          let outcome: 'merged' | 'conflict' | 'blocked' | Error;
          try {
            outcome = await integrate(boot, branch, sha);
          } catch (err) {
            outcome = err instanceof Error ? err : new Error(String(err));
          }
          if (outcome === 'conflict') {
            const redone = JSON.parse(boot.store.getState(REDONE_KEY) ?? '[]') as string[];
            if (!redone.includes(cardId)) {
              boot.store.setState(REDONE_KEY, JSON.stringify([...redone, cardId].slice(-200)));
              requeue(cardId);
              done('ok', `branch ${branch} conflicts with hub/integration; card requeued to redo on it`);
              d.onChanged?.();
              return boot.cards.get(cardId) as Card;
            }
          }
          result += outcome === 'merged' ? ' · integrated'
            : outcome === 'conflict' ? ' · not integrated (conflicts with hub/integration)'
              : outcome === 'blocked' ? ' · not integrated (hub/integration is blocked: main conflicts with it)'
                : ` · not integrated (${outcome.message})`;
        }
      } else if (status === 'done' && !NOTHING_TO_CHANGE.test(report.result)) {
        status = 'failed';
        result += ' · not integrated (no branch)';
      }
      d.db.prepare('UPDATE approvals SET lease_expires_at = NULL WHERE id = ?').run(cardId);
      boot.cards.finish(cardId, status, result);
      const after = boot.cards.get(cardId) as Card;
      done(after.status === 'done' ? 'ok' : 'failed', after.result ?? result);
      log(`card ${cardId} ${after.status} on node ${node.name}`);
      d.notifier.workerResult(after).catch(() => undefined);
      d.onChanged?.();
      return after;
    },
  };
}
