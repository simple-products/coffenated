import { describe, expect, it } from 'vitest';
import { filterRows, groupOf, groupRows, mainGapText, stepStates, type ViewRow } from '../dashboard/public/assets/branchesView.js';

const row = (over: Partial<ViewRow>): ViewRow => ({
  id: '1a2b3c4d', title: 'Fix the invoices list', branch: 'hub/1a2b3c4d-fix', moduleId: 'invoices', moduleName: 'Invoices',
  stage: 'integrated', failedAt: null, failure: null, result: null, ...over,
});

describe('stepStates', () => {
  it('marks steps before the stage done, the stage current, the rest todo', () => {
    expect(stepStates({ stage: 'queued', failedAt: null })).toEqual(['current', 'todo', 'todo', 'todo', 'todo']);
    expect(stepStates({ stage: 'checks', failedAt: null })).toEqual(['done', 'done', 'current', 'todo', 'todo']);
  });

  it('integrated and on main are reached, not in progress', () => {
    expect(stepStates({ stage: 'integrated', failedAt: null })).toEqual(['done', 'done', 'done', 'done', 'todo']);
    expect(stepStates({ stage: 'main', failedAt: null })).toEqual(['done', 'done', 'done', 'done', 'done']);
  });

  it('a failure turns its step red', () => {
    expect(stepStates({ stage: 'failed', failedAt: 'checks' })).toEqual(['done', 'done', 'failed', 'todo', 'todo']);
    expect(stepStates({ stage: 'failed', failedAt: 'integrated' })).toEqual(['done', 'done', 'done', 'failed', 'todo']);
    expect(stepStates({ stage: 'failed', failedAt: null })).toEqual(['done', 'failed', 'todo', 'todo', 'todo']);
  });
});

describe('filters and groups', () => {
  const rows = [
    row({ id: 'a', stage: 'queued' }), row({ id: 'b', stage: 'checks', moduleId: 'search', moduleName: 'Search' }),
    row({ id: 'c', stage: 'failed', failedAt: 'checks', failure: { kind: 'checks', reason: 'frontend-lint failed' } }),
    row({ id: 'd', stage: 'failed', failedAt: 'running', failure: { kind: 'timeout', reason: 'npm ci timed out' }, result: 'Worker run failed: npm ci' }),
    row({ id: 'e', stage: 'main', title: 'Map legend' }),
  ];

  it('filters by module, stage group, failure kind and words in any order', () => {
    expect(filterRows(rows, { module: 'search' }).map((r) => r.id)).toEqual(['b']);
    expect(filterRows(rows, { stage: 'running' }).map((r) => r.id)).toEqual(['b']);
    expect(filterRows(rows, { stage: 'failed' }).map((r) => r.id)).toEqual(['c', 'd']);
    expect(filterRows(rows, { stage: 'fail:timeout' }).map((r) => r.id)).toEqual(['d']);
    expect(filterRows(rows, { search: 'NPM worker' }).map((r) => r.id)).toEqual(['d']);
    expect(filterRows(rows, { search: '  legend ' }).map((r) => r.id)).toEqual(['e']);
    expect(filterRows(rows, {})).toHaveLength(5);
  });

  it('lists what needs attention first (not merged, running), checks under Running, empty groups left out', () => {
    expect(groupOf('checks')).toBe('running');
    expect(groupRows(rows).map((g) => [g.key, g.rows.map((r) => r.id)])).toEqual([
      ['failed', ['c', 'd']], ['running', ['b']], ['queued', ['a']], ['main', ['e']],
    ]);
  });

  it('says how far main is behind hub/integration', () => {
    expect(mainGapText({ aheadOfMain: 3 }, true)).toBe('main is 3 commits behind hub/integration.');
    expect(mainGapText({ aheadOfMain: 1 }, true)).toBe('main is 1 commit behind hub/integration.');
    expect(mainGapText({ aheadOfMain: 0 }, true)).toBe('main has everything on hub/integration.');
    expect(mainGapText({ aheadOfMain: null }, false)).toMatch(/^Git facts unavailable/);
  });
});
