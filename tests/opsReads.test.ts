import { describe, it, expect } from 'vitest';
import { createRedactor } from '../src/redact.js';
import { openDatabase, createTraceStore } from '../src/store/traceStore.js';
import { createOpsReads } from '../src/store/opsReads.js';
import type { AgentCallResult, CallStatus, ToolCallRecord } from '../src/types.js';

const NOW = new Date('2026-10-28T15:00:00.000Z');

interface SeedOpts { status?: CallStatus; out?: number; cost?: number | null; tools?: ToolCallRecord[] }

function setup() {
  const db = openDatabase(':memory:');
  const trace = createTraceStore(db, createRedactor([]));
  const ops = createOpsReads(db);
  const result = (o: SeedOpts): AgentCallResult => ({
    status: o.status ?? 'ok', text: 'r', toolCalls: o.tools ?? [],
    usage: { input: 10, output: o.out ?? 5, cacheCreation: 1, cacheRead: 100 },
    costUsd: o.cost === undefined ? 0.5 : o.cost, durationMs: 1, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '',
  });
  /** Seeds one finished invocation, with finished_at forced to `at`. */
  const seed = (runId: string, role: string, at: string, o: SeedOpts = {}) => {
    const req = trace.addMessage({ runId, fromAgent: 'hub', toAgent: role, body: 'q', parentId: null });
    const inv = trace.createInvocation({ runId, role, requestMessageId: req, systemPrompt: 'sp' });
    const rep = trace.addMessage({ runId, fromAgent: role, toAgent: 'hub', body: 'a', parentId: req });
    trace.finishInvocation(inv, result(o), rep);
    db.prepare('UPDATE invocations SET finished_at = ? WHERE id = ?').run(at, inv);
    return inv;
  };
  return { db, trace, ops, seed };
}

describe('usageByDay', () => {
  it('zero-fills an empty store', () => {
    const { ops } = setup();
    const d = ops.usageByDay(14, NOW);
    expect(d).toHaveLength(14);
    expect(d[0]!.day).toBe('2026-10-15');
    expect(d[13]!.day).toBe('2026-10-28');
    expect(d.every((x) => x.counted === 0 && x.costUsd === 0 && x.invocations === 0)).toBe(true);
  });

  it('buckets by UTC finish day, sums cost, null cost is 0, skips unfinished', () => {
    const { trace, ops, seed } = setup();
    const run = trace.createRun('light', 't');
    seed(run, 'dev', '2026-10-28T01:00:00.000Z');
    seed(run, 'dev', '2026-10-28T23:59:00.000Z', { cost: null });
    seed(run, 'qa', '2026-10-26T12:00:00.000Z');
    seed(run, 'qa', '2026-10-01T12:00:00.000Z'); // outside window
    const req = trace.addMessage({ runId: run, fromAgent: 'hub', toAgent: 'dev', body: 'q', parentId: null });
    trace.createInvocation({ runId: run, role: 'dev', requestMessageId: req, systemPrompt: 'sp' });
    const d = ops.usageByDay(14, NOW);
    const today = d[13]!;
    expect(today.invocations).toBe(2);
    expect(today.costUsd).toBeCloseTo(0.5);
    expect(today.counted).toBe(32);
    expect(today.tokens.cacheRead).toBe(200);
    expect(d[11]!.invocations).toBe(1);
    expect(d.reduce((s, x) => s + x.invocations, 0)).toBe(3);
  });
});

describe('usageByAgent', () => {
  it('sorts by counted desc and counts failures', () => {
    const { trace, ops, seed } = setup();
    const run = trace.createRun('light', 't');
    seed(run, 'qa', '2026-10-28T01:00:00.000Z', { out: 5 });
    seed(run, 'dev', '2026-10-28T01:00:00.000Z', { out: 500 });
    seed(run, 'dev', '2026-10-27T01:00:00.000Z', { out: 500, status: 'error' });
    seed(run, 'old', '2026-09-01T01:00:00.000Z', { out: 9999 });
    const a = ops.usageByAgent(7, NOW);
    expect(a.map((x) => x.role)).toEqual(['dev', 'qa']);
    expect(a[0]).toMatchObject({ invocations: 2, failures: 1, counted: 1022 });
    expect(a[1]!.failures).toBe(0);
  });
});

