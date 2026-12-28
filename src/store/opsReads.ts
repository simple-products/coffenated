import type { DatabaseSync } from 'node:sqlite';
import { countedTokens, type PlanUsageReading, type RunType, type TokenUsage, type ToolCallRecord } from '../types.js';
import { createEntryBuilder, createReads, type Row, type ThreadEntry } from './traceReads.js';
import { createTeamReads, type TeamReads } from './teamReads.js';

export const TOOL_OUTPUT_LIMIT = 4000;

export type ToolCallView = ToolCallRecord & { truncated: boolean };
export type ThreadEntryView = Omit<ThreadEntry, 'invocation'> & {
  invocation: (Omit<NonNullable<ThreadEntry['invocation']>, 'toolCalls'> & { toolCalls: ToolCallView[] }) | null;
};

export interface DayUsage { day: string; tokens: TokenUsage; counted: number; costUsd: number; invocations: number }
export interface AgentUsage { role: string; tokens: TokenUsage; counted: number; costUsd: number; invocations: number; failures: number }
export interface RunSummary {
  id: string; type: RunType; trigger: string; status: string; startedAt: string; finishedAt: string | null;
  counted: number; costUsd: number; invocations: number;
  /** Why it ended (a failed run's reason); null while running. */
  summary: string | null;
  /** A worker run's role (its first agent call; `researcher` shows the "web" badge); null for reviews or no call yet. */
  workerRole: string | null;
}
export interface RunningRun {
  id: string; type: RunType; trigger: string; startedAt: string; tokens: number;
  /** Latest of the run's start, its messages, and its agent calls' starts and finishes. */
  lastActivityAt: string;
}
export interface ThreadPage { entries: ThreadEntryView[]; total: number; offset: number; limit: number }

/** Dashboard reads; the Team tab's reads live in teamReads.ts. */
export interface OpsReads extends TeamReads {
  usageByDay(days: number, now: Date): DayUsage[];
  usageByAgent(days: number, now: Date): AgentUsage[];
  listRuns(limit: number, offset: number): { runs: RunSummary[]; total: number };
  threadPage(runId: string, offset: number, limit: number): ThreadPage | null;
  /** Counted tokens and API-equivalent cost of invocations finished at or after `sinceIso`. */
  usageSince(sinceIso: string): { counted: number; costUsd: number; invocations: number };
  /** Newest plan-usage sample per window. */
  planUsage(): PlanUsageReading[];
  /** Runs still `running`, oldest first, with counted tokens of their finished agent calls so far. */
  runningRuns(): RunningRun[];
  /** Runs overlapping [fromIso, now]: still running, or finished at or after `fromIso`; oldest first. */
  runsSince(fromIso: string): Array<RunningRun & { status: string; finishedAt: string | null }>;
  /** The run's newest message (highest seq), or null. */
  lastMessage(runId: string): { from: string; body: string; at: string } | null;
}

const DAY_MS = 86_400_000;

/** Counted tokens and latest activity of run `r` (as used by runningRuns and runsSince). */
const RUN_FACTS = `COALESCE((SELECT SUM(input_tokens + output_tokens + cache_creation_tokens)
                        FROM invocations i WHERE i.run_id = r.id), 0) AS tokens,
              MAX(r.started_at,
                  COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.run_id = r.id), ''),
                  COALESCE((SELECT MAX(MAX(i.started_at, COALESCE(i.finished_at, '')))
                            FROM invocations i WHERE i.run_id = r.id), '')) AS last_activity`;

function toRunningRun(r: Row): RunningRun {
  return {
    id: r.id as string, type: r.type as RunType, trigger: r.trigger as string,
    startedAt: r.started_at as string, tokens: r.tokens as number, lastActivityAt: r.last_activity as string,
  };
}
const SUMS = `COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o,
  COALESCE(SUM(cache_creation_tokens), 0) AS cc, COALESCE(SUM(cache_read_tokens), 0) AS cr,
  COALESCE(SUM(cost_usd), 0) AS cost, COUNT(*) AS n`;
const FINISHED_SINCE = 'finished_at IS NOT NULL AND finished_at >= ?';

function tokensOf(r: Row): TokenUsage {
  return { input: r.i as number, output: r.o as number, cacheCreation: r.cc as number, cacheRead: r.cr as number };
}

/** UTC midnight starting the `days`-day window that ends today (inclusive). */
function windowStart(days: number, now: Date): { start: string; firstDay: number } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const firstDay = today - (days - 1) * DAY_MS;
  return { start: new Date(firstDay).toISOString(), firstDay };
}

function truncateCall(t: ToolCallRecord): ToolCallView {
  if (t.output.length <= TOOL_OUTPUT_LIMIT) return { ...t, truncated: false };
  return { ...t, output: t.output.slice(0, TOOL_OUTPUT_LIMIT), truncated: true };
}

function toView(e: ThreadEntry): ThreadEntryView {
  if (!e.invocation) return { ...e, invocation: null };
  return { ...e, invocation: { ...e.invocation, toolCalls: e.invocation.toolCalls.map(truncateCall) } };
}

