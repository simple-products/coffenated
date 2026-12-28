import type { DatabaseSync } from 'node:sqlite';
import { PRIORITY_WEIGHTS } from '../onboarding/onboard.js';
import { COUNTED_TOKENS_SQL, PRESSURE_AT } from './capacity.js';
import { readSettings, type ProjectSettings } from './runtime.js';

/** One project's token use and queue, for `hub project usage` and the dashboard. */
export interface ProjectUsage extends ProjectSettings {
  id: string;
  name: string;
  enabled: boolean;
  weight: number;
  spent24h: number;
  spent7d: number;
  /** API-equivalent cost over 7 days (subscription use is not billed). */
  cost7d: number;
  /** Share of all counted tokens over 7 days, 0–1. */
  share7d: number;
  /** Share the priority weights give it among enabled projects, 0–1. */
  fairShare: number;
  running: number;
  approved: number;
  waitingForOwner: number;
  /** Tokens by agent role over 7 days, largest first (top 5). */
  byRole: { role: string; tokens: number }[];
  /** True when it reached its daily cap. */
  capped: boolean;
}

export interface UsageReport {
  generatedAt: string;
  /** The newest sample of each subscription window (0–1). */
  plan: { window: string; utilization: number; resetsAt: number }[];
  pressure: boolean;
  projects: ProjectUsage[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function usageReport(db: DatabaseSync, now: Date): UsageReport {
  const since = (ms: number): string => new Date(now.getTime() - ms).toISOString();
  const spent = db.prepare(
    `SELECT r.project_id AS p, COALESCE(SUM(${COUNTED_TOKENS_SQL}), 0) AS n, COALESCE(SUM(i.cost_usd), 0) AS c
     FROM invocations i JOIN runs r ON r.id = i.run_id WHERE i.started_at >= ? GROUP BY r.project_id`,
  );
  const tally = (ms: number): Map<string, { n: number; c: number }> =>
    new Map((spent.all(since(ms)) as { p: string; n: number; c: number }[]).map((r) => [r.p, { n: Number(r.n), c: Number(r.c) }]));
  const day = tally(DAY_MS);
  const week = tally(7 * DAY_MS);
  const roles = db.prepare(
    `SELECT i.role AS role, COALESCE(SUM(${COUNTED_TOKENS_SQL}), 0) AS n FROM invocations i JOIN runs r ON r.id = i.run_id
     WHERE r.project_id = ? AND i.started_at >= ? GROUP BY i.role ORDER BY n DESC LIMIT 5`,
  );
  const queue = db.prepare(
    `SELECT SUM(status = 'running' AND runner = 'hub') AS running, SUM(status = 'approved' AND runner = 'hub') AS approved,
       SUM(status = 'open') AS open FROM approvals WHERE project_id = ?`,
  );
  const rows = db.prepare('SELECT id, name, enabled FROM projects ORDER BY id').all() as { id: string; name: string; enabled: number }[];
  const total = [...week.values()].reduce((a, b) => a + b.n, 0);
  const enabledWeights = rows.filter((r) => r.enabled).reduce((a, r) => a + PRIORITY_WEIGHTS[readSettings(db, r.id).priority], 0);
  const plan = (db.prepare(
    `SELECT p.window, p.utilization, p.resets_at FROM plan_usage p WHERE p.id IN (SELECT MAX(id) FROM plan_usage GROUP BY window) ORDER BY p.window`,
  ).all() as { window: string; utilization: number; resets_at: number }[])
    .map((r) => ({ window: r.window, utilization: Number(r.utilization), resetsAt: Number(r.resets_at) }));
  const projects = rows.map((r): ProjectUsage => {
    const st = readSettings(db, r.id);
    const weight = PRIORITY_WEIGHTS[st.priority];
    const q = queue.get(r.id) as { running: number | null; approved: number | null; open: number | null };
    const s24 = day.get(r.id)?.n ?? 0;
    return {
      id: r.id, name: r.name, enabled: r.enabled === 1, ...st, weight,
      spent24h: s24, spent7d: week.get(r.id)?.n ?? 0, cost7d: week.get(r.id)?.c ?? 0,
      share7d: total > 0 ? (week.get(r.id)?.n ?? 0) / total : 0,
      fairShare: r.enabled && enabledWeights > 0 ? weight / enabledWeights : 0,
      running: Number(q.running ?? 0), approved: Number(q.approved ?? 0), waitingForOwner: Number(q.open ?? 0),
      byRole: (roles.all(r.id, since(7 * DAY_MS)) as { role: string; n: number }[]).map((x) => ({ role: x.role, tokens: Number(x.n) })),
      capped: st.dailyTokenCap !== null && s24 >= st.dailyTokenCap,
    };
  });
  return { generatedAt: now.toISOString(), plan, pressure: plan.some((p) => p.utilization >= PRESSURE_AT), projects };
}
