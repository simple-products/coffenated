import { describe, expect, it } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { buildNow } from '../src/dashboard/now.js';
import type { PayloadDeps } from '../src/dashboard/payloads.js';
import { createRedactor } from '../src/redact.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { AgentCallResult, HubConfig, RunBudget } from '../src/types.js';

const NOW = new Date('2026-11-02T10:00:00.000Z');
const budget = (maxTokensPerRun: number, timeoutMs: number): RunBudget =>
  ({ maxTokensPerRun, maxTokensPerAgent: maxTokensPerRun, timeoutMs }) as RunBudget;
const budgets = {
  smoke: budget(50_000, 120_000), light: budget(300_000, 900_000),
  full: budget(3_000_000, 3_600_000), worker: budget(1_500_000, 3_600_000), onboard: budget(600_000, 1_800_000), learn: budget(200_000, 600_000),
};

function setup(workerQueue = true) {
  const db = openDatabase(':memory:');
  const r = createRedactor([]);
  const trace = createTraceStore(db, r);
  const cards = createCardStore(db, r);
  const deps: PayloadDeps = {
    config: { budgets } as unknown as HubConfig, review: createReviewStore(db, r), ops: createOpsReads(db),
    trace, modules: [], cards,
  };
  const result: AgentCallResult = {
    status: 'ok', text: 'r', toolCalls: [], usage: { input: 100, output: 50, cacheCreation: 10, cacheRead: 999 },
    costUsd: 0, durationMs: 1, numTurns: 1, sessionId: null, model: null, planUsage: [], limitResetsAt: null,
    init: null, parseErrors: 0, stderr: '',
  };
  const call = (runId: string) => {
    const req = trace.addMessage({ runId, fromAgent: 'hub', toAgent: 'dev', body: 'q', parentId: null });
    const inv = trace.createInvocation({ runId, role: 'dev', requestMessageId: req, systemPrompt: 's' });
    trace.finishInvocation(inv, result, trace.addMessage({ runId, fromAgent: 'dev', toAgent: 'hub', body: 'a', parentId: req }));
  };
  const startedAgo = (runId: string, ms: number) =>
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(new Date(NOW.getTime() - ms).toISOString(), runId);
  const build = () => buildNow({ ...deps, workerQueue, budgets }, NOW);
  return { db, trace, cards, call, startedAgo, build };
}