function prepare(db: DatabaseSync) {
  return {
    byDay: db.prepare(
      `SELECT substr(finished_at, 1, 10) AS day, ${SUMS} FROM invocations WHERE ${FINISHED_SINCE} GROUP BY day`,
    ),
    since: db.prepare(`SELECT ${SUMS} FROM invocations WHERE ${FINISHED_SINCE}`),
    byAgent: db.prepare(
      `SELECT role, ${SUMS}, SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS failures
       FROM invocations WHERE ${FINISHED_SINCE} GROUP BY role`,
    ),
    runs: db.prepare(
      `SELECT r.id, r.type, r.trigger, r.status, r.started_at, r.finished_at, r.summary,
              COALESCE(a.counted, 0) AS counted, COALESCE(a.cost, 0) AS cost, COALESCE(a.n, 0) AS n,
              CASE WHEN r.type = 'worker' THEN (SELECT i.role FROM invocations i WHERE i.run_id = r.id
                                                ORDER BY i.started_at, i.rowid LIMIT 1) END AS worker_role
       FROM runs r
       LEFT JOIN (SELECT run_id, SUM(input_tokens + output_tokens + cache_creation_tokens) AS counted,
                         SUM(cost_usd) AS cost, COUNT(*) AS n
                  FROM invocations GROUP BY run_id) a ON a.run_id = r.id
       ORDER BY r.started_at DESC, r.rowid DESC LIMIT ? OFFSET ?`,
    ),
    overlapping: db.prepare(
      `SELECT r.id, r.type, r.trigger, r.status, r.started_at, r.finished_at, ${RUN_FACTS}
       FROM runs r WHERE r.status = 'running' OR r.finished_at >= ? ORDER BY r.started_at, r.rowid`,
    ),
    running: db.prepare(
      `SELECT r.id, r.type, r.trigger, r.started_at, ${RUN_FACTS}
       FROM runs r WHERE r.status = 'running' ORDER BY r.started_at, r.rowid`,
    ),
    runCount: db.prepare('SELECT COUNT(*) AS n FROM runs'),
    runExists: db.prepare('SELECT 1 AS x FROM runs WHERE id = ?'),
    msgCount: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id = ?'),
    msgPage: db.prepare('SELECT * FROM messages WHERE run_id = ? ORDER BY seq LIMIT ? OFFSET ?'),
    msgLast: db.prepare('SELECT from_agent, body, created_at FROM messages WHERE run_id = ? ORDER BY seq DESC LIMIT 1'),
  };
}

function toRunSummary(r: Row): RunSummary {
  return {
    id: r.id as string,
    type: r.type as RunType,
    trigger: r.trigger as string,
    status: r.status as string,
    startedAt: r.started_at as string,
    finishedAt: (r.finished_at as string | null) ?? null,
    counted: r.counted as number,
    costUsd: r.cost as number,
    invocations: r.n as number,
    summary: (r.summary as string | null) ?? null,
    workerRole: (r.worker_role as string | null) ?? null,
  };
}

function toDayUsage(day: string, r: Row | undefined): DayUsage {
  const tokens = r ? tokensOf(r) : { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
  return { day, tokens, counted: countedTokens(tokens), costUsd: r ? (r.cost as number) : 0, invocations: r ? (r.n as number) : 0 };
}

function toAgentUsage(r: Row): AgentUsage {
  const tokens = tokensOf(r);
  return {
    role: r.role as string, tokens, counted: countedTokens(tokens), costUsd: r.cost as number,
    invocations: r.n as number, failures: r.failures as number,
  };
}

export function createOpsReads(db: DatabaseSync): OpsReads {
  const st = prepare(db);
  const entry = createEntryBuilder(db);
  const trace = createReads(db);
  return {
    ...createTeamReads(db),
    usageByDay(days, now) {
      const { start, firstDay } = windowStart(days, now);
      const byDay = new Map(st.byDay.all(start).map((r) => [r.day as string, r]));
      return Array.from({ length: days }, (_, k) => {
        const day = new Date(firstDay + k * DAY_MS).toISOString().slice(0, 10);
        return toDayUsage(day, byDay.get(day));
      });
    },
    usageByAgent(days, now) {
      const { start } = windowStart(days, now);
      return st.byAgent.all(start).map(toAgentUsage)
        .sort((a, b) => b.counted - a.counted || a.role.localeCompare(b.role));
    },
    listRuns(limit, offset) {
      return {
        runs: st.runs.all(limit, offset).map(toRunSummary),
        total: (st.runCount.get() as Row).n as number,
      };
    },
    threadPage(runId, offset, limit) {
      if (!st.runExists.get(runId)) return null;
      const total = (st.msgCount.get(runId) as Row).n as number;
      const entries = st.msgPage.all(runId, limit, offset).map((m) => toView(entry(m)));
      return { entries, total, offset, limit };
    },
    usageSince(sinceIso) {
      const r = st.since.get(sinceIso) as Row;
      return { counted: countedTokens(tokensOf(r)), costUsd: r.cost as number, invocations: r.n as number };
    },
    planUsage: () => trace.latestPlanUsage(),
    runningRuns: () => (st.running.all() as Row[]).map(toRunningRun),
    runsSince: (fromIso) => (st.overlapping.all(fromIso) as Row[]).map((r) => ({
      ...toRunningRun(r), status: r.status as string, finishedAt: (r.finished_at as string | null) ?? null,
    })),
    lastMessage(runId) {
      const m = st.msgLast.get(runId) as Row | undefined;
      return m ? { from: m.from_agent as string, body: m.body as string, at: m.created_at as string } : null;
    },
  };
}
