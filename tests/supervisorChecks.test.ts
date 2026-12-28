import { describe, expect, it } from 'vitest';
import type { Card } from '../src/approvals/cardStore.js';
import {
  checkHalt, checkIntegration, checkRepeatedFailure, checkServe, checkStalled, checkStuck, runChecks,
  DEFAULT_SUPERVISOR_THRESHOLDS as T, type Snapshot,
} from '../src/supervisor/checks.js';
import { classifyFailure, failureSignature } from '../src/supervisor/classify.js';
import type { RunningRun } from '../src/store/opsReads.js';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const minAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString();

function card(over: Partial<Card> = {}): Card {
  return {
    id: 'c0000001', kind: 'task', moduleId: 'project', fingerprint: 'task:c0000001', title: 'A card', detail: '',
    severity: 'info', workerRole: 'fixer', status: 'approved', createdAt: minAgo(600), decidedAt: minAgo(600),
    decidedVia: 'cli', runId: null, branch: null, result: null, release: null, source: 'owner', runner: 'hub',
    lastNoteAt: null, startedAt: null, finishedAt: null, dependsOn: [], projectId: 'example', nodeId: null, ...over,
  };
}

function run(over: Partial<RunningRun> = {}): RunningRun {
  return { id: 'run-1', type: 'worker', trigger: 'card', startedAt: minAgo(60), tokens: 0, lastActivityAt: minAgo(1), ...over };
}

/** A healthy hub: serve beating, dashboard up, nothing waiting. */
function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    nowMs: NOW, serveHeartbeat: minAgo(0.1), dashboard: { url: 'http://127.0.0.1:4400/api/now', ok: true, error: null },
    halt: null, pausedUntil: null, readyCards: [], cards: [], runningRuns: [], integrationAhead: { commits: 0, oldestAt: '' },
    ...over,
  };
}

describe('classifyFailure', () => {
  it.each([
    ['npm ci timed out after 600 s', 'infra'],
    ['Worker run failed: git worktree add failed (timed out): ', 'infra'],
    ['push failed: ECONNRESET', 'infra'],
    ['interrupted: hub stopped while the worker was running', 'infra'],
    ['worker isolation breach: unexpected plugins: cc-plugin-verbs', 'isolation'],
    ['secret detected: credential (backend/.env)', 'secret'],
    ['checks failed: lint (2 failed)', 'checks'],
    ['branch hub/x pushed · checks failed: backend-tests (1 failed: a) · not integrated (checks failed)', 'checks'],
    ['no changes', 'no-changes'],
    ['branch hub/x pushed · checks passed · not integrated (conflicts with hub/integration)', 'conflict'],
    ['worker ended with status max_turns', 'unknown'],
    [null, 'unknown'],
    ['', 'unknown'],
  ] as const)('%s → %s', (result, cls) => {
    expect(classifyFailure(result)).toBe(cls);
  });

  it('gives the same signature to the same cause on different cards', () => {
    expect(failureSignature('worker isolation breach: unexpected plugins: cc-plugin-verbs (card 1a2b3c4d)'))
      .toBe(failureSignature('worker isolation breach: unexpected plugins: cc-plugin-verbs (card 9f8e7d6c)'));
    expect(failureSignature('npm ci timed out')).not.toBe(failureSignature('secret detected: content'));
  });
});