describe('buildNow', () => {
  it('shows a running full review with its tokens so far against the cap', () => {
    const s = setup();
    const run = s.trace.createRun('full', 'schedule full');
    s.call(run);
    s.call(run);
    s.startedAgo(run, 20 * 60_000);
    expect(s.build().running).toEqual([{
      runId: run, type: 'full', trigger: 'schedule full', startedAt: expect.any(String), elapsedMs: 1_200_000,
      tokens: 320, tokenCap: 3_000_000, stuck: false, cardId: null, cardTitle: null, workerRole: null,
    }]);
  });

  it('marks a run stuck after its timeout plus an hour without activity, and leaves out finished runs', () => {
    const s = setup();
    const run = s.trace.createRun('full', 'schedule full');
    s.startedAgo(run, 2 * 3_600_000 + 60_000);
    const done = s.trace.createRun('light', 'x');
    s.trace.finishRun(done, 'ok');
    const now = s.build();
    expect(now.running.map((r) => [r.runId, r.stuck])).toEqual([[run, true]]);
  });

  it('links a worker run to its card', () => {
    const s = setup();
    const task = s.cards.createTask({ title: 'T', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    const run = s.trace.createRun('worker', `card ${task.id}`);
    s.cards.markRunning(task.id, run, 'hub/x');
    expect(s.build().running[0]).toMatchObject({ cardId: task.id, cardTitle: 'T', workerRole: 'fixer' });
  });

  it('carries the researcher role on a research run and its waiting cards (the "web" badge)', () => {
    const s = setup();
    const running = s.cards.createTask({ title: 'R', detail: '', runner: 'hub', source: 'owner', status: 'approved', role: 'researcher' });
    const run = s.trace.createRun('worker', `card ${running.id}`);
    s.cards.markRunning(running.id, run, 'hub/r');
    s.cards.createTask({ title: 'W', detail: '', runner: 'hub', source: 'owner', status: 'approved', role: 'researcher' });
    const now = s.build();
    expect(now.running[0]).toMatchObject({ cardId: running.id, workerRole: 'researcher' });
    expect(now.waiting.map((c) => [c.title, c.workerRole])).toEqual([['W', 'researcher']]);
  });

  it('lists waiting cards with who picks them up, oldest decision first', () => {
    const s = setup();
    const a = s.cards.createTask({ title: 'A', detail: '', runner: 'claude', source: 'owner', status: 'approved' });
    s.db.prepare("UPDATE approvals SET decided_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(a.id);
    const b = s.cards.createTask({ title: 'B', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    expect(s.build().waiting.map((c) => [c.id, c.pickedUpBy])).toEqual([[a.id, 'Claude session'], [b.id, 'hub worker']]);
  });

  it('caps the waiting list but keeps the true totals', () => {
    const s = setup();
    for (let i = 0; i < 12; i++) {
      s.cards.createTask({ title: `W${i}`, detail: '', runner: i < 2 ? 'claude' : 'hub', source: 'owner', status: 'approved' });
    }
    const now = s.build();
    expect(now.waiting).toHaveLength(8);
    expect(now.waitingTotal).toBe(12);
    expect(now.waitingHubWorker).toBe(10);
  });

  it('counts auto-approved cards instead of listing them as waiting', () => {
    const s = setup();
    const b = s.cards.createTask({ title: 'B', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    s.db.prepare(`INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status,
      created_at, decided_at, decided_via) VALUES ('auto1', 'fix', 'm', 'fp', 'Auto', 'd', 'medium', 'fixer', 'approved',
      '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', 'auto')`).run();
    const now = s.build();
    expect(now.waiting.map((c) => c.id)).toEqual([b.id]);
    expect(now.autoApproved).toBe(1);
  });

  it('marks a running Claude task stale after 24 h without a note', () => {
    const s = setup();
    const t = s.cards.createTask({ title: 'T', detail: '', runner: 'claude', source: 'claude', status: 'running' });
    s.cards.addNote(t.id, 'started');
    expect(s.build().tasks.map((c) => c.stale)).toEqual([false]);
    s.db.prepare("UPDATE task_notes SET created_at = '2026-11-01T09:00:00.000Z'").run();
    s.db.prepare("UPDATE approvals SET created_at = '2026-11-01T08:00:00.000Z', decided_at = '2026-11-01T08:00:00.000Z', started_at = '2026-11-01T08:00:00.000Z'").run();
    expect(s.build().tasks.map((c) => [c.id, c.stale])).toEqual([[t.id, true]]);
  });

  it('reports whether a worker queue is attached', () => {
    expect(setup(false).build().workerQueue).toBe(false);
    expect(setup(true).build().workerQueue).toBe(true);
  });

  it('keeps a long healthy run live while its agents are active, and calls a silent one stuck', () => {
    const s = setup();
    const busy = s.trace.createRun('full', 'schedule full');
    s.startedAgo(busy, 3 * 3_600_000);
    s.call(busy);
    s.db.prepare('UPDATE messages SET created_at = ? WHERE run_id = ?').run('2026-11-02T09:55:00.000Z', busy); // 5 min ago
    s.db.prepare('UPDATE invocations SET started_at = ?, finished_at = ? WHERE run_id = ?')
      .run('2026-11-02T09:55:00.000Z', '2026-11-02T09:55:00.000Z', busy);
    const silent = s.trace.createRun('full', 'schedule full');
    s.startedAgo(silent, 3 * 3_600_000);
    s.call(silent);
    s.db.prepare('UPDATE messages SET created_at = ? WHERE run_id = ?').run('2026-11-02T07:00:00.000Z', silent);
    s.db.prepare('UPDATE invocations SET started_at = ?, finished_at = ? WHERE run_id = ?')
      .run('2026-11-02T07:00:00.000Z', '2026-11-02T07:00:00.000Z', silent);
    expect(s.build().running.map((r) => [r.runId, r.stuck])).toEqual([[busy, false], [silent, true]]);
  });
});
