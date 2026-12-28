import type { DatabaseSync } from 'node:sqlite';
import {
  alertOf, bucketFor, groupBy, median, MIN_LINES_FOR_RATE, outliersOf, phaseTotals, seriesOf, sinceFor, totalsOf, PERIODS,
  type Alert, type CardRow, type Group, type Outlier, type Period, type PhaseRow, type SeriesPoint,
} from './aggregate.js';
import { parseResultLine } from './size.js';

type Row = Record<string, unknown>;

export interface ProductivityQuery {
  period: Period;
  project?: string;
  node?: string;
}

export interface ScatterPoint {
  id: string;
  title: string;
  minutes: number;
  lines: number;
  complexity: number | null;
  module: string;
  role: string;
  node: string;
  status: string;
}

export interface HostPoint {
  at: string;
  load1: number;
  memFreeMb: number;
  swapUsedMb: number;
}

export interface ProductivityPayload {
  generatedAt: string;
  period: Period;
  bucket: string;
  project: string | null;
  node: string | null;
  totals: ReturnType<typeof totalsOf>;
  series: SeriesPoint[];
  phases: ReturnType<typeof phaseTotals>['phases'];
  recordedCards: number;
  scatter: ScatterPoint[];
  outliers: Outlier[];
  groups: { module: Group[]; role: Group[]; node: Group[]; project: Group[] };
  host: HostPoint[];
  /** Last 7 days against the four weeks before, whatever the period switch says. */
  alert: Alert;
}

export interface CardDetail {
  cardId: string;
  runId: string | null;
  nodeId: string;
  projectId: string;
  minutes: number | null;
  phases: { phase: string; attempt: number; startedAt: string; endedAt: string; seconds: number; status: string }[];
  unaccountedSeconds: number | null;
  size: { files: number; added: number; removed: number; lines: number; complexity: number | null } | null;
  band: { label: string; cards: number; medianMinutes: number; ratio: number | null } | null;
}

export interface ProductivityReads {
  build(q: ProductivityQuery, now: Date): ProductivityPayload;
  /** Timeline, size and comparison for one card, found by run id or card id; null when there is none. */
  cardDetail(id: string): CardDetail | null;
}

const BANDS: { max: number; label: string }[] = [
  { max: 50, label: 'under 50 changed lines' }, { max: 200, label: '50 to 200 changed lines' },
  { max: 400, label: '200 to 400 changed lines' }, { max: 1000, label: '400 to 1000 changed lines' },
  { max: Number.POSITIVE_INFINITY, label: 'over 1000 changed lines' },
];
const bandOf = (lines: number) => BANDS.findIndex((b) => lines < b.max);

export const isPeriod = (v: string | null): v is Period => v !== null && (PERIODS as readonly string[]).includes(v);

const CARD_SQL = `
  SELECT a.id, a.title, a.module_id, a.worker_role, a.status, a.project_id, a.node_id, a.decided_at, a.started_at,
    a.finished_at, a.result,
    (SELECT COALESCE(SUM(i.duration_ms), 0) FROM invocations i WHERE i.run_id = a.run_id) AS agent_ms,
    s.added AS s_added, s.removed AS s_removed, s.complexity AS s_complexity
  FROM approvals a LEFT JOIN card_size s ON s.card_id = a.id
  WHERE a.runner = 'hub' AND a.started_at IS NOT NULL AND a.finished_at IS NOT NULL
    AND a.status IN ('done', 'failed') AND a.finished_at >= ?`;

function toCard(r: Row): CardRow {
  const stored = r.s_added === null ? null : (r.s_added as number) + (r.s_removed as number);
  const fallback = parseResultLine((r.result as string | null) ?? null);
  const lines = stored ?? (fallback ? fallback.added + fallback.removed : null);
  return {
    id: r.id as string, title: r.title as string, moduleId: r.module_id as string, role: r.worker_role as string,
    status: r.status as string, projectId: r.project_id as string, nodeId: r.node_id as string,
    decidedAt: (r.decided_at as string | null) ?? null, startedAt: r.started_at as string, finishedAt: r.finished_at as string,
    agentMs: r.agent_ms as number, lines, complexity: (r.s_complexity as number | null) ?? null,
  };
}

const scatterOf = (cards: CardRow[]): ScatterPoint[] => cards.filter((c) => c.lines !== null).map((c) => ({
  id: c.id, title: c.title, minutes: Math.round(((Date.parse(c.finishedAt) - Date.parse(c.startedAt)) / 60_000) * 10) / 10,
  lines: c.lines as number, complexity: c.complexity, module: c.moduleId, role: c.role, node: c.nodeId, status: c.status,
}));

