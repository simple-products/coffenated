import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/store/traceStore.js';
import { createProjectReads } from '../src/projects/registry.js';

describe('project reads', () => {
  it('lists the seeded project with live and recent card counts', () => {
    const db = openDatabase(':memory:');
    const add = (id: string, status: string, finished: string | null, project = 'example'): void => {
      db.prepare(
        `INSERT INTO approvals (id, kind, module_id, fingerprint, title, detail, severity, worker_role, status, created_at, finished_at, project_id)
         VALUES (?, 'fix', 'm', ?, 't', 'd', 'high', 'fixer', ?, '2026-12-01T00:00:00.000Z', ?, ?)`).run(id, `fp${id}`, status, finished, project);
    };
    add('a', 'approved', null);
    add('b', 'running', null);
    add('c', 'done', '2026-12-03T00:00:00.000Z');
    add('d', 'failed', '2026-12-03T01:00:00.000Z');
    add('e', 'done', '2026-10-01T00:00:00.000Z');
    const [p] = createProjectReads(db).list(new Date('2026-12-04T00:00:00.000Z'));
    expect(p).toMatchObject({ id: 'example', name: 'Example', enabled: true, defaultBranch: 'main', branchPrefix: 'hub/' });
    expect(p?.cards).toEqual({ open: 0, approved: 1, running: 1, done7d: 1, failed7d: 1 });
    expect(p?.lastActivityAt).toBe('2026-12-03T01:00:00.000Z');
  });
});
