import type { DatabaseSync } from 'node:sqlite';

type Row = Record<string, unknown>;

export interface ProjectSummary {
  id: string;
  name: string;
  repoUrl: string | null;
  defaultBranch: string;
  branchPrefix: string;
  enabled: boolean;
  cards: { open: number; approved: number; running: number; done7d: number; failed7d: number };
  lastActivityAt: string | null;
}

export interface ProjectReads {
  list(now: Date): ProjectSummary[];
}

const WEEK_MS = 7 * 86_400_000;

export function createProjectReads(db: DatabaseSync): ProjectReads {
  const projects = db.prepare('SELECT id, name, repo_url, default_branch, branch_prefix, enabled FROM projects ORDER BY created_at, id');
  const live = db.prepare(
    `SELECT project_id, status, COUNT(*) AS n FROM approvals WHERE status IN ('open', 'approved', 'running') GROUP BY project_id, status`);
  const recent = db.prepare(
    `SELECT project_id, status, COUNT(*) AS n, MAX(finished_at) AS last FROM approvals
     WHERE status IN ('done', 'failed') AND finished_at >= ? GROUP BY project_id, status`);
  const last = db.prepare('SELECT project_id, MAX(COALESCE(finished_at, started_at, decided_at, created_at)) AS at FROM approvals GROUP BY project_id');
  return {
    list(now) {
      const since = new Date(now.getTime() - WEEK_MS).toISOString();
      const count = new Map<string, number>();
      for (const r of live.all() as Row[]) count.set(`${r.project_id as string}:${r.status as string}`, r.n as number);
      for (const r of recent.all(since) as Row[]) count.set(`${r.project_id as string}:${r.status as string}7d`, r.n as number);
      const lastAt = new Map((last.all() as Row[]).map((r) => [r.project_id as string, (r.at as string | null) ?? null]));
      return (projects.all() as Row[]).map((r) => {
        const id = r.id as string;
        const n = (k: string): number => count.get(`${id}:${k}`) ?? 0;
        return {
          id, name: r.name as string, repoUrl: (r.repo_url as string | null) ?? null, defaultBranch: r.default_branch as string,
          branchPrefix: r.branch_prefix as string, enabled: (r.enabled as number) === 1,
          cards: { open: n('open'), approved: n('approved'), running: n('running'), done7d: n('done7d'), failed7d: n('failed7d') },
          lastActivityAt: lastAt.get(id) ?? null,
        };
      });
    },
  };
}