export function createProductivityReads(db: DatabaseSync): ProductivityReads {
  const cardsStmt = db.prepare(CARD_SQL);
  const phasesStmt = db.prepare(
    `SELECT card_id, phase, (julianday(ended_at) - julianday(started_at)) * 86400000 AS ms FROM phase_timings WHERE started_at >= ?`);
  const hostStmt = db.prepare(
    `SELECT substr(at, 1, 13) AS hour, AVG(load1) AS load1, AVG(mem_free_mb) AS mem, AVG(swap_used_mb) AS swap
     FROM host_samples WHERE at >= ? GROUP BY hour ORDER BY hour`);
  const cardStmt = db.prepare(
    `SELECT a.id, a.run_id, a.node_id, a.project_id, a.started_at, a.finished_at,
       s.files, s.added, s.removed, s.complexity
     FROM approvals a LEFT JOIN card_size s ON s.card_id = a.id WHERE a.run_id = ?1 OR a.id = ?1 LIMIT 1`);
  const cardPhasesStmt = db.prepare(
    `SELECT phase, attempt, started_at, ended_at, status FROM phase_timings WHERE card_id = ? ORDER BY started_at, id`);
  const bandStmt = db.prepare(
    `SELECT (julianday(a.finished_at) - julianday(a.started_at)) * 1440 AS min, (s.added + s.removed) AS lines
     FROM approvals a JOIN card_size s ON s.card_id = a.id
     WHERE a.runner = 'hub' AND a.status = 'done' AND a.started_at IS NOT NULL AND a.finished_at IS NOT NULL
       AND a.project_id = ? AND a.id <> ?`);
  return {
    cardDetail(id) {
      const r = cardStmt.get(id) as Row | undefined;
      if (!r) return null;
      const startedAt = (r.started_at as string | null) ?? null;
      const finishedAt = (r.finished_at as string | null) ?? null;
      const minutes = startedAt && finishedAt ? Math.round(((Date.parse(finishedAt) - Date.parse(startedAt)) / 60_000) * 10) / 10 : null;
      const phases = (cardPhasesStmt.all(r.id as string) as Row[]).map((p) => ({
        phase: p.phase as string, attempt: p.attempt as number, startedAt: p.started_at as string, endedAt: p.ended_at as string,
        seconds: Math.max(0, Math.round((Date.parse(p.ended_at as string) - Date.parse(p.started_at as string)) / 1000)),
        status: p.status as string,
      }));
      const inRun = phases.filter((p) => p.phase !== 'queued' && p.phase !== 'integration').reduce((n, p) => n + p.seconds, 0);
      const unaccountedSeconds = minutes === null || phases.length === 0 ? null : Math.max(0, Math.round(minutes * 60 - inRun));
      const size = r.files === null || r.files === undefined ? null : {
        files: r.files as number, added: r.added as number, removed: r.removed as number,
        lines: (r.added as number) + (r.removed as number), complexity: (r.complexity as number | null) ?? null,
      };
      let band: CardDetail['band'] = null;
      if (size && minutes !== null && size.lines >= MIN_LINES_FOR_RATE) {
        const i = bandOf(size.lines);
        const peers = (bandStmt.all(r.project_id as string, r.id as string) as Row[])
          .filter((x) => bandOf(x.lines as number) === i).map((x) => x.min as number);
        if (peers.length >= 3) {
          const m = median(peers);
          band = { label: (BANDS[i] as { label: string }).label, cards: peers.length, medianMinutes: Math.round(m * 10) / 10, ratio: m > 0 ? Math.round((minutes / m) * 10) / 10 : null };
        }
      }
      return {
        cardId: r.id as string, runId: (r.run_id as string | null) ?? null, nodeId: r.node_id as string,
        projectId: r.project_id as string, minutes, phases, unaccountedSeconds, size, band,
      };
    },
    build(q, now) {
      const since = sinceFor(q.period, now).toISOString();
      const all = (cardsStmt.all(since) as Row[]).map(toCard);
      const cards = all.filter((c) => (!q.project || c.projectId === q.project) && (!q.node || c.nodeId === q.node));
      const phaseRows: PhaseRow[] = (phasesStmt.all(since) as Row[])
        .map((r) => ({ cardId: r.card_id as string, phase: r.phase as string, ms: Math.max(0, Math.round(r.ms as number)) }));
      const p = phaseTotals(cards, phaseRows);
      const hostSince = q.period === '24h' || q.period === '7d' ? since : new Date(now.getTime() - 7 * 86_400_000).toISOString();
      return {
        generatedAt: now.toISOString(), period: q.period, bucket: bucketFor(q.period), project: q.project ?? null, node: q.node ?? null,
        totals: totalsOf(cards), series: seriesOf(cards, bucketFor(q.period)), phases: p.phases, recordedCards: p.recordedCards,
        scatter: scatterOf(cards), outliers: outliersOf(cards, phaseRows),
        groups: {
          module: groupBy(cards, (c) => c.moduleId), role: groupBy(cards, (c) => c.role),
          node: groupBy(cards, (c) => c.nodeId), project: groupBy(cards, (c) => c.projectId),
        },
        alert: alertOf(
          (cardsStmt.all(new Date(now.getTime() - 35 * 86_400_000).toISOString()) as Row[]).map(toCard)
            .filter((c) => (!q.project || c.projectId === q.project) && (!q.node || c.nodeId === q.node)),
          (phasesStmt.all(new Date(now.getTime() - 7 * 86_400_000).toISOString()) as Row[])
            .map((r) => ({ cardId: r.card_id as string, phase: r.phase as string, ms: Math.max(0, Math.round(r.ms as number)) })), now),
        host: (hostStmt.all(hostSince) as Row[]).map((r) => ({
          at: `${r.hour as string}:00:00.000Z`, load1: Math.round((r.load1 as number) * 10) / 10,
          memFreeMb: Math.round(r.mem as number), swapUsedMb: Math.round(r.swap as number),
        })),
      };
    },
  };
}
