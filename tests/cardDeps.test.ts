import { describe, expect, it } from 'vitest';
import {
  dependencySatisfied, dependencyState, needsIntegration, notIntegratedReason, parseDependsOn, waitingText,
} from '../src/approvals/cardDeps.js';
import type { Card, CardStatus } from '../src/approvals/cardStore.js';

const dep = (id: string, status: CardStatus, result: string | null) => ({ id, title: `T ${id}`, status, result });

describe('needsIntegration', () => {
  const worker = (status: CardStatus, result: string | null, over: Partial<Pick<Card, 'runner' | 'kind'>> = {}) =>
    ({ runner: 'hub' as const, kind: 'fix' as const, status, result, ...over });
  it('flags worker cards whose work did not reach hub/integration', () => {
    expect(needsIntegration(worker('failed', 'branch hub/a · checks failed: lint · not integrated (checks failed)'))).toBe(true);
    expect(needsIntegration(worker('done', 'branch hub/a · checks passed'))).toBe(true);
    expect(needsIntegration(worker('done', 'branch hub/a · checks passed · integrated'))).toBe(false);
    expect(needsIntegration(worker('failed', 'no changes'))).toBe(false);
    expect(needsIntegration(worker('failed', 'not integrated (conflicts with hub/integration) · merged by session abc'))).toBe(false);
  });
  it('never flags release cards or Claude-session tasks', () => {
    expect(needsIntegration(worker('done', 'tag v1.0.0', { kind: 'release' }))).toBe(false);
    expect(needsIntegration(worker('done', 'no change', { runner: 'claude', kind: 'task' }))).toBe(false);
  });
});

describe('notIntegratedReason', () => {
  const card = { runner: 'hub' as const, kind: 'fix' as const, branch: 'hub/a' };
  it('quotes an existing not-integrated reason, else names what is missing', () => {
    expect(notIntegratedReason(card, 'branch hub/a · not integrated (checks failed)')).toBe('not integrated (checks failed)');
    expect(notIntegratedReason({ ...card, branch: null }, 'integrated')).toBe('not integrated (no branch)');
    expect(notIntegratedReason({ ...card, branch: null }, 'branch hub/b · integrated', () => 'not merged'))
      .toBe('not integrated (hub/b is not an ancestor of hub/integration)');
    expect(notIntegratedReason(card, 'integrated', () => 'merged')).toBeNull();
  });
});

describe('dependencySatisfied', () => {
  it('needs done and integrated', () => {
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · checks passed (5) · 2 files changed · integrated'))).toBe(true);
    expect(dependencySatisfied(dep('a', 'done', 'integrated'))).toBe(true);
  });

  it('a docs-only card that was integrated counts', () => {
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · no code checks (docs only) · 1 file changed · integrated'))).toBe(true);
  });

  it('"not integrated" does not count, whatever the reason', () => {
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · checks failed: lint · not integrated (checks failed)'))).toBe(false);
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · checks passed · not integrated (conflicts with hub/integration)'))).toBe(false);
    expect(dependencySatisfied(dep('a', 'done', 'not integrated (hub/integration is blocked: main conflicts with it)'))).toBe(false);
  });

  it('"merged by session" counts, also after a "not integrated"', () => {
    expect(dependencySatisfied(dep('a', 'done', 'merged by session 1a2b3c4'))).toBe(true);
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · not integrated (checks failed) · merged by session 1a2b3c4'))).toBe(true);
  });

  it('done without integration, or any status but done, does not count', () => {
    expect(dependencySatisfied(dep('a', 'done', 'branch hub/a · checks passed · 1 file changed'))).toBe(false);
    expect(dependencySatisfied(dep('a', 'done', null))).toBe(false);
    expect(dependencySatisfied(dep('a', 'done', 'conflicts with hub/integration'))).toBe(false);
    for (const s of ['open', 'queued', 'approved', 'running', 'failed', 'rejected', 'obsolete'] as const) {
      expect(dependencySatisfied(dep('a', s, 'integrated')), s).toBe(false);
    }
  });
});