describe('checkServe', () => {
  it('is quiet with a fresh heartbeat and a dashboard that answers', () => {
    expect(checkServe(snap(), T)).toEqual([]);
  });

  it('raises serveDown for a heartbeat older than serveStaleMin, not younger', () => {
    expect(checkServe(snap({ serveHeartbeat: minAgo(9) }), T)).toEqual([]);
    const [a] = checkServe(snap({ serveHeartbeat: minAgo(11) }), T);
    expect(a).toMatchObject({ kind: 'serveDown', subject: 'serve' });
    expect(a!.text).toContain('stale (last beat 11 min ago)');
  });

  it('raises serveDown when serve cleared or never wrote its heartbeat', () => {
    for (const beat of ['', null]) {
      expect(checkServe(snap({ serveHeartbeat: beat }), T)).toMatchObject([{ kind: 'serveDown', subject: 'serve' }]);
    }
  });

  it('raises serveDown (dashboard) when the dashboard does not answer, and not when it was not pinged', () => {
    const down = snap({ dashboard: { url: 'http://127.0.0.1:4400/api/now', ok: false, error: 'ECONNREFUSED' } });
    const [a] = checkServe(down, T);
    expect(a).toMatchObject({ kind: 'serveDown', subject: 'dashboard' });
    expect(a!.text).toBe('Dashboard not answering at http://127.0.0.1:4400/api/now: ECONNREFUSED');
    expect(checkServe(snap({ dashboard: null }), T)).toEqual([]);
  });

  it('uses the configured threshold', () => {
    expect(checkServe(snap({ serveHeartbeat: minAgo(4) }), { ...T, serveStaleMin: 3 })).toHaveLength(1);
  });
});

describe('checkHalt', () => {
  it('raises halted with the failure class and the reason', () => {
    expect(checkHalt(snap())).toEqual([]);
    const [a] = checkHalt(snap({ halt: { at: minAgo(30), failures: 3, reason: 'worker isolation breach: plugin x' } }));
    expect(a).toMatchObject({ kind: 'halted', subject: 'worker' });
    expect(a!.text).toBe('Worker halted after 3 failed cards in a row (30 min ago); class isolation. Last reason: worker isolation breach: plugin x');
  });
});

describe('checkStalled', () => {
  const ready = card({ decidedAt: minAgo(31) });

  it('raises stalled for a ready card approved 30+ min ago with nothing running or finishing', () => {
    const [a] = checkStalled(snap({ readyCards: [ready] }), T);
    expect(a).toMatchObject({ kind: 'stalled', subject: 'queue' });
    expect(a!.text).toContain('1 approved card ready but none running for 30+ min (oldest c0000001');
  });

  it('is quiet for a card approved under 30 min ago', () => {
    expect(checkStalled(snap({ readyCards: [card({ decidedAt: minAgo(10) })] }), T)).toEqual([]);
  });

  it('is quiet while a card runs or one finished within the window', () => {
    expect(checkStalled(snap({ readyCards: [ready], cards: [card({ id: 'r', status: 'running', startedAt: minAgo(90) })] }), T)).toEqual([]);
    expect(checkStalled(snap({ readyCards: [ready], cards: [card({ id: 'd', status: 'done', finishedAt: minAgo(5) })] }), T)).toEqual([]);
  });

  it('is quiet while halted (halted says it) or paused for usage', () => {
    expect(checkStalled(snap({ readyCards: [ready], halt: { at: minAgo(1), failures: 3, reason: 'x' } }), T)).toEqual([]);
    expect(checkStalled(snap({ readyCards: [ready], pausedUntil: NOW + 60_000 }), T)).toEqual([]);
    expect(checkStalled(snap({ readyCards: [ready], pausedUntil: NOW - 60_000 }), T)).toHaveLength(1);
  });
});

describe('checkStuck', () => {
  it('raises stuckCard for a worker run with no activity for 45+ min, named by its card', () => {
    const c = card({ id: 'abcd0001', status: 'running', runId: 'run-1', title: 'Slow one' });
    const [a] = checkStuck(snap({ cards: [c], runningRuns: [run({ lastActivityAt: minAgo(50) })] }), T);
    expect(a).toMatchObject({ kind: 'stuckCard', subject: 'abcd0001' });
    expect(a!.text).toBe('Card abcd0001 "Slow one" has had no agent activity for 50 min (run started 60 min ago)');
  });

  it('is quiet for active runs and review runs; names the run when no card has it', () => {
    expect(checkStuck(snap({ runningRuns: [run({ lastActivityAt: minAgo(10) })] }), T)).toEqual([]);
    expect(checkStuck(snap({ runningRuns: [run({ type: 'full', lastActivityAt: minAgo(90) })] }), T)).toEqual([]);
    expect(checkStuck(snap({ runningRuns: [run({ id: 'r9', lastActivityAt: minAgo(90) })] }), T))
      .toMatchObject([{ subject: 'run:r9' }]);
  });
});

