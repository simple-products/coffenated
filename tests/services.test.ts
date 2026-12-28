import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { INTERRUPTED_RESULT, type Card } from '../src/approvals/cardStore.js';
import { bootstrap } from '../src/bootstrap.js';
import { serveAlive } from '../src/serveLink.js';
import {
  afterReviewSafe, announceOpen, INTERRUPTED_RUN_SUMMARY, reapOrphanedRuns, recoverInterrupted, runningReview, startHubServices,
  type Telegram,
} from '../src/cli/services.js';
import type { Exec } from '../src/exec.js';
import type { ProcessOwner } from '../src/processOwner.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { acquireRunLock } from '../src/runLock.js';
import type { ReviewOutcome } from '../src/reporter/run.js';
import type { Notifier } from '../src/telegram/notifier.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet = (): void => undefined;

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'svc-'));
  mkdirSync(path.join(root, 'repo'));
  const configPath = path.join(root, 'hub.config.json');
  writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', observedRemote: 'https://example.com/app.git', dataDir: 'data', secretEnvFiles: [] }));
  const boot = bootstrap(configPath, { env: {} });
  const runId = boot.store.createRun('full', 't');
  boot.review.upsertFinding({ runId, moduleId: 'billing', severity: 'high', title: 't', detail: 'd', agent: 'security', fingerprint: 'q' });
  const card = boot.cards.createForFinding(boot.review.openFindings()[0]!)!;
  const notifier = {
    cardOpened: vi.fn(async () => undefined), workerResult: vi.fn(async () => undefined),
    runFailed: vi.fn(async () => undefined), paused: vi.fn(async () => undefined),
    dailySummary: vi.fn(async () => undefined),
    supervisorAlert: vi.fn(async () => undefined), supervisorResolved: vi.fn(async () => undefined),
    supervisorFixFailed: vi.fn(async () => undefined),
    supervisorAi: vi.fn(async () => undefined),
  } satisfies Notifier;
  const tg: Telegram = { client: null, chatId: null, notifier };
  return { boot, card, tg, notifier };
}

describe('afterReviewSafe release logging', () => {
  const outcome: ReviewOutcome = { runId: 'r', status: 'ok', summary: 's' };
  const gitOut = (a: string[]): string => {
    const sub = a[4];
    if (sub === 'for-each-ref') return '';
    return sub === 'log' ? `${'1'.repeat(40)}\x1ffeat: a\x1f\x1e` : `${'b'.repeat(40)}\n`;
  };

  it('logs a failed proposal as "release proposal failed" and a created one as "release proposed"', async () => {
    const s = setup();
    const logs: string[] = [];
    const boom: Exec = async () => { throw new Error('git exploded'); };
    await afterReviewSafe({ ...boot(s), exec: boom }, outcome, (l) => logs.push(l));
    expect(logs).toEqual(['release proposal failed: git exploded']);

    logs.length = 0;
    const fine: Exec = async (_c, a) => ({ code: 0, stdout: gitOut(a), stderr: '', timedOut: false });
    await afterReviewSafe({ ...boot(s), exec: fine }, outcome, (l) => logs.push(l));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^release proposed: card \w+ \(Release v0\.1\.0\)$/);
  });

  function boot(s: ReturnType<typeof setup>) {
    return { ...s.boot, now: () => Date.now(), notifier: s.notifier };
  }
});

describe('startHubServices', () => {
  it('a review resolving during stop never starts an approved card', async () => {
    const { boot, card, tg } = setup();
    let release: (o: ReviewOutcome) => void = quiet;
    const runReview = vi.fn(() => new Promise<ReviewOutcome>((r) => { release = r; }));
    const runCard = vi.fn(async (_d: unknown, c: Card) => c);
    const now = (): number => new Date(2026, 5, 10, 10).getTime();
    const services = startHubServices(boot, now, tg, quiet, { runReview, runCard, tickMs: 1000 });
    await sleep(10);
    expect(runReview).toHaveBeenCalledTimes(1);
    boot.cards.decide(card.id, 'approve', 'dashboard'); // approved, but nobody kicked yet
    const stopping = services.stop();
    services.kick(); // a late dashboard approval
    release({ runId: 'r', status: 'ok', summary: 's' }); // → onReviewDone → kick
    await stopping;
    await sleep(10);
    expect(runCard).not.toHaveBeenCalled();
    expect(boot.cards.get(card.id)?.status).toBe('approved');
    boot.store.close();
  });

  it('recovers cards left running: failed, run row failed, workerResult sent', () => {
    const { boot, card, notifier } = setup();
    boot.cards.decide(card.id, 'approve', 'dashboard');
    const runId = boot.store.createRun('worker', `card ${card.id}`);
    boot.cards.markRunning(card.id, runId, 'hub/x');
    const out = recoverInterrupted(boot, notifier, quiet);
    expect(out.map((c) => c.id)).toEqual([card.id]);
    expect(boot.cards.get(card.id)).toMatchObject({ status: 'failed', result: INTERRUPTED_RESULT });
    expect(boot.ops.listRuns(10, 0).runs.find((r) => r.id === runId)?.status).toBe('failed');
    expect(notifier.workerResult).toHaveBeenCalledWith(expect.objectContaining({ id: card.id, status: 'failed' }));
    // The lock was released right after recovery.
    expect(acquireRunLock(boot.config.dataDir)?.release()).toBeUndefined();
    boot.store.close();
  });

  it('skips recovery while the run lock is held (a `hub card approve` running elsewhere)', () => {
    const { boot, card, notifier } = setup();
    boot.cards.decide(card.id, 'approve', 'dashboard');
    boot.cards.markRunning(card.id, boot.store.createRun('worker', `card ${card.id}`), 'hub/x');
    const logs: string[] = [];
    const lock = acquireRunLock(boot.config.dataDir)!;
    try {
      expect(recoverInterrupted(boot, notifier, (l) => logs.push(l))).toEqual([]);
    } finally {
      lock.release();
    }
    expect(boot.cards.get(card.id)?.status).toBe('running');
    expect(notifier.workerResult).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes('run lock'))).toBe(true);
    boot.store.close();
  });
});