describe('listRuns', () => {
  it('pages newest first with total and per-run aggregates', () => {
    const { db, trace, ops, seed } = setup();
    const ids = ['a', 'b', 'c'].map((t, i) => {
      const id = trace.createRun('full', t);
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(`2026-10-2${i}T00:00:00.000Z`, id);
      return id;
    });
    seed(ids[2]!, 'dev', '2026-10-28T01:00:00.000Z');
    const p = ops.listRuns(2, 0);
    expect(p.total).toBe(3);
    expect(p.runs.map((r) => r.trigger)).toEqual(['c', 'b']);
    expect(p.runs[0]).toMatchObject({ invocations: 1, counted: 16, costUsd: 0.5, finishedAt: null });
    expect(p.runs[1]).toMatchObject({ invocations: 0, counted: 0, costUsd: 0 });
    expect(ops.listRuns(2, 2).runs.map((r) => r.trigger)).toEqual(['a']);
  });

  it('carries the run summary, so a failed run can say why', () => {
    const { trace, ops } = setup();
    const r = trace.createRun('worker', 'card x');
    trace.finishRun(r, 'failed', 'worker ended with status error: Failed to authenticate');
    trace.createRun('light', 'still running');
    const runs = ops.listRuns(5, 0).runs;
    expect(runs.find((x) => x.id === r)?.summary).toBe('worker ended with status error: Failed to authenticate');
    expect(runs.find((x) => x.id !== r)?.summary).toBeNull();
  });

  it("names a worker run's role (a researcher run gets the web badge); null for reviews", () => {
    const { trace, ops, seed } = setup();
    const research = trace.createRun('worker', 'card r');
    seed(research, 'researcher', '2026-10-28T01:00:00.000Z');
    const review = trace.createRun('light', 't');
    seed(review, 'qa', '2026-10-28T01:00:00.000Z');
    const idle = trace.createRun('worker', 'card x');
    const byId = new Map(ops.listRuns(5, 0).runs.map((x) => [x.id, x.workerRole]));
    expect([byId.get(research), byId.get(review), byId.get(idle)]).toEqual(['researcher', null, null]);
  });
});

describe('threadPage', () => {
  it('truncates long tool output on a copy and flags it', () => {
    const { db, trace, ops, seed } = setup();
    const run = trace.createRun('light', 't');
    const tools: ToolCallRecord[] = [
      { toolUseId: 'u1', name: 'Read', input: {}, output: 'x'.repeat(10_000), isError: false },
      { toolUseId: 'u2', name: 'Read', input: {}, output: 'short', isError: false },
    ];
    seed(run, 'dev', '2026-10-28T01:00:00.000Z', { tools });
    const page = ops.threadPage(run, 0, 200)!;
    const calls = page.entries.flatMap((e) => e.invocation?.toolCalls ?? []);
    expect(calls[0]!.output).toHaveLength(4000);
    expect(calls[0]!.truncated).toBe(true);
    expect(calls[1]).toMatchObject({ output: 'short', truncated: false });
    const stored = db.prepare('SELECT length(output) AS n FROM tool_calls ORDER BY seq').all();
    expect(stored[0]!.n).toBe(10_000);
  });

  it('pages entries with full total, and returns null for unknown run', () => {
    const { trace, ops, seed } = setup();
    const run = trace.createRun('light', 't');
    seed(run, 'dev', '2026-10-28T01:00:00.000Z');
    seed(run, 'dev', '2026-10-28T02:00:00.000Z');
    const p = ops.threadPage(run, 1, 2)!;
    expect(p).toMatchObject({ total: 4, offset: 1, limit: 2 });
    expect(p.entries).toHaveLength(2);
    expect(ops.threadPage('nope', 0, 10)).toBeNull();
  });
});

describe('runningRuns', () => {
  it('lists only running runs, oldest first, with counted tokens so far', () => {
    const { db, trace, ops, seed } = setup();
    const live = trace.createRun('full', 'schedule full');
    const done = trace.createRun('light', 'cli run');
    trace.finishRun(done, 'ok');
    seed(live, 'dev', '2026-10-28T01:00:00.000Z');
    seed(live, 'qa', '2026-10-28T01:01:00.000Z');
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run('2026-10-28T00:00:00.000Z', live);
    expect(ops.runningRuns()).toEqual([
      { id: live, type: 'full', trigger: 'schedule full', startedAt: '2026-10-28T00:00:00.000Z', tokens: 32, lastActivityAt: expect.any(String) },
    ]);
  });

  it('reports the latest activity across the run start, messages and agent calls', () => {
    const { db, trace, ops, seed } = setup();
    const live = trace.createRun('full', 't');
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run('2026-10-28T00:00:00.000Z', live);
    expect(ops.runningRuns()[0]?.lastActivityAt).toBe('2026-10-28T00:00:00.000Z');
    seed(live, 'dev', '2026-10-28T03:00:00.000Z');
    db.prepare('UPDATE messages SET created_at = ? WHERE run_id = ?').run('2026-10-28T01:00:00.000Z', live);
    db.prepare('UPDATE invocations SET started_at = ? WHERE run_id = ?').run('2026-10-28T02:00:00.000Z', live);
    expect(ops.runningRuns()[0]?.lastActivityAt).toBe('2026-10-28T03:00:00.000Z');
  });
});