describe('checkRepeatedFailure', () => {
  const breach = (id: string, m: number): Card => card({
    id, status: 'failed', finishedAt: minAgo(m), result: `worker isolation breach: unexpected plugins: cc-plugin-verbs`,
  });

  it('raises repeatedFailure for the same failure on 2 cards within 2 h', () => {
    const [a, ...rest] = checkRepeatedFailure(snap({ cards: [breach('a1', 10), breach('a2', 100)] }), T);
    expect(rest).toEqual([]);
    expect(a!.kind).toBe('repeatedFailure');
    expect(a!.subject.startsWith('isolation:')).toBe(true);
    expect(a!.text).toContain('Same failure on 2 cards in 120 min (class isolation)');
    expect(a!.text).toContain('Cards: a1, a2');
  });

  it('is quiet for one card, different failures, or a second failure outside the window', () => {
    expect(checkRepeatedFailure(snap({ cards: [breach('a1', 10)] }), T)).toEqual([]);
    expect(checkRepeatedFailure(snap({ cards: [breach('a1', 10), card({ id: 'b', status: 'failed', finishedAt: minAgo(5), result: 'no changes' })] }), T)).toEqual([]);
    expect(checkRepeatedFailure(snap({ cards: [breach('a1', 10), breach('a2', 130)] }), T)).toEqual([]);
  });
});

describe('checkIntegration', () => {
  const stranded = (id: string, m = 60): Card => card({
    id, status: 'done', finishedAt: minAgo(m), result: 'branch hub/x pushed · checks failed: lint (1 failed) · not integrated (checks failed)',
  });

  it('raises integrationBacklog for 3 done cards not integrated', () => {
    const [a] = checkIntegration(snap({ cards: [stranded('n1'), stranded('n2'), stranded('n3')] }), T);
    expect(a).toMatchObject({ kind: 'integrationBacklog', subject: 'not-integrated' });
    expect(a!.text).toContain('3 done cards are not integrated (last 7 days): n1, n2, n3');
  });

  it('ignores integrated, merged-by-session, release and old cards', () => {
    const cards = [
      stranded('n1'), stranded('n2'), stranded('old', 8 * 24 * 60),
      card({ id: 'i', status: 'done', finishedAt: minAgo(5), result: 'branch hub/i pushed · checks passed · integrated' }),
      card({ id: 'm', status: 'done', finishedAt: minAgo(5), result: 'not integrated (checks failed); merged by session' }),
      card({ id: 'r', kind: 'release', status: 'done', finishedAt: minAgo(5), result: 'tagged v1.0.0' }),
    ];
    expect(checkIntegration(snap({ cards }), T)).toEqual([]);
  });

  it('raises integrationBacklog (ahead) when hub/integration has waited for main over 48 h', () => {
    expect(checkIntegration(snap({ integrationAhead: { commits: 4, oldestAt: minAgo(47 * 60) } }), T)).toEqual([]);
    const [a] = checkIntegration(snap({ integrationAhead: { commits: 4, oldestAt: minAgo(49 * 60) } }), T);
    expect(a).toMatchObject({ kind: 'integrationBacklog', subject: 'ahead' });
    expect(a!.text).toContain('hub/integration is 4 commits ahead of main, the oldest from 49 h ago (over 48 h)');
    expect(checkIntegration(snap({ integrationAhead: null }), T)).toEqual([]);
  });
});

describe('runChecks', () => {
  it('is empty for a healthy hub and lists every problem in a stable order', () => {
    expect(runChecks(snap())).toEqual([]);
    const all = runChecks(snap({
      serveHeartbeat: '', halt: { at: minAgo(5), failures: 3, reason: 'npm ci timed out' },
      runningRuns: [run({ lastActivityAt: minAgo(60) })],
    }));
    expect(all.map((a) => a.kind)).toEqual(['serveDown', 'halted', 'stuckCard']);
  });
});