describe('runningReview', () => {
  it('ignores worker runs (reviews run beside them) and names a running review run', () => {
    const { boot } = setup();
    for (const r of boot.ops.runningRuns()) boot.store.finishRun(r.id, 'ok', 'done');
    boot.store.createRun('worker', 'card c1');
    expect(runningReview(boot)).toBeNull();
    const id = boot.store.createRun('light', 'schedule light');
    expect(runningReview(boot)).toMatch(new RegExp(`^light review run ${id} \\(schedule light\\) since .+ is still running$`));
    boot.store.close();
  });
});

describe('startReview', () => {
  it('starts a dashboard review through the scheduler, and is busy while it runs', async () => {
    const { boot, tg } = setup();
    let release: (o: ReviewOutcome) => void = quiet;
    const runReview = vi.fn(() => new Promise<ReviewOutcome>((r) => { release = r; }));
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime(); // nothing scheduled at 09:30
    const services = startHubServices(boot, now, tg, quiet, { runReview, tickMs: 1000 });
    expect(services.startReview('full')).toEqual({ status: 'started' });
    expect(services.startReview('light')).toMatchObject({ status: 'busy', reason: expect.stringContaining('full review (dashboard full)') });
    await sleep(10);
    expect(runReview).toHaveBeenCalledWith(expect.anything(), 'full', 'dashboard full', { force: true });
    release({ runId: 'r', status: 'ok', summary: 's' });
    await services.stop();
    boot.store.close();
  });
});

describe('serve link', () => {
  it('beats while hub serve runs and clears the heartbeat on stop', async () => {
    const { boot, tg } = setup();
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime();
    const services = startHubServices(boot, now, tg, quiet, { runReview: vi.fn(), tickMs: 1000 });
    expect(serveAlive(boot.store, Date.now())).toBe(true);
    await services.stop();
    expect(serveAlive(boot.store, Date.now())).toBe(false);
    boot.store.close();
  });
});

describe('cardsOpened', () => {
  it('sends each card a dashboard decision opened to Telegram; a failed send is logged, not thrown', async () => {
    const { boot, card, tg, notifier } = setup();
    notifier.cardOpened.mockRejectedValueOnce(new Error('telegram down'));
    const logs: string[] = [];
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime();
    const services = startHubServices(boot, now, tg, (l) => logs.push(l), { runReview: vi.fn(), tickMs: 1000 });
    services.cardsOpened([card]);
    await sleep(10);
    expect(notifier.cardOpened).toHaveBeenCalledWith(expect.objectContaining({ id: card.id }));
    expect(logs).toContain(`card ${card.id}: opened notice failed: telegram down`);
    await services.stop();
    boot.store.close();
  });
});