describe('dependencyState', () => {
  it('is ready without dependencies', () => {
    expect(dependencyState({ dependsOn: [] }, [])).toEqual({ ready: true, waitingOn: [] });
  });

  it('lists the unsatisfied dependencies in order, an unknown id as missing', () => {
    const deps = [dep('aaaa1111', 'done', 'integrated'), dep('bbbb2222', 'running', null), dep('cccc3333', 'open', null)];
    expect(dependencyState({ dependsOn: ['cccc3333', 'aaaa1111', 'ffff9999', 'bbbb2222'] }, deps)).toEqual({
      ready: false,
      waitingOn: [
        { id: 'cccc3333', title: 'T cccc3333', status: 'open', reason: 'not done', detail: null },
        { id: 'ffff9999', title: '(unknown card)', status: 'missing', reason: 'missing', detail: null },
        { id: 'bbbb2222', title: 'T bbbb2222', status: 'running', reason: 'not done', detail: null },
      ],
    });
  });

  it('a failed dependency is "not done" with its status', () => {
    expect(dependencyState({ dependsOn: ['a'] }, [dep('a', 'failed', 'Worker run failed: x')]).waitingOn)
      .toEqual([{ id: 'a', title: 'T a', status: 'failed', reason: 'not done', detail: null }]);
  });

  it('a done dependency that was not integrated says why: the first failed check', () => {
    const d = dep('e52e6aaa', 'done',
      'branch hub/e52e6aaa · checks failed: backend-tests (2 failed: a; b), frontend-lint · not integrated (checks failed)');
    expect(dependencyState({ dependsOn: ['e52e6aaa'] }, [d]).waitingOn).toEqual([
      { id: 'e52e6aaa', title: 'T e52e6aaa', status: 'done', reason: 'done, not integrated', detail: 'backend-tests failed' },
    ]);
  });

  it('a done dependency that was not integrated for another reason, or none given', () => {
    const conflict = dep('a', 'done', 'branch hub/a · checks passed (3) · not integrated (hub/integration is blocked: main conflicts with it)');
    const never = dep('b', 'done', 'branch hub/b · checks passed · 1 file changed');
    expect(dependencyState({ dependsOn: ['a', 'b'] }, [conflict, never]).waitingOn).toEqual([
      { id: 'a', title: 'T a', status: 'done', reason: 'done, not integrated', detail: 'hub/integration is blocked: main conflicts with it' },
      { id: 'b', title: 'T b', status: 'done', reason: 'done, not integrated', detail: null },
    ]);
  });

  it('is ready once every dependency is done and integrated', () => {
    const deps = [dep('a', 'done', 'integrated'), dep('b', 'done', 'merged by session')];
    expect(dependencyState({ dependsOn: ['a', 'b'] }, deps)).toEqual({ ready: true, waitingOn: [] });
  });
});

describe('parseDependsOn / waitingText', () => {
  it('reads the stored JSON array and treats junk as none', () => {
    expect(parseDependsOn('["a","b"]')).toEqual(['a', 'b']);
    expect(parseDependsOn('[]')).toEqual([]);
    expect(parseDependsOn(null)).toEqual([]);
    expect(parseDependsOn('not json')).toEqual([]);
    expect(parseDependsOn('{"a":1}')).toEqual([]);
    expect(parseDependsOn('["a",1]')).toEqual(['a']);
  });

  it('formats one line with each reason', () => {
    expect(waitingText([
      { id: 'a', title: 'First', status: 'open', reason: 'not done', detail: null },
      { id: 'b', title: '(unknown card)', status: 'missing', reason: 'missing', detail: null },
      { id: 'e52e6aaa', title: 'What-if 1', status: 'done', reason: 'done, not integrated', detail: 'backend-tests failed' },
      { id: 'c', title: 'Old', status: 'done', reason: 'done, not integrated', detail: null },
    ])).toBe('a First (open), b (unknown card) (missing), e52e6aaa What-if 1 (done, not integrated: backend-tests failed), '
      + 'c Old (done, not integrated)');
  });
});

describe('a follow-up with nothing to change', () => {
  it('counts as done and integrated, never as needing attention', () => {
    const r = 'nothing to change: the worker checked and no file needed changing';
    expect(dependencySatisfied({ status: 'done', result: r })).toBe(true);
    expect(notIntegratedReason({ runner: 'hub', kind: 'task', branch: 'hub/x' }, r)).toBeNull();
    expect(needsIntegration({ runner: 'hub', kind: 'task', status: 'done', result: r })).toBe(false);
  });
});
