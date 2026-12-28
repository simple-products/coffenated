import { describe, it, expect } from 'vitest';
import { createRedactor } from '../src/redact.js';
import { openDatabase, createTraceStore } from '../src/store/traceStore.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createOpsReads } from '../src/store/opsReads.js';
import type { ModuleDef } from '../src/modules.js';
import type { HubConfig } from '../src/types.js';
import {
  buildApprovals, buildModuleDetail, buildModules, buildOps, buildOverview, type PayloadDeps,
} from '../src/dashboard/payloads.js';
import { createCardStore } from '../src/approvals/cardStore.js';
import type { FindingRow } from '../src/store/reviewStore.js';

const NOW = new Date('2026-10-28T15:00:00.000Z');
const MODS: ModuleDef[] = [
  { id: 'invoices', name: 'Invoices', frontendPaths: [], backendPaths: [], docsPaths: [] },
  { id: 'dash', name: 'Dashboard', frontendPaths: [], backendPaths: [], docsPaths: [] },
];

function setup(releases = '') {
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const review = createReviewStore(db, redactor);
  const trace = createTraceStore(db, redactor);
  const deps: PayloadDeps = {
    config: { observedRepoPath: '/repo' } as HubConfig,
    review, ops: createOpsReads(db), trace, modules: MODS, cards: createCardStore(db, redactor),
    exec: async () => ({ stdout: releases }),
  };
  return { db, review, trace, deps, run: () => trace.createRun('full', 't') };
}

/** Throws on NaN, Infinity or undefined anywhere in the object graph. */
function assertClean(v: unknown, path = '$'): void {
  if (v === undefined) throw new Error(`undefined at ${path}`);
  if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`non-finite at ${path}`);
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) assertClean(x, `${path}.${k}`);
}

