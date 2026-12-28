import type { DatabaseSync } from 'node:sqlite';
import { HEARTBEAT_KEY, STALE_MS } from '../serveLink.js';
import type { HubConfig } from '../types.js';
import { projectHasRepository } from '../projects/repository.js';
import { usageReport, type ProjectUsage, type UsageReport } from '../projects/usage.js';

/** One project on the all-projects home: its usage and queue, plus what needs the owner. */
export interface HomeProject extends ProjectUsage {
  /** Cards that failed in the last 24 h. */
  failed24h: number;
  /** Conventions proposals waiting for the owner. */
  proposals: number;
  /** The oldest card waiting for a decision (ISO), or null. */
  waitingSince: string | null;
  /** The last finished review (ISO), or null. */
  lastReviewAt: string | null;
  /** Cards finished done in the last 24 h. */
  done24h: number;
  /** It has a repository to work on; a fresh install's placeholder project does not (see projectHasRepository). */
  hasRepository: boolean;
}

export interface HomeReport extends Omit<UsageReport, 'projects'> {
  projects: HomeProject[];
  /** Sum over projects of what needs the owner now. */
  attention: { waiting: number; failed: number; proposals: number };
  /** The hub as a whole: how many cards it can run at once across all projects, and whether anything runs at all. */
  hub: HubStatus;
}

export interface HubStatus {
  /** hub serve's heartbeat is fresh: approved cards and reviews get picked up. */
  scheduler: boolean;
  /** Cards this machine runs at once, shared by every project (config workerSlots). */
  workerSlots: number;
  /** Worker nodes seen in the last NODE_ONLINE_MS, and their slots. */
  nodesOnline: number;
  nodeSlots: number;
  /** Cards running / approved and waiting for a slot, all projects. */
  running: number;
  queued: number;
  /** Projects with a card running or queued. */
  busyProjects: number;
  /** The usage pause (ISO) while the hub waits for the subscription window, or null. */
  pausedUntil: string | null;
  /** Not macOS and the config still asks for the macOS checks sandbox: worker cards fail until it is set to none. */
  sandboxNeeded: boolean;
}

/** Switched on and with a repository: the projects that get reviews and worker slots. */
export const isActive = (p: Pick<HomeProject, 'enabled' | 'hasRepository'>): boolean => p.enabled && p.hasRepository;

/** A node that has not called in for this long is counted offline. */
export const NODE_ONLINE_MS = 2 * 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

function perProject(db: DatabaseSync, sql: string, ...args: string[]): Map<string, { n: number; at: string | null }> {
  const rows = db.prepare(sql).all(...args) as { p: string; n: number; at?: string | null }[];
  return new Map(rows.map((r) => [r.p, { n: Number(r.n), at: typeof r.at === 'string' ? r.at : null }]));
}

/** GET /api/home: every project at a glance, ordered: needs the owner first, then by priority. */
export function buildHome(
  db: DatabaseSync, now: Date,
  opts: { workerSlots?: number; config?: Pick<HubConfig, 'projectId' | 'observedRemote' | 'observedRepoPath' | 'sandbox'>; platform?: NodeJS.Platform } = {},
): HomeReport {
  const usage = usageReport(db, now);
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const failed = perProject(db, "SELECT project_id AS p, COUNT(*) AS n FROM approvals WHERE status = 'failed' AND finished_at >= ? GROUP BY project_id", since);
  const done = perProject(db, "SELECT project_id AS p, COUNT(*) AS n FROM approvals WHERE status = 'done' AND finished_at >= ? GROUP BY project_id", since);
  const waiting = perProject(db, "SELECT project_id AS p, COUNT(*) AS n, MIN(created_at) AS at FROM approvals WHERE status = 'open' GROUP BY project_id");
  const proposals = perProject(db, "SELECT project_id AS p, COUNT(*) AS n FROM convention_proposals WHERE status = 'proposed' GROUP BY project_id");
  const reviews = perProject(db, "SELECT project_id AS p, COUNT(*) AS n, MAX(finished_at) AS at FROM runs WHERE type IN ('light', 'full') AND status = 'ok' GROUP BY project_id");
  const projects: HomeProject[] = usage.projects.map((p) => ({
    ...p,
    failed24h: failed.get(p.id)?.n ?? 0,
    done24h: done.get(p.id)?.n ?? 0,
    proposals: proposals.get(p.id)?.n ?? 0,
    waitingSince: waiting.get(p.id)?.at ?? null,
    lastReviewAt: reviews.get(p.id)?.at ?? null,
    hasRepository: projectHasRepository(db, p.id, opts.config),
  }));
  const needs = (p: HomeProject): number => p.waitingForOwner + p.failed24h + p.proposals;
  projects.sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || Number(needs(b) > 0) - Number(needs(a) > 0) || b.weight - a.weight || a.id.localeCompare(b.id));
  const sum = (f: (p: HomeProject) => number): number => projects.filter(isActive).reduce((a, p) => a + f(p), 0);
  return {
    generatedAt: usage.generatedAt, plan: usage.plan, pressure: usage.pressure, projects,
    attention: { waiting: sum((p) => p.waitingForOwner), failed: sum((p) => p.failed24h), proposals: sum((p) => p.proposals) },
    hub: {
      ...hubStatus(db, now, opts.workerSlots ?? 1, projects),
      sandboxNeeded: (opts.platform ?? process.platform) !== 'darwin' && opts.config !== undefined && opts.config.sandbox !== 'none',
    },
  };
}

function hubStatus(db: DatabaseSync, now: Date, workerSlots: number, projects: HomeProject[]): Omit<HubStatus, 'sandboxNeeded'> {
  const state = (key: string): string | null =>
    (db.prepare('SELECT value FROM hub_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  const beat = Date.parse(state(HEARTBEAT_KEY) ?? '');
  const pause = Number(state('paused_until'));
  const nodes = db.prepare('SELECT capabilities_json AS c FROM nodes WHERE enabled = 1 AND last_seen_at >= ?')
    .all(new Date(now.getTime() - NODE_ONLINE_MS).toISOString()) as { c: string }[];
  const nodeSlots = nodes.reduce((a, n) => {
    try { return a + Math.max(0, Number((JSON.parse(n.c) as { slots?: unknown }).slots) || 0); } catch { return a; }
  }, 0);
  const active = projects.filter(isActive);
  return {
    scheduler: Number.isFinite(beat) && now.getTime() - beat < STALE_MS,
    workerSlots, nodesOnline: nodes.length, nodeSlots,
    running: active.reduce((a, p) => a + p.running, 0),
    queued: active.reduce((a, p) => a + p.approved, 0),
    busyProjects: active.filter((p) => p.running + p.approved > 0).length,
    pausedUntil: Number.isFinite(pause) && pause > now.getTime() ? new Date(pause).toISOString() : null,
  };
}
