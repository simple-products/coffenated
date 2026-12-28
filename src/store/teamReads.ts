import type { DatabaseSync } from 'node:sqlite';
import type { RunType } from '../types.js';
import type { Row } from './traceReads.js';

/** Messages from one agent to another since the window start (self-messages left out). */
export interface MessageLink { from: string; to: string; count: number; lastAt: string }
export interface MessageItem { id: string; runId: string; runType: RunType; from: string; to: string; at: string; body: string }
/** Agent calls by role started in the window, or still running; active = the call and its run are both running. */
export interface AgentCalls { role: string; calls: number; tokens: number; failures: number; active: boolean }
/** One message's time and direction, for playback (no body). */
export interface MessageTime { at: string; from: string; to: string }
/** One agent call: start, end (null while it runs) and counted tokens. */
export interface CallTime { role: string; start: string; end: string | null; tokens: number }
export interface RaisedCard { agent: string; cardId: string; title: string; status: string; at: string }

export interface TeamReads {
  messageLinks(fromIso: string): MessageLink[];
  /** The newest `perLink` messages of each direction, newest first; bodies cut to 400 characters. */
  recentMessages(fromIso: string, perLink: number): MessageItem[];
  agentCalls(fromIso: string): AgentCalls[];
  /** Finding cards created in the window, with the agent that raised the finding; newest first. */
  cardsRaised(fromIso: string): RaisedCard[];
  /** Messages in the window, oldest first, at most `limit`; self-messages left out. */
  messageTimes(fromIso: string, limit: number): MessageTime[];
  /**
   * Agent calls overlapping the window, by start. A call still marked running in a run that ended (an interrupted
   * run) ends with its run.
   */
  callTimes(fromIso: string): CallTime[];
}

const BODY_CHARS = 400;

export function createTeamReads(db: DatabaseSync): TeamReads {
  const st = {
    links: db.prepare(
      `SELECT from_agent, to_agent, COUNT(*) AS n, MAX(created_at) AS last FROM messages
       WHERE created_at >= ? AND from_agent != to_agent GROUP BY from_agent, to_agent ORDER BY from_agent, to_agent`,
    ),
    recent: db.prepare(
      `SELECT * FROM (
         SELECT m.id, m.run_id, r.type, m.from_agent, m.to_agent, m.created_at, substr(m.body, 1, ${BODY_CHARS}) AS body,
                ROW_NUMBER() OVER (PARTITION BY m.from_agent, m.to_agent ORDER BY m.created_at DESC, m.seq DESC) AS rn
         FROM messages m JOIN runs r ON r.id = m.run_id
         WHERE m.created_at >= ? AND m.from_agent != m.to_agent)
       WHERE rn <= ? ORDER BY created_at DESC, from_agent, to_agent`,
    ),
    calls: db.prepare(
      `SELECT i.role, COUNT(*) AS n, COALESCE(SUM(i.input_tokens + i.output_tokens + i.cache_creation_tokens), 0) AS tokens,
              SUM(CASE WHEN i.status NOT IN ('ok', 'running') THEN 1 ELSE 0 END) AS failures,
              MAX(CASE WHEN i.status = 'running' AND r.status = 'running' THEN 1 ELSE 0 END) AS active
       FROM invocations i JOIN runs r ON r.id = i.run_id
       WHERE i.started_at >= ? OR (i.status = 'running' AND r.status = 'running')
       GROUP BY i.role ORDER BY i.role`,
    ),
    times: db.prepare(
      `SELECT created_at, from_agent, to_agent FROM messages WHERE created_at >= ? AND from_agent != to_agent
       ORDER BY created_at, seq LIMIT ?`,
    ),
    callTimes: db.prepare(
      `SELECT role, started_at, tokens, ended FROM (
         SELECT i.role, i.started_at, i.rowid AS rid, i.input_tokens + i.output_tokens + i.cache_creation_tokens AS tokens,
                COALESCE(i.finished_at, CASE WHEN r.status = 'running' THEN NULL ELSE COALESCE(r.finished_at, i.started_at) END) AS ended
         FROM invocations i JOIN runs r ON r.id = i.run_id)
       WHERE ended IS NULL OR ended >= ? ORDER BY started_at, rid`,
    ),
    raised: db.prepare(
      `SELECT f.agent, a.id, a.title, a.status, a.created_at FROM approvals a
       JOIN findings f ON f.module_id = a.module_id AND f.fingerprint = a.fingerprint
       WHERE a.created_at >= ? AND a.kind IN ('fix', 'tests', 'docs') ORDER BY a.created_at DESC, a.rowid DESC`,
    ),
  };
  return {
    messageLinks: (fromIso) => (st.links.all(fromIso) as Row[]).map((r) => ({
      from: r.from_agent as string, to: r.to_agent as string, count: r.n as number, lastAt: r.last as string,
    })),
    recentMessages: (fromIso, perLink) => (st.recent.all(fromIso, perLink) as Row[]).map((r) => ({
      id: r.id as string, runId: r.run_id as string, runType: r.type as RunType, from: r.from_agent as string,
      to: r.to_agent as string, at: r.created_at as string, body: r.body as string,
    })),
    agentCalls: (fromIso) => (st.calls.all(fromIso) as Row[]).map((r) => ({
      role: r.role as string, calls: r.n as number, tokens: r.tokens as number, failures: r.failures as number,
      active: r.active === 1,
    })),
    messageTimes: (fromIso, limit) => (st.times.all(fromIso, limit) as Row[]).map((r) => ({
      at: r.created_at as string, from: r.from_agent as string, to: r.to_agent as string,
    })),
    callTimes: (fromIso) => (st.callTimes.all(fromIso) as Row[]).map((r) => ({
      role: r.role as string, start: r.started_at as string, end: (r.ended as string | null) ?? null, tokens: r.tokens as number,
    })),
    cardsRaised: (fromIso) => (st.raised.all(fromIso) as Row[]).map((r) => ({
      agent: r.agent as string, cardId: r.id as string, title: r.title as string, status: r.status as string,
      at: r.created_at as string,
    })),
  };
}
