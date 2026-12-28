import { describe, expect, it } from 'vitest';
import { branchStage, failureOf, parseResult, type BranchGit } from '../src/dashboard/branchStage.js';
import type { Card } from '../src/approvals/cardStore.js';

const BR = 'hub/1a2b3c4d-fix-the-invoices-list';
const STAT = '13 files changed, 410 insertions(+), 12 deletions(-)';
const PUSH_REJECTED = `push of hub/integration failed: To /Users/x/Geo
 ! [rejected]          hub/integration -> hub/integration (non-fast-forward)
error: failed to push some refs to '/Users/x/Geo'
hint: Updates were rejected because the tip of your current branch is behind`;

type C = Pick<Card, 'status' | 'result' | 'runner' | 'branch' | 'kind'>;
const card = (status: Card['status'], result: string | null, over: Partial<C> = {}): C => ({
  status, result, runner: 'hub', branch: BR, kind: 'task', ...over,
});
const git = (over: Partial<BranchGit> = {}): BranchGit => ({
  sha: 'a'.repeat(40), committedAt: '2026-11-25T10:00:00Z', ahead: 0, inIntegration: false, onMain: false, ...over,
});

describe('parseResult', () => {
  it('reads branch, checks, diffstat and integration from a worker result line', () => {
    expect(parseResult(`branch ${BR} · checks passed · ${STAT} · integrated`)).toEqual({
      branch: BR, checks: 'passed', checksText: 'checks passed', diffstat: STAT, integration: 'integrated',
      notIntegratedWhy: null, mergedBySession: null,
    });
  });

  it('keeps the whole multi-line reason of a not-integrated push and the session merge after it', () => {
    const p = parseResult(`branch ${BR} · checks passed · ${STAT} · not integrated (${PUSH_REJECTED}) · merged by session 82a195dc`);
    expect(p.integration).toBe('not-integrated');
    expect(p.notIntegratedWhy).toBe(PUSH_REJECTED);
    expect(p.mergedBySession).toBe('82a195dc');
  });

  it('docs-only checks and null results', () => {
    expect(parseResult(`branch ${BR} · no code checks (docs only) · 1 file changed, 6 insertions(+) · integrated`).checks).toBe('none');
    expect(parseResult(null)).toMatchObject({ branch: null, checks: null, integration: null, mergedBySession: null });
  });
});

describe('failureOf: every result shape the worker writes', () => {
  it('checks failed: names the check and the first failing test', () => {
    const r = `branch ${BR} · checks failed: backend-tests (1 failed: invoices route › returns 404 for a missing invoice) · ${STAT} · not integrated (checks failed)`;
    expect(failureOf(r)).toEqual({
      kind: 'checks', check: 'backend-tests', test: 'invoices route › returns 404 for a missing invoice',
      reason: 'backend-tests: 1 test failed (first: invoices route › returns 404 for a missing invoice)',
    });
  });

  it('checks failed: several checks, commas inside a test name, and a check without counts', () => {
    const r = `branch ${BR} · checks failed: frontend-lint, frontend-tests (2 failed: a, b works; c) · ${STAT}`;
    const f = failureOf(r);
    expect(f?.kind).toBe('checks');
    expect(f?.check).toBe('frontend-lint');
    expect(f?.test).toBeNull();
    expect(f?.reason).toBe('frontend-lint failed; frontend-tests: 2 tests failed (first: a, b works)');
  });

  it('push of hub/integration rejected (non-fast-forward)', () => {
    const f = failureOf(`branch ${BR} · checks passed · ${STAT} · not integrated (${PUSH_REJECTED})`);
    expect(f?.kind).toBe('push');
    expect(f?.reason).toMatch(/rejected \(non-fast-forward\)/);
  });

  it('merge conflict with hub/integration, and a blocked hub/integration', () => {
    expect(failureOf(`branch ${BR} · checks passed · ${STAT} · not integrated (conflicts with hub/integration)`)?.kind).toBe('conflict');
    const blocked = failureOf(`branch ${BR} · checks passed · ${STAT} · not integrated (hub/integration is blocked: main conflicts with it)`);
    expect(blocked).toMatchObject({ kind: 'conflict', reason: 'hub/integration is blocked: main conflicts with it' });
  });

  it('timeouts say which step: npm ci, git fetch, git worktree, the worker', () => {
    expect(failureOf('Worker run failed: npm ci failed (timed out):')).toMatchObject({ kind: 'timeout', reason: 'npm ci (installing dependencies) timed out' });
    expect(failureOf('Observed clone sync failed: git fetch failed (timed out)')?.reason).toBe('git fetch (syncing the observed clone) timed out');
    expect(failureOf('Worker run failed: git worktree failed (timed out): Updating files:  25% (1476/5902)')?.reason)
      .toBe('git worktree (creating the work folder) timed out');
    expect(failureOf('worker ended with status timeout: Moving the palette…')?.reason).toBe('The worker agent ran out of time');
  });

  it('no changes, interrupted, and the rest as other', () => {
    expect(failureOf('no changes')?.kind).toBe('no-changes');
    expect(failureOf('interrupted: hub stopped while the worker was running')?.kind).toBe('interrupted');
    expect(failureOf('secret detected: content (backend/.env.example)')).toMatchObject({ kind: 'other', reason: expect.stringMatching(/^Secret scan/) });
    expect(failureOf('worker ended with status max_turns: …')?.reason).toBe('The worker agent hit its turn limit');
    expect(failureOf('Worker run failed: ENOTEMPTY, Directory not empty')).toMatchObject({ kind: 'other', reason: 'Worker run failed: ENOTEMPTY, Directory not empty' });
  });

  it('a clean integrated result has no failure', () => {
    expect(failureOf(`branch ${BR} · checks passed · ${STAT} · integrated`)).toBeNull();
  });
});