describe('empty store', () => {
  it('overview is all null, stale, no risks', async () => {
    const { deps } = setup();
    const o = await buildOverview(deps, NOW);
    expect(o.stale).toBe(true);
    expect(o.lastReviewAt).toBeNull();
    expect(o.health.map((h) => h.dimension)).toEqual(['overall', 'domain', 'tests', 'security', 'docs']);
    expect(o.health.every((h) => h.score === null && h.previous === null && h.reasons === '')).toBe(true);
    expect(o.tiles).toEqual({ routesBuilt: null, routesTotal: null, testsPassed: null, testsFailed: null, latestRelease: null, unreleasedCommits: null });
    expect(o.topRisks).toEqual([]);
    expect(o.releases).toEqual([]);
    expect(JSON.stringify(o)).not.toContain('NaN');
  });

  it('every builder yields only finite numbers and no undefined', async () => {
    const { deps } = setup();
    const all = [
      await buildOverview(deps, NOW), buildModules(deps, NOW), buildModuleDetail(deps, 'invoices', NOW), buildOps(deps, NOW, 14),
      buildApprovals(deps, NOW),
    ];
    for (const p of all) {
      assertClean(p);
      expect(JSON.stringify(p)).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});

describe('buildOverview', () => {
  it('fills previous, tiles, risks, releases', async () => {
    const { deps, review, run } = setup('v2\t2026-10-20\tB\nv1\t2026-10-01\tA\n');
    const r1 = run();
    const r2 = run();
    const put = (runId: string, dim: 'overall' | 'domain', score: number, moduleId = 'project') =>
      review.recordScore({ runId, moduleId, dimension: dim, score, reasons: `reason-${dim}-${score}` });
    put(r1, 'overall', 60); put(r1, 'domain', 40);
    put(r2, 'overall', 70); put(r2, 'domain', 45);
    put(r2, 'domain', 99, 'invoices'); // module score must not leak into health
    review.recordMetric({ runId: r1, key: 'routes_built', value: 7 });
    review.recordMetric({ runId: r1, key: 'tests_failed', value: 2 });
    for (const [i, sev] of (['low', 'critical', 'high', 'medium'] as const).entries()) {
      review.upsertFinding({ runId: r2, moduleId: 'invoices', severity: sev, title: sev, detail: 'd', agent: 'a', fingerprint: `f${i}` });
    }
    const o = await buildOverview(deps, new Date());
    expect(o.stale).toBe(false);
    expect(o.health[0]).toMatchObject({ dimension: 'overall', score: 70, previous: 60, reasons: 'reason-overall-70' });
    expect(o.health[1]).toMatchObject({ dimension: 'domain', score: 45, previous: 40 });
    expect(o.health[2]).toMatchObject({ dimension: 'tests', score: null, previous: null });
    expect(o.tiles).toMatchObject({ routesBuilt: 7, routesTotal: null, testsFailed: 2, testsPassed: null });
    expect(o.tiles.latestRelease?.tag).toBe('v2');
    expect(o.releases.map((r) => r.tag)).toEqual(['v2', 'v1']);
    expect(o.topRisks.map((f) => f.severity)).toEqual(['critical', 'high']);
  });

  it('stale follows the last full review; light runs only move lastCheckAt', async () => {
    const { db, deps, review, trace } = setup();
    const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
    const score = (type: 'full' | 'light', hoursAgo: number) => {
      const runId = trace.createRun(type, 't');
      review.recordScore({ runId, moduleId: 'project', dimension: 'overall', score: 50, reasons: 'r' });
      db.prepare('UPDATE scores SET created_at = ? WHERE run_id = ?').run(at(hoursAgo), runId);
    };
    score('full', 30);
    score('light', 1);
    for (const p of [await buildOverview(deps, NOW), buildModules(deps, NOW)]) {
      expect(p).toMatchObject({ lastReviewAt: at(30), lastCheckAt: at(1), stale: true });
    }
    score('full', 2);
    expect(await buildOverview(deps, NOW)).toMatchObject({ lastReviewAt: at(2), lastCheckAt: at(1), stale: false });
  });

  it('reports unreleased commits since the latest release tag', async () => {
    const { deps } = setup();
    deps.exec = async (_cmd, args) => ({
      stdout: args.includes('rev-list') ? '4\n' : 'v0.1.1\t2026-10-01T10:00:00+07:00\tFirst\n',
    });
    expect((await buildOverview(deps, NOW)).tiles.unreleasedCommits).toBe(4);
  });

  it('caps releases at 8', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `v${i}\t2026-10-0${(i % 9) + 1}\tS`).join('\n');
    const { deps } = setup(lines);
    expect((await buildOverview(deps, NOW)).releases).toHaveLength(8);
  });
});

describe('buildModules', () => {
  it('has a row per module with 4 cells and correct bands', () => {
    const { deps, review, run } = setup();
    const r = run();
    const s = (dimension: 'domain' | 'tests' | 'security' | 'docs', score: number) =>
      review.recordScore({ runId: r, moduleId: 'invoices', dimension, score, reasons: '' });
    s('domain', 49); s('tests', 50); s('security', 79); s('docs', 80);
    review.upsertFinding({ runId: r, moduleId: 'invoices', severity: 'low', title: 't', detail: 'd', agent: 'a', fingerprint: 'x' });
    const p = buildModules(deps, new Date());
    expect(p.modules).toHaveLength(2);
    const w = p.modules[0]!;
    expect(w.cells.map((c) => c.dimension)).toEqual(['domain', 'tests', 'security', 'docs']);
    expect(w.cells.map((c) => c.band)).toEqual(['critical', 'warning', 'warning', 'good']);
    expect(w.openFindings).toBe(1);
    expect(p.modules[1]!.cells.every((c) => c.band === 'none' && c.score === null)).toBe(true);
  });
});

describe('buildModuleDetail', () => {
  it('returns null for unknown id', () => {
    expect(buildModuleDetail(setup().deps, 'nope', NOW)).toBeNull();
  });
  it('returns module, cells, findings, reasons', () => {
    const { deps, review, run } = setup();
    review.recordScore({ runId: run(), moduleId: 'invoices', dimension: 'tests', score: 90, reasons: 'solid' });
    const d = buildModuleDetail(deps, 'invoices', NOW)!;
    expect(d.module.id).toBe('invoices');
    expect(d.reasons).toEqual({ domain: '', tests: 'solid', security: '', docs: '' });
    expect(d.findings).toEqual([]);
  });
});

describe('buildOps', () => {
  it('is stale with no runs', () => {
    const { deps } = setup();
    const o = buildOps(deps, NOW, 7);
    expect(o.stale).toBe(true);
    expect(o.days).toHaveLength(7);
    expect(o.totals).toEqual({ counted: 0, costUsd: 0, invocations: 0 });
  });
  it('is stale when newest run is 27h old, fresh at 1h', () => {
    const { deps, trace, db } = setup();
    const run = trace.createRun('light', 't');
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run('2026-10-27T12:00:00.000Z', run);
    expect(buildOps(deps, NOW, 7).stale).toBe(true);
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run('2026-10-28T14:00:00.000Z', run);
    expect(buildOps(deps, NOW, 7).stale).toBe(false);
  });
  it('totals equal the sums of days', () => {
    const { deps } = setup();
    const o = buildOps(deps, NOW, 3);
    expect(o.totals.counted).toBe(o.days.reduce((a, d) => a + d.counted, 0));
  });
  it('rejects bad days', () => {
    const { deps } = setup();
    expect(() => buildOps(deps, NOW, 0)).toThrow(RangeError);
    expect(() => buildOps(deps, NOW, 1.5)).toThrow(RangeError);
    expect(() => buildOps(deps, NOW, NaN)).toThrow(RangeError);
  });
});

describe('buildApprovals', () => {
  const finding = (fp: string, moduleId = 'invoices'): FindingRow => ({
    id: fp, runId: 'r', moduleId, severity: 'high', title: `t-${fp}`, detail: `d-${fp}`,
    agent: 'security', fingerprint: fp, status: 'open', firstSeenAt: 'x', lastSeenAt: 'x',
  });

  it('is empty with telegram off by default', () => {
    expect(buildApprovals(setup().deps, NOW)).toEqual({
      generatedAt: NOW.toISOString(), telegram: 'off', open: [], queued: [], active: [], history: [], notIntegrated: [],
      integration: { head: null, merged: 0, sinceCheck: 0, lastCheck: null, blocked: null, conflicts: [] },
      modules: [{ id: 'invoices', name: 'Invoices' }, { id: 'dash', name: 'Dashboard' }],
    });
  });

  it('carries the hub/integration status', () => {
    const { deps } = setup();
    deps.trace.setState('integration_status', JSON.stringify({ head: 'abc', merged: 3, sinceCheck: 3 }));
    expect(buildApprovals(deps, NOW).integration).toMatchObject({ head: 'abc', merged: 3, sinceCheck: 3, conflicts: [] });
  });

  it('groups cards by status and sends only the UI fields', () => {
    const { deps, db } = setup();
    const cards = deps.cards;
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((fp) => cards.createForFinding(finding(fp))!.id);
    const set = (id: string, status: string) => db.prepare('UPDATE approvals SET status = ? WHERE id = ?').run(status, id);
    set(ids[1]!, 'queued');
    cards.decide(ids[2]!, 'approve', 'dashboard');
    cards.decide(ids[3]!, 'approve', 'telegram');
    cards.markRunning(ids[3]!, 'run-1', 'hub/fix-1');
    cards.decide(ids[4]!, 'approve', 'dashboard');
    cards.markRunning(ids[4]!, 'run-2', 'hub/fix-2');
    cards.finish(ids[4]!, 'done', 'branch hub/fix-2 · checks passed · integrated');
    cards.decide(ids[5]!, 'reject', 'dashboard');
    set(ids[6]!, 'obsolete');
    set(ids[7]!, 'failed');
    const p = buildApprovals({ ...deps, telegramOn: true }, NOW);
    expect(p.telegram).toBe('on');
    expect(p.open.map((c) => c.id)).toEqual([ids[0]]);
    expect(p.queued.map((c) => c.id)).toEqual([ids[1]]);
    expect(p.active.map((c) => c.id).sort()).toEqual([ids[2], ids[3]].sort());
    expect(p.history.map((c) => c.id).sort()).toEqual([ids[4], ids[5], ids[6], ids[7]].sort());
    const done = p.history.find((c) => c.id === ids[4])!;
    expect(done).toEqual({
      id: ids[4], kind: 'fix', moduleId: 'invoices', moduleName: 'Invoices', severity: 'high', title: 't-e', detail: 'd-e',
      workerRole: 'fixer', status: 'done', createdAt: expect.any(String), decidedAt: expect.any(String),
      decidedVia: 'dashboard', branch: 'hub/fix-2', result: 'branch hub/fix-2 · checks passed · integrated', release: null,
      source: 'finding', runner: 'hub', lastNoteAt: null, notes: [], dependsOn: [], waitingOn: [], feedback: [], projectId: 'example',
      hasRun: true, next: expect.stringContaining('merge hub/integration into main'),
    });
    expect(JSON.stringify(p)).not.toContain('run-1');
    expect(JSON.stringify(p)).not.toContain('fingerprint');
    assertClean(p);
  });

  it('lists worker cards whose work never reached hub/integration as needing attention', () => {
    const { deps, db } = setup();
    const cards = deps.cards;
    const [ok, refused, legacy, other] = ['ni1', 'ni2', 'ni3', 'ni4'].map((fp) => cards.createForFinding(finding(fp))!.id);
    for (const [id, b] of [[ok, 'hub/ok'], [refused, 'hub/refused'], [legacy, 'hub/legacy'], [other, 'hub/other']] as const) {
      cards.decide(id!, 'approve', 'dashboard');
      cards.markRunning(id!, `run-${b}`, b);
    }
    cards.finish(ok!, 'done', 'branch hub/ok · checks passed · integrated');
    cards.finish(refused!, 'done', 'branch hub/refused · checks failed: lint · not integrated (checks failed)');
    // Marked done before the store refused it (the 1 Dec audit's cards).
    db.prepare("UPDATE approvals SET status = 'done', result = 'branch hub/legacy · checks passed' WHERE id = ?").run(legacy!);
    cards.finish(other!, 'failed', 'no changes');
    const p = buildApprovals(deps, NOW);
    expect(p.notIntegrated.map((c) => c.id).sort()).toEqual([refused, legacy].sort());
    expect(p.notIntegrated.find((c) => c.id === refused)?.status).toBe('failed');
  });

  it('carries release for release cards and null for others', () => {
    const { deps } = setup();
    const target = 'c'.repeat(40);
    deps.cards.createForFinding(finding('rf'));
    deps.cards.createRelease({ version: '0.2.0', target, title: 'Release v0.2.0', detail: 'd' });
    const open = buildApprovals(deps, NOW).open;
    expect(open.find((c) => c.kind === 'release')!.release).toEqual({ version: '0.2.0', target });
    expect(open.find((c) => c.kind === 'fix')!.release).toBeNull();
  });

  it('falls back to the module id for an unknown module and caps history at 50', () => {
    const { deps, db } = setup();
    for (let i = 0; i < 55; i++) deps.cards.createForFinding(finding(`fp${i}`, 'gone'));
    db.prepare("UPDATE approvals SET status = 'rejected'").run();
    const p = buildApprovals(deps, NOW);
    expect(p.history).toHaveLength(50);
    expect(p.history[0]!.moduleName).toBe('gone');
  });
});

describe('buildApprovals history order', () => {
  it('orders final cards by their latest activity (run finish, decision, then creation)', () => {
    const { deps, db, trace } = setup();
    const mk = (fp: string) => deps.cards.createForFinding({
      id: fp, runId: 'r', moduleId: 'invoices', severity: 'high', title: fp, detail: 'd',
      agent: 'security', fingerprint: fp, status: 'open', firstSeenAt: 'x', lastSeenAt: 'x',
    })!.id;
    const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
    const upd = (sql: string, ...args: (string | null)[]) => db.prepare(sql).run(...args);
    const oldRejected = mk('a'); // created 50 h ago, rejected 1 h ago
    upd("UPDATE approvals SET status = 'rejected', created_at = ?, decided_at = ? WHERE id = ?", at(50), at(1), oldRejected);
    const newDecided = mk('b'); // created 5 h ago, rejected 4 h ago
    upd("UPDATE approvals SET status = 'rejected', created_at = ?, decided_at = ? WHERE id = ?", at(5), at(4), newDecided);
    const obsolete = mk('c'); // never decided, created 3 h ago
    upd("UPDATE approvals SET status = 'obsolete', created_at = ? WHERE id = ?", at(3), obsolete);
    const done = mk('d'); // decided 40 h ago, its run finished 2 h ago
    const runId = trace.createRun('worker', 't');
    upd("UPDATE runs SET finished_at = ? WHERE id = ?", at(2), runId);
    upd("UPDATE approvals SET status = 'done', created_at = ?, decided_at = ?, run_id = ? WHERE id = ?", at(45), at(40), runId, done);
    expect(buildApprovals(deps, NOW).history.map((c) => c.id)).toEqual([oldRejected, done, obsolete, newDecided]);
  });
});
