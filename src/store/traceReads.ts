import type { DatabaseSync } from 'node:sqlite';
import type { InitInfo, PlanUsageReading, TokenUsage, ToolCallRecord } from '../types.js';

export interface ThreadEntry {
  messageId: string;
  parentId: string | null;
  fromAgent: string;
  toAgent: string;
  body: string;
  createdAt: string;
  invocation: {
    id: string;
    status: string;
    tokens: TokenUsage;
    costUsd: number | null;
    durationMs: number;
    systemPrompt: string;
    toolCalls: ToolCallRecord[];
    init: InitInfo | null;
  } | null;
}

export interface TraceReads {
  runTokens(runId: string): TokenUsage;
  getThread(runId: string): ThreadEntry[];
  latestPlanUsage(): PlanUsageReading[];
  getState(key: string): string | null;
}

export type Row = Record<string, unknown>;

function prepareReads(db: DatabaseSync) {
  return {
    sumTokens: db.prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o,
              COALESCE(SUM(cache_creation_tokens), 0) AS cc, COALESCE(SUM(cache_read_tokens), 0) AS cr
       FROM invocations WHERE run_id = ?`,
    ),
    selMsgs: db.prepare('SELECT * FROM messages WHERE run_id = ? ORDER BY seq'),
    selInvByReply: db.prepare('SELECT * FROM invocations WHERE reply_message_id = ?'),
    selUnfinished: db.prepare(
      'SELECT * FROM invocations WHERE request_message_id = ? AND reply_message_id IS NULL ORDER BY started_at LIMIT 1',
    ),
    selTools: db.prepare('SELECT * FROM tool_calls WHERE invocation_id = ? ORDER BY seq'),
    selLatest: db.prepare(
      `SELECT p.window, p.utilization, p.status, p.resets_at, p.recorded_at FROM plan_usage p
       WHERE p.id = (SELECT p2.id FROM plan_usage p2 WHERE p2.window = p.window
                     ORDER BY p2.recorded_at DESC, p2.id DESC LIMIT 1)
       ORDER BY p.window`,
    ),
    selState: db.prepare('SELECT value FROM hub_state WHERE key = ?'),
  };
}

type ReadStatements = ReturnType<typeof prepareReads>;

function toolCallsFor(st: ReadStatements, invocationId: string): ToolCallRecord[] {
  return st.selTools.all(invocationId).map((r) => ({
    toolUseId: r.tool_use_id as string,
    name: r.name as string,
    input: JSON.parse(r.input_json as string) as unknown,
    output: r.output as string,
    isError: r.is_error === 1,
  }));
}

function toInvocation(st: ReadStatements, r: Row): NonNullable<ThreadEntry['invocation']> {
  const id = r.id as string;
  return {
    id,
    status: r.status as string,
    tokens: {
      input: r.input_tokens as number,
      output: r.output_tokens as number,
      cacheCreation: r.cache_creation_tokens as number,
      cacheRead: r.cache_read_tokens as number,
    },
    costUsd: (r.cost_usd as number | null) ?? null,
    durationMs: r.duration_ms as number,
    systemPrompt: r.system_prompt as string,
    toolCalls: toolCallsFor(st, id),
    init: typeof r.init_info === 'string' ? (JSON.parse(r.init_info) as InitInfo) : null,
  };
}

/** Finished invocations attach to their reply; unfinished ones (no reply) to their request. */
function invocationFor(st: ReadStatements, messageId: string): ThreadEntry['invocation'] {
  const r = st.selInvByReply.get(messageId) ?? st.selUnfinished.get(messageId);
  return r ? toInvocation(st, r) : null;
}

/** Builds a ThreadEntry (message + its invocation and tool calls) from a `messages` row. */
export function createEntryBuilder(db: DatabaseSync): (m: Row) => ThreadEntry {
  const st = prepareReads(db);
  return (m) => ({
    messageId: m.id as string,
    parentId: (m.parent_id as string | null) ?? null,
    fromAgent: m.from_agent as string,
    toAgent: m.to_agent as string,
    body: m.body as string,
    createdAt: m.created_at as string,
    invocation: invocationFor(st, m.id as string),
  });
}

export function createReads(db: DatabaseSync): TraceReads {
  const st = prepareReads(db);
  const entry = createEntryBuilder(db);
  return {
    runTokens(runId) {
      const r = st.sumTokens.get(runId) as Row;
      return { input: r.i as number, output: r.o as number, cacheCreation: r.cc as number, cacheRead: r.cr as number };
    },
    getThread(runId) {
      return st.selMsgs.all(runId).map(entry);
    },
    latestPlanUsage() {
      return st.selLatest.all().map((r) => ({
        window: r.window as PlanUsageReading['window'],
        recordedAt: r.recorded_at as string,
        utilization: r.utilization as number,
        status: r.status as string,
        resetsAt: r.resets_at as number,
      }));
    },
    getState(key) {
      const r = st.selState.get(key);
      return r ? (r.value as string) : null;
    },
  };
}