describe('branchStage', () => {
  it('approved → queued; running → running, or checks once the branch has a commit', () => {
    expect(branchStage(card('approved', null, { branch: null }), null).stage).toBe('queued');
    expect(branchStage(card('running', null), null).stage).toBe('running');
    expect(branchStage(card('running', null), git({ ahead: 0 })).stage).toBe('running');
    expect(branchStage(card('running', null), git({ ahead: 1 })).stage).toBe('checks');
  });

  it('integrated by the worker; on main once git shows the tip on main', () => {
    const r = `branch ${BR} · checks passed · ${STAT} · integrated`;
    expect(branchStage(card('done', r), null)).toMatchObject({ stage: 'integrated', mergedBy: 'worker', failure: null });
    expect(branchStage(card('done', r), git({ inIntegration: true, onMain: false })).stage).toBe('integrated');
    expect(branchStage(card('done', r), git({ inIntegration: true, onMain: true })).stage).toBe('main');
  });

  it('a hand-merged card (· merged by session) is integrated even though its result says not integrated', () => {
    const r = `branch ${BR} · checks passed · ${STAT} · not integrated (${PUSH_REJECTED}) · merged by session 82a195dc`;
    const s = branchStage(card('done', r), null);
    expect(s).toMatchObject({ stage: 'integrated', mergedBy: 'session', failure: null, failedAt: null });
    expect(s.note).toMatch(/^Merged by the Claude session \(82a195dc\) after: Push of hub\/integration was rejected/);
  });

  it('git ancestry wins over the result text: a not-integrated branch already in hub/integration or main', () => {
    const r = `branch ${BR} · checks passed · ${STAT} · not integrated (conflicts with hub/integration)`;
    expect(branchStage(card('done', r), git({ inIntegration: true })).stage).toBe('integrated');
    const onMain = branchStage(card('done', r), git({ inIntegration: true, onMain: true }));
    expect(onMain).toMatchObject({ stage: 'main', mergedBy: 'git' });
    expect(onMain.note).toMatch(/Git shows this branch merged/);
  });

  it('a no-changes branch tip (its base) is never taken as merged', () => {
    const s = branchStage(card('failed', 'no changes'), git({ inIntegration: true, onMain: true }));
    expect(s).toMatchObject({ stage: 'failed', failedAt: 'running', failure: { kind: 'no-changes' } });
  });

  it('failures fail at their step: checks at checks, push and conflict at integrated, the rest at running', () => {
    const checks = `branch ${BR} · checks failed: frontend-lint · ${STAT} · not integrated (checks failed)`;
    expect(branchStage(card('done', checks), git()).failedAt).toBe('checks');
    expect(branchStage(card('done', `branch ${BR} · checks passed · ${STAT} · not integrated (${PUSH_REJECTED})`), git()).failedAt).toBe('integrated');
    expect(branchStage(card('failed', 'Worker run failed: npm ci failed (timed out):'), null).failedAt).toBe('running');
    expect(branchStage(card('failed', 'interrupted: hub stopped during the worker run'), null)).toMatchObject({ failedAt: 'running', failure: { kind: 'interrupted' } });
  });

  it('an old done card (before integration) that never merged shows as other at integrated', () => {
    const s = branchStage(card('done', `branch ${BR} · checks passed · ${STAT}`), git());
    expect(s).toMatchObject({ stage: 'failed', failedAt: 'integrated', failure: { kind: 'other' } });
    expect(branchStage(card('done', `branch ${BR} · checks passed · ${STAT}`), git({ onMain: true, inIntegration: true })).stage).toBe('main');
  });

  it('a done release card is released, not failed: on main once its changelog branch is', () => {
    const r = 'tag v0.2.2 → 9961d68 · branch hub/709a605b-release-v0-2-2 · 248 commits';
    expect(branchStage(card('done', r, { kind: 'release' }), git())).toMatchObject({ stage: 'integrated', failure: null, note: expect.stringMatching(/^Released v0\.2\.2;/) });
    expect(branchStage(card('done', r, { kind: 'release' }), git({ onMain: true }))).toMatchObject({ stage: 'main', note: 'Released v0.2.2' });
  });

  it('a Claude-session card on a hub branch: git decides, else "not merged"', () => {
    const c = card('done', 'plotly.js 4.2.0 on branch hub/00df639b-plotly-v4 (75466f59). Not merged: the charts need one look', { runner: 'claude' });
    expect(branchStage(c, git({ onMain: true, inIntegration: true })).stage).toBe('main');
    expect(branchStage(c, git()).failure?.reason).toMatch(/^Not merged: plotly\.js/);
  });
});
