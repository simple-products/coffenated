import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRedactor } from '../src/redact.js';
import { inTransaction, openDatabase, openStore, type TraceStore } from '../src/store/traceStore.js';
import { MIGRATIONS } from '../src/store/schema.js';
import type { AgentCallResult, TokenUsage } from '../src/types.js';

const SECRET = 's3cretvalue1';
const redactor = createRedactor([SECRET]);

function result(over: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    status: 'ok', text: 'hi', toolCalls: [],
    usage: { input: 1, output: 1, cacheCreation: 1, cacheRead: 1 },
    costUsd: 0.01, durationMs: 100, numTurns: 1, sessionId: null, model: null,
    planUsage: [], limitResetsAt: null, init: null, parseErrors: 0, stderr: '', ...over,
  };
}

function runInvocation(store: TraceStore, runId: string, res: AgentCallResult): void {
  const req = store.addMessage({ runId, fromAgent: 'system', toAgent: 'echo', body: 'go', parentId: null });
  const inv = store.createInvocation({ runId, role: 'echo', requestMessageId: req, systemPrompt: 'sp' });
  const reply = store.addMessage({ runId, fromAgent: 'echo', toAgent: 'system', body: res.text, parentId: req });
  store.finishInvocation(inv, res, reply);
}

describe('traceStore', () => {
  it('records a run thread', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 'test');
    const req = store.addMessage({ runId, fromAgent: 'system', toAgent: 'echo', body: 'ping', parentId: null });
    const inv = store.createInvocation({ runId, role: 'echo', requestMessageId: req, systemPrompt: 'be brief' });
    const reply = store.addMessage({ runId, fromAgent: 'echo', toAgent: 'system', body: 'pong', parentId: req });
    store.finishInvocation(inv, result({
      usage: { input: 2, output: 4, cacheCreation: 3129, cacheRead: 17443 },
      toolCalls: [{ toolUseId: 't1', name: 'Read', input: { path: 'a' }, output: 'ok', isError: false }],
    }), reply);
    store.finishRun(runId, 'ok', 'done');
    const thread = store.getThread(runId);
    expect(thread).toHaveLength(2);
    expect(thread[0]?.messageId).toBe(req);
    expect(thread[0]?.invocation).toBeNull();
    expect(thread[1]?.invocation?.tokens.cacheRead).toBe(17443);
    expect(thread[1]?.invocation?.toolCalls).toHaveLength(1);
    expect(thread[1]?.invocation?.toolCalls[0]?.input).toEqual({ path: 'a' });
    expect(thread[1]?.invocation?.systemPrompt).toBe('be brief');
    store.close();
  });

  it('round-trips init info, redacted through value()', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 't');
    const init = {
      tools: ['Read', `mcp__${SECRET}`], plugins: ['a'], permissionMode: 'dontAsk',
      apiSource: 'none', claudeCodeVersion: '2.1.310', memoryPaths: true,
    };
    runInvocation(store, runId, result({ init }));
    runInvocation(store, runId, result());
    const thread = store.getThread(runId);
    expect(thread[1]?.invocation?.init).toEqual({ ...init, tools: ['Read', 'mcp__[REDACTED]'] });
    expect(thread[3]?.invocation?.init).toBeNull();
    store.close();
  });

  it('runTokens sums invocations', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('light', 't');
    const u = (n: number): TokenUsage => ({ input: n, output: n, cacheCreation: n, cacheRead: n });
    runInvocation(store, runId, result({ usage: u(1) }));
    runInvocation(store, runId, result({ usage: u(2) }));
    expect(store.runTokens(runId)).toEqual(u(3));
    store.close();
  });

  it('redacts on write', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 't');
    const req = store.addMessage({ runId, fromAgent: 'system', toAgent: 'echo', body: `k=${SECRET}`, parentId: null });
    const inv = store.createInvocation({ runId, role: 'echo', requestMessageId: req, systemPrompt: `sp ${SECRET}` });
    const reply = store.addMessage({ runId, fromAgent: 'echo', toAgent: 'system', body: `r ${SECRET}`, parentId: req });
    store.finishInvocation(inv, result({
      text: `t ${SECRET}`, stderr: `e ${SECRET}`,
      toolCalls: [{ toolUseId: 't', name: 'Bash', input: { cmd: `cat ${SECRET}` }, output: `out ${SECRET}`, isError: false }],
    }), reply);
    const thread = store.getThread(runId);
    expect(JSON.stringify(thread)).not.toContain(SECRET);
    expect(thread[0]?.body).toContain('[REDACTED]');
    expect(thread[1]?.invocation?.systemPrompt).toContain('[REDACTED]');
    expect(thread[1]?.invocation?.toolCalls[0]?.output).toContain('[REDACTED]');
    store.close();
  });

  it('redacts result text and stderr columns', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const store = openStore(file, redactor);
    const runId = store.createRun('smoke', 't');
    runInvocation(store, runId, result({ text: `t ${SECRET}`, stderr: `e ${SECRET}` }));
    store.close();
    const db = new DatabaseSync(file);
    const raw = JSON.stringify(db.prepare('SELECT * FROM invocations').all());
    db.close();
    expect(raw).not.toContain(SECRET);
    expect(raw).toContain('[REDACTED]');
  });

  it('latestPlanUsage', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 't');
    const s = (window: 'five_hour' | 'seven_day', utilization: number) =>
      ({ window, utilization, status: 'allowed', resetsAt: 1700000000 });
    runInvocation(store, runId, result({ planUsage: [s('five_hour', 0.1)] }));
    runInvocation(store, runId, result({ planUsage: [s('five_hour', 0.3), s('seven_day', 0.05)] }));
    const latest = store.latestPlanUsage();
    expect(latest).toHaveLength(2);
    expect(latest.find((p) => p.window === 'five_hour')?.utilization).toBe(0.3);
    expect(latest.find((p) => p.window === 'five_hour')?.resetsAt).toBe(1700000000);
    for (const p of latest) expect(Number.isNaN(Date.parse(p.recordedAt))).toBe(false);
    store.close();
  });

  it('inTransaction rejects an async callback and rolls back its sync writes', () => {
    const db = openDatabase(':memory:');
    const cb = async (): Promise<void> => {
      db.exec("INSERT INTO hub_state (key, value) VALUES ('k', 'v')");
      await Promise.resolve();
    };
    expect(() => inTransaction(db, cb as unknown as () => void)).toThrow('transaction callback must be synchronous');
    expect(db.prepare('SELECT COUNT(*) AS n FROM hub_state').get()).toEqual({ n: 0 });
    db.close();
  });

  it('finishInvocation on an unknown id throws and writes nothing', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const store = openStore(file, redactor);
    const runId = store.createRun('smoke', 't');
    const reply = store.addMessage({ runId, fromAgent: 'echo', toAgent: 'system', body: 'x', parentId: null });
    const res = result({
      toolCalls: [{ toolUseId: 't', name: 'Read', input: {}, output: 'o', isError: false }],
      planUsage: [{ window: 'five_hour', utilization: 0.1, status: 'allowed', resetsAt: 1 }],
    });
    expect(() => store.finishInvocation('nope', res, reply)).toThrow('unknown invocation nope');
    store.close();
    const db = new DatabaseSync(file);
    const tools = db.prepare('SELECT COUNT(*) AS n FROM tool_calls').get() as { n: number };
    const plans = db.prepare('SELECT COUNT(*) AS n FROM plan_usage').get() as { n: number };
    db.close();
    expect(tools.n).toBe(0);
    expect(plans.n).toBe(0);
  });

  it('shows an unfinished invocation on its request entry', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 't');
    const req = store.addMessage({ runId, fromAgent: 'system', toAgent: 'echo', body: 'go', parentId: null });
    store.createInvocation({ runId, role: 'echo', requestMessageId: req, systemPrompt: 'sp' });
    const thread = store.getThread(runId);
    expect(thread).toHaveLength(1);
    expect(thread[0]?.invocation?.status).toBe('running');
    expect(thread[0]?.invocation?.systemPrompt).toBe('sp');
    expect(thread[0]?.invocation?.tokens).toEqual({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0 });
    store.close();
  });

  it('keeps finished invocations on the reply, not the request', () => {
    const store = openStore(':memory:', redactor);
    const runId = store.createRun('smoke', 't');
    runInvocation(store, runId, result());
    const thread = store.getThread(runId);
    expect(thread[0]?.invocation).toBeNull();
    expect(thread[1]?.invocation?.status).toBe('ok');
    store.close();
  });

  it('state round-trip', () => {
    const store = openStore(':memory:', redactor);
    store.setState('paused_until', '123');
    expect(store.getState('paused_until')).toBe('123');
    store.setState('paused_until', '456');
    expect(store.getState('paused_until')).toBe('456');
    expect(store.getState('nope')).toBeNull();
    store.close();
  });

  it('migrations are idempotent', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    openStore(file, redactor).close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
    db.close();
    expect(row.user_version).toBe(MIGRATIONS.length);
  });
  it('migrates a v4 database with cards to v5, keeping them and the live unique index', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 4)) old.exec(m);
    old.exec('PRAGMA user_version = 4');
    const ins = old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at)
       VALUES (?, 'fix', 'billing', ?, 't', 'd', 'high', 'fixer', ?, 'x')`);
    ins.run('aaaaaaaa', 'fp1', 'open');
    ins.run('bbbbbbbb', 'fp2', 'approved');
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    const v = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const rows = db.prepare('SELECT id, status, release_version, release_target FROM approvals ORDER BY id').all();
    expect(v.user_version).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(5);
    expect(rows).toEqual([
      { id: 'aaaaaaaa', status: 'open', release_version: null, release_target: null },
      { id: 'bbbbbbbb', status: 'approved', release_version: null, release_target: null },
    ]);
    expect(() => db.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at)
       VALUES ('cccccccc', 'fix', 'billing', 'fp1', 't', 'd', 'high', 'fixer', 'open', 'x')`).run()).toThrow();
    db.close();
  });
  it('migrates a v5 database to v6: cards keep their rows and gain source and runner', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 5)) old.exec(m);
    old.exec('PRAGMA user_version = 5');
    old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at)
       VALUES ('aaaaaaaa', 'fix', 'billing', 'fp1', 't', 'd', 'high', 'fixer', 'open', 'x')`).run();
    old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at,
         release_version, release_target)
       VALUES ('bbbbbbbb', 'release', 'project', 'release:v0.1.0:abc', 'R', 'd', 'info', 'release-manager', 'approved',
         'x', '0.1.0', ?)`).run('a'.repeat(40));
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    const rows = db.prepare('SELECT id, kind, status, source, runner, release_version FROM approvals ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'aaaaaaaa', kind: 'fix', status: 'open', source: 'finding', runner: 'hub', release_version: null },
      { id: 'bbbbbbbb', kind: 'release', status: 'approved', source: 'release', runner: 'hub', release_version: '0.1.0' },
    ]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'task_notes'").get()).toEqual({ name: 'task_notes' });
    db.close();
  });
  it('migrates v6 to v7: cards gain empty started_at and finished_at', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 6)) old.exec(m);
    old.exec('PRAGMA user_version = 6');
    old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at)
       VALUES ('aaaaaaaa', 'fix', 'billing', 'fp1', 't', 'd', 'high', 'fixer', 'done', 'x')`).run();
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    expect(db.prepare('SELECT id, status, started_at, finished_at FROM approvals').all())
      .toEqual([{ id: 'aaaaaaaa', status: 'done', started_at: null, finished_at: null }]);
    db.close();
  });
  it('v7 backfills started_at for a Claude task already running, so the timeline shows it', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 6)) old.exec(m);
    old.exec('PRAGMA user_version = 6');
    old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at,
         decided_at, source, runner)
       VALUES ('bbbbbbbb', 'task', 'project', 'task:bbbbbbbb', 't', '', 'info', 'fixer', 'running', 'c', 'd', 'claude', 'claude')`).run();
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    expect(db.prepare('SELECT started_at FROM approvals').get()).toEqual({ started_at: 'd' });
    db.close();
  });
  it('migrates v10 to v11: every card gains depends_on = [] and keeps its row', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 10)) old.exec(m);
    old.exec('PRAGMA user_version = 10');
    old.prepare(
      `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at)
       VALUES ('aaaaaaaa', 'fix', 'billing', 'fp1', 't', 'd', 'high', 'fixer', 'approved', 'x')`).run();
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: MIGRATIONS.length });
    expect(db.prepare('SELECT id, status, depends_on, project_id, node_id FROM approvals').all())
      .toEqual([{ id: 'aaaaaaaa', status: 'approved', depends_on: '[]', project_id: 'example', node_id: 'local' }]);
    db.close();
  });
  it('migrates v13 to v14: findings gain resolved_at/resolved_run_id and stale ones are resolved once', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'hub-store-')), 'trace.db');
    const old = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 13)) old.exec(m);
    old.exec('PRAGMA user_version = 13');
    const run = old.prepare('INSERT INTO runs (id, type, trigger, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)');
    run.run('r-nov15', 'full', 't', 'ok', '2026-11-15T01:00:00Z', '2026-11-15T02:00:00Z');
    run.run('r-light', 'light', 't', 'ok', '2026-11-16T01:00:00Z', '2026-11-16T01:10:00Z');
    run.run('r-part', 'full', 't', 'partial', '2026-11-17T01:00:00Z', '2026-11-17T02:00:00Z');
    run.run('r-ok1', 'full', 't', 'ok', '2026-11-20T01:00:00Z', '2026-11-20T02:00:00Z');
    run.run('r-ok2', 'full', 't', 'ok', '2026-11-30T01:00:00Z', '2026-11-30T02:00:00Z');
    old.prepare(`INSERT INTO messages (id, run_id, from_agent, to_agent, body, seq, created_at)
      VALUES ('m1', 'r-nov15', 'reporter', 'x', 'b', 1, 'x')`).run();
    const inv = old.prepare(`INSERT INTO invocations (id, run_id, role, request_message_id, system_prompt, status, started_at)
      VALUES (?, ?, ?, 'm1', 'sp', ?, 'x')`);
    inv.run('i1', 'r-part', 'architect', 'ok');
    inv.run('i2', 'r-ok1', 'architect', 'ok');
    inv.run('i3', 'r-ok2', 'architect', 'ok');
    inv.run('i4', 'r-ok2', 'qa', 'ok');
    const finding = old.prepare(`INSERT INTO findings (id, run_id, module_id, severity, title, detail, agent, fingerprint,
      status, first_seen_at, last_seen_at) VALUES (?, 'r-nov15', ?, 'medium', 't', 'd', ?, ?, ?, 'x', ?)`);
    finding.run('f-stale', 'admin', 'architect', 'architect:hex', 'open', '2026-11-15T01:30:00Z');
    finding.run('f-recent', 'admin', 'architect', 'architect:new', 'open', '2026-11-30T01:30:00Z');
    finding.run('f-noreply', 'admin', 'security', 'security:x', 'open', '2026-11-15T01:30:00Z');
    finding.run('f-project', 'project', 'architect', 'checks:x', 'open', '2026-11-15T01:30:00Z');
    finding.run('f-done', 'admin', 'qa', 'qa:y', 'resolved', '2026-11-15T01:30:00Z');
    old.close();
    openStore(file, redactor).close();
    const db = new DatabaseSync(file);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: MIGRATIONS.length });
    expect(db.prepare('SELECT id, status, resolved_at, resolved_run_id FROM findings ORDER BY id').all()).toEqual([
      { id: 'f-done', status: 'resolved', resolved_at: null, resolved_run_id: null },
      { id: 'f-noreply', status: 'open', resolved_at: null, resolved_run_id: null },
      { id: 'f-project', status: 'open', resolved_at: null, resolved_run_id: null },
      { id: 'f-recent', status: 'open', resolved_at: null, resolved_run_id: null },
      { id: 'f-stale', status: 'resolved', resolved_at: '2026-11-20T02:00:00Z', resolved_run_id: 'r-ok1' },
    ]);
    db.close();
  });
});
