import { describe, it, expect } from 'vitest';
import { createCardStore } from '../src/approvals/cardStore.js';
import { DEFAULT_PROJECT_ID, projectStateKey } from '../src/projects/ids.js';
import { adoptLegacyProject, isProjectStateKey, scopeProjectState, stateKeyFor } from '../src/projects/state.js';
import { createRedactor } from '../src/redact.js';
import { createReviewStore, type FindingRow } from '../src/store/reviewStore.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';

const r = createRedactor([]);

function setup() {
  const db = openDatabase(':memory:');
  const store = createTraceStore(db, r);
  for (const id of ['alpha', 'beta']) {
    db.prepare('INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)').run(id, id, '2026-12-06T00:00:00Z');
  }
  return { db, store };
}

const finding = (runId: string): FindingRow => ({
  id: '', runId, moduleId: 'billing', severity: 'high', title: 'Rounding', detail: 'd', agent: 'finance-expert', fingerprint: 'fp1',
  status: 'open', firstSeenAt: '', lastSeenAt: '',
});

describe('project-scoped stores', () => {
  it('tags runs with their project', () => {
    const { db, store } = setup();
    const a = store.createRun('light', 't', 'alpha');
    const d = store.createRun('light', 't');
    const rows = db.prepare('SELECT id, project_id FROM runs').all() as { id: string; project_id: string }[];
    expect(Object.fromEntries(rows.map((x) => [x.id, x.project_id]))).toEqual({ [a]: 'alpha', [d]: DEFAULT_PROJECT_ID });
  });

  it('keeps the same module and fingerprint apart in two projects', () => {
    const { store, db } = setup();
    const alpha = createReviewStore(db, r, 'alpha');
    const beta = createReviewStore(db, r, 'beta');
    alpha.upsertFinding(finding(store.createRun('light', 't', 'alpha')));
    beta.upsertFinding(finding(store.createRun('light', 't', 'beta')));
    expect(alpha.openFindings()).toHaveLength(1);
    expect(beta.openFindings()).toHaveLength(1);
    expect(alpha.openFindings()[0]?.id).not.toBe(beta.openFindings()[0]?.id);

    const ca = createCardStore(db, r, { projectId: 'alpha' });
    const cb = createCardStore(db, r, { projectId: 'beta' });
    const cardA = ca.createForFinding({ ...finding(''), severity: 'high' });
    const cardB = cb.createForFinding({ ...finding(''), severity: 'high' });
    expect(cardA?.projectId).toBe('alpha');
    expect(cardB?.projectId).toBe('beta');
    expect(ca.list().map((c) => c.id)).toEqual([cardA?.id]);
    expect(cb.list().map((c) => c.id)).toEqual([cardB?.id]);
    // Ids are hub-wide: any store resolves any card.
    expect(ca.get(cardB?.id as string)?.projectId).toBe('beta');
  });

  it('resolving findings in one project leaves the other alone', () => {
    const { store, db } = setup();
    const alpha = createReviewStore(db, r, 'alpha');
    const beta = createReviewStore(db, r, 'beta');
    alpha.upsertFinding(finding(store.createRun('light', 't', 'alpha')));
    beta.upsertFinding(finding(store.createRun('light', 't', 'beta')));
    const next = store.createRun('light', 't', 'alpha');
    expect(alpha.resolveFindingsNotSeen(next, ['billing'], ['finance-expert'])).toBe(1);
    expect(alpha.openFindings()).toHaveLength(0);
    expect(beta.openFindings()).toHaveLength(1);
  });

  it('task and release limits count only the own project', () => {
    const { db } = setup();
    const ca = createCardStore(db, r, { projectId: 'alpha' });
    const cb = createCardStore(db, r, { projectId: 'beta' });
    const target = 'a'.repeat(40);
    expect(ca.createRelease({ version: '1.0.0', target, title: 't', detail: 'd' })).not.toBeNull();
    expect(cb.createRelease({ version: '1.0.0', target, title: 't', detail: 'd' })).not.toBeNull();
    expect(ca.createRelease({ version: '1.0.1', target, title: 't', detail: 'd' })).toBeNull();
  });
});

describe('project state keys', () => {
  it('classifies keys', () => {
    for (const k of ['worker_halt', 'integration_status', 'review_request', 'last_reviewed_sha', 'last_full_at', 'last_po_at']) {
      expect(isProjectStateKey(k)).toBe(true);
    }
    for (const k of ['paused_until', 'serve_heartbeat', 'telegram_offset', 'supervisor_ai']) expect(isProjectStateKey(k)).toBe(false);
    expect(stateKeyFor('alpha', 'worker_halt')).toBe('p:alpha:worker_halt');
    expect(stateKeyFor('alpha', 'paused_until')).toBe('paused_until');
    expect(() => projectStateKey('Bad Id', 'x')).toThrow();
  });

  it('scopes project keys and shares hub-wide ones', () => {
    const { store } = setup();
    const a = scopeProjectState(store, 'alpha');
    const b = scopeProjectState(store, 'beta');
    a.setState('worker_halt', 'halted');
    a.setState('paused_until', '123');
    expect(a.getState('worker_halt')).toBe('halted');
    expect(b.getState('worker_halt')).toBeNull();
    expect(b.getState('paused_until')).toBe('123');
    expect(store.getState('p:alpha:worker_halt')).toBe('halted');
    // Other store methods still work through the view.
    expect(typeof b.createRun('light', 't', 'beta')).toBe('string');
  });
});

describe('adoptLegacyProject', () => {
  it('moves legacy rows and state to the configured project once', () => {
    const { db, store } = setup();
    const legacyRun = store.createRun('light', 't');
    createCardStore(db, r).createForFinding(finding(legacyRun));
    store.setState('worker_halt', 'x');
    store.setState('paused_until', '9');

    expect(adoptLegacyProject(db, 'alpha')).toBe(true);
    expect(db.prepare('SELECT project_id FROM runs WHERE id = ?').get(legacyRun)).toEqual({ project_id: 'alpha' });
    expect(createCardStore(db, r, { projectId: 'alpha' }).list()).toHaveLength(1);
    expect(store.getState('worker_halt')).toBeNull();
    expect(store.getState('p:alpha:worker_halt')).toBe('x');
    expect(store.getState('paused_until')).toBe('9');

    // Never again, even for another project.
    store.createRun('light', 't');
    expect(adoptLegacyProject(db, 'beta')).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE project_id = 'beta'").get()).toEqual({ n: 0 });
  });

  it('does not take legacy rows when the project already has its own', () => {
    const { db, store } = setup();
    store.createRun('light', 't');
    store.createRun('light', 't', 'alpha');
    adoptLegacyProject(db, 'alpha');
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?').get(DEFAULT_PROJECT_ID)).toEqual({ n: 1 });
  });
});