describe('reapOrphanedRuns', () => {
  const DEAD: ProcessOwner = { pid: 4_000_001, startedAt: '2026-11-09T08:00:00.000Z' };
  /** A store on the same database whose rows name DEAD as their owner (a stopped `hub card approve`). */
  function foreign(boot: ReturnType<typeof setup>['boot']) {
    return createTraceStore(openDatabase(path.join(boot.config.dataDir, 'hub.db')), boot.redactor, DEAD);
  }
  const deadOnly = (o: ProcessOwner): boolean => o.pid !== DEAD.pid;

  it('fails a run, its invocation and its running card once the owner process is gone; leaves live ones', () => {
    const { boot, card, notifier } = setup();
    boot.cards.decide(card.id, 'approve', 'cli');
    const other = foreign(boot);
    const ghost = other.createRun('worker', `card ${card.id}`);
    const msg = other.addMessage({ runId: ghost, fromAgent: 'hub', toAgent: 'fixer', body: 'go', parentId: null });
    other.createInvocation({ runId: ghost, role: 'fixer', requestMessageId: msg, systemPrompt: 's' });
    boot.cards.markRunning(card.id, ghost, 'hub/x');
    const mine = boot.store.createRun('full', 'live review');
    const logs: string[] = [];
    // A lock held elsewhere does not matter: only dead owners are touched.
    const lock = acquireRunLock(boot.config.dataDir)!;
    try {
      expect(reapOrphanedRuns(boot, notifier, (l) => logs.push(l), deadOnly)).toEqual([ghost]);
    } finally {
      lock.release();
    }
    const runs = boot.ops.listRuns(10, 0).runs;
    expect(runs.find((r) => r.id === ghost)).toMatchObject({ status: 'failed' });
    expect(runs.find((r) => r.id === mine)?.status).toBe('running');
    expect(boot.cards.get(card.id)).toMatchObject({ status: 'failed', result: INTERRUPTED_RESULT });
    expect(boot.cards.get(card.id)?.finishedAt).not.toBeNull();
    const db = openDatabase(path.join(boot.config.dataDir, 'hub.db'));
    expect(db.prepare('SELECT status, result_text FROM invocations WHERE run_id = ?').all(ghost))
      .toEqual([{ status: 'error', result_text: INTERRUPTED_RUN_SUMMARY }]);
    db.close();
    expect(notifier.workerResult).toHaveBeenCalledWith(expect.objectContaining({ id: card.id, status: 'failed' }));
    expect(logs.some((l) => l.includes(ghost))).toBe(true);
    // Idempotent: nothing left to fail.
    expect(reapOrphanedRuns(boot, notifier, quiet, deadOnly)).toEqual([]);
    other.close();
    boot.store.close();
  });

  it('runs on every hub serve tick, so a ghost run is failed without a restart', async () => {
    const { boot, tg } = setup();
    const now = (): number => new Date(2026, 5, 10, 9, 30).getTime();
    const services = startHubServices(boot, now, tg, quiet, {
      runReview: vi.fn(), tickMs: 1000, linkPollMs: 20, ownerAlive: deadOnly,
    });
    const other = foreign(boot);
    const ghost = other.createRun('full', 'cli full'); // started after serve's startup recovery
    expect(boot.ops.runningRuns().map((r) => r.id)).toContain(ghost);
    await sleep(80);
    expect(boot.ops.runningRuns().map((r) => r.id)).not.toContain(ghost);
    expect(boot.ops.listRuns(10, 0).runs.find((r) => r.id === ghost)?.summary).toBe(INTERRUPTED_RUN_SUMMARY);
    await services.stop();
    other.close();
    boot.store.close();
  });
});

describe('recoverInterrupted: runs without a card', () => {
  it('fails review runs a crash left running, while the lock is free', () => {
    const { boot, notifier } = setup();
    const orphan = boot.store.createRun('full', 'schedule full');
    const logs: string[] = [];
    recoverInterrupted(boot, notifier, (l) => logs.push(l));
    const row = boot.ops.listRuns(10, 0).runs.find((r) => r.id === orphan);
    expect(row?.status).toBe('failed');
    expect(boot.ops.runningRuns()).toEqual([]);
    expect(logs.some((l) => l.includes(orphan))).toBe(true);
    boot.store.close();
  });

  it('leaves running runs alone while another process holds the lock', () => {
    const { boot, notifier } = setup();
    const live = boot.store.createRun('full', 'cli run');
    const lock = acquireRunLock(boot.config.dataDir)!;
    try {
      recoverInterrupted(boot, notifier, quiet);
    } finally {
      lock.release();
    }
    expect(boot.ops.runningRuns().map((r) => r.id)).toContain(live);
    boot.store.close();
  });

  it('spares a smoke run started in the last 10 minutes (smoke takes no run lock)', () => {
    const { boot, notifier } = setup();
    const smoke = boot.store.createRun('smoke', 'cli smoke');
    recoverInterrupted(boot, notifier, quiet);
    expect(boot.ops.runningRuns().map((r) => r.id)).toEqual([smoke]);
    boot.store.close();
  });
});

describe('announceOpen', () => {
  it('sends every open card, including ones another process opened (hub task propose), and only open ones', () => {
    const { boot, card, tg, notifier } = setup();
    const task = boot.cards.createTask({ title: 'owner decision', detail: 'd', runner: 'claude', source: 'claude', moduleId: 'project', status: 'open' });
    announceOpen(boot, tg, quiet);
    const sent = notifier.cardOpened.mock.calls.map((c) => (c as unknown as [Card])[0].id).sort();
    expect(sent).toEqual([card.id, task.id].sort());
  });

  it('sends each card to Telegram once across ticks (the notification claim dedups)', async () => {
    const { boot, card } = setup();
    const sendMessage = vi.fn(async () => 1);
    const { createNotifier } = await import('../src/telegram/notifier.js');
    const notifier = createNotifier({ sendMessage } as unknown as NonNullable<Telegram['client']>, boot.notes, quiet);
    const tg: Telegram = { client: null, chatId: null, notifier };
    announceOpen(boot, tg, quiet);
    announceOpen(boot, tg, quiet);
    await new Promise((r) => setTimeout(r, 10));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String((sendMessage.mock.calls[0] as unknown[])[0])).toContain(card.title);
  });
});
