import { describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardStore, createNotificationStore, type Card } from '../src/approvals/cardStore.js';
import type { Exec, ExecResult } from '../src/exec.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import type { Alert } from '../src/supervisor/alerts.js';
import { checkServices, runChecks, type Snapshot } from '../src/supervisor/checks.js';
import { FIX_LEDGER_KEY, mayTry, readFixLedger, writeFixLedger } from '../src/supervisor/fixLedger.js';
import { checksUnderLoad, remediateOnce, type FixDeps } from '../src/supervisor/remediate.js';
import { configureServices, machineState, probeServices, type ServicesState } from '../src/supervisor/services.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier } from '../src/telegram/notifier.js';
import { HALT_KEY, workerHalt } from '../src/workers/halt.js';
import type { HubConfig } from '../src/types.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const NPM_TIMEOUT = 'Worker run failed: npm ci failed (timed out):';
const CHECKS_LOAD = 'branch hub/x · checks failed: backend-tests (1 failed: Test timed out in 5000ms) · not integrated (checks failed)';

type Handler = (cmd: string, args: string[], cwd: string) => Partial<ExecResult> | undefined;

/** A fake exec: records `cmd args` (git without the hub -c options) and answers through `handler` (default exit 0). */
function fakeExec(handler: Handler = () => undefined): { exec: Exec; calls: string[] } {
  const calls: string[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    const argv = cmd === 'git' ? args.slice(args.indexOf('core.fsmonitor=false') + 1) : args;
    calls.push(`${cmd} ${argv.join(' ')}`);
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...handler(cmd, argv, opts.cwd) };
  };
  return { exec, calls };
}

function setup(handler?: Handler, probe: (port: number) => Promise<boolean> = async () => true) {
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const store = createTraceStore(db, redactor);
  const cards = createCardStore(db, redactor);
  const sent: string[] = [];
  const client = { sendMessage: async (text: string) => { sent.push(text); return 1; } } as unknown as TelegramClient;
  const notifier = createNotifier(client, createNotificationStore(db), () => undefined);
  const dir = mkdtempSync(path.join(tmpdir(), 'sup-fix-'));
  const config = { dataDir: path.join(dir, 'data'), observedRepoPath: dir, observedBranch: 'main' } as HubConfig;
  const { exec, calls } = fakeExec(handler);
  const deps: FixDeps = {
    config, store, cards, exec, notifier, redact: (s) => s, probePort: probe, uid: 501, platform: 'darwin', sleep: async () => undefined,
  };
  return { db, store, cards, sent, deps, calls, dir };
}

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    nowMs: NOW, serveHeartbeat: iso(NOW), dashboard: null, halt: null, pausedUntil: null, readyCards: [],
    cards: [], runningRuns: [], integrationAhead: null, ...over,
  };
}

/** A hub card that failed (or finished) with `result`, as the snapshot sees it at `finishedAt`. */
function finished(s: ReturnType<typeof setup>, title: string, result: string, finishedAt: number, status: 'failed' | 'done' = 'failed'): Card {
  const c = s.cards.createTask({ title, detail: `do ${title}`, runner: 'hub', source: 'owner', status: 'approved', via: 'cli' });
  s.cards.markRunning(c.id, 'run', 'hub/b');
  s.cards.finish(c.id, status, result);
  return { ...(s.cards.get(c.id) as Card), finishedAt: iso(finishedAt) };
}

configureServices([{ name: 'postgres', container: 'dev_postgres', port: 5432 }, { name: 'redis', container: 'dev_redis', port: 6379 }]);

const services = (machine: ServicesState['machine'], pg: boolean, redis: boolean): ServicesState => ({
  machine,
  ports: [
    { name: 'postgres', container: 'dev_postgres', port: 5432, up: pg },
    { name: 'redis', container: 'dev_redis', port: 6379, up: redis },
  ],
});

describe('requeue infra failures', () => {
  it('requeues after 10 min as a new approved card linked to the old one, once per failed card', async () => {
    const s = setup();
    const old = finished(s, 'Fix login', NPM_TIMEOUT, NOW - 5 * MIN);
    expect(await remediateOnce(s.deps, snap({ cards: [old] }), [])).toEqual([]);

    const at = NOW + 6 * MIN;
    const r = await remediateOnce(s.deps, snap({ nowMs: at, cards: [old] }), []);
    expect(r).toMatchObject([{ kind: 'requeue', ok: true }]);
    const next = s.cards.get(r[0]!.cardId)!;
    expect(next).toMatchObject({ title: 'Retry 1/2: Fix login', status: 'approved', runner: 'hub', source: 'claude', kind: 'task' });
    expect(next.detail).toContain(`Retry 1/2 of card ${old.id} by the supervisor`);
    expect(next.detail).toContain('do Fix login');
    expect(await remediateOnce(s.deps, snap({ nowMs: at + 5 * MIN, cards: [old] }), [])).toEqual([]);
  });

  it('backs off 30 min for the second try and stops after two', async () => {
    const s = setup();
    const old = finished(s, 'Fix login', NPM_TIMEOUT, NOW - 11 * MIN);
    const r1 = await remediateOnce(s.deps, snap({ cards: [old] }), []);
    const retry1 = { ...s.cards.get(r1[0]!.cardId)!, status: 'failed' as const, result: NPM_TIMEOUT, finishedAt: iso(NOW + 20 * MIN) };
    expect(await remediateOnce(s.deps, snap({ nowMs: NOW + 45 * MIN, cards: [retry1, old] }), [])).toEqual([]);
    const r2 = await remediateOnce(s.deps, snap({ nowMs: NOW + 51 * MIN, cards: [retry1, old] }), []);
    const retry2 = s.cards.get(r2[0]!.cardId)!;
    expect(retry2.title).toBe('Retry 2/2: Fix login');
    expect(retry2.detail).toContain(`(first failed card ${old.id})`);
    const failed2 = { ...retry2, status: 'failed' as const, result: NPM_TIMEOUT, finishedAt: iso(NOW + 60 * MIN) };
    expect(await remediateOnce(s.deps, snap({ nowMs: NOW + 200 * MIN, cards: [failed2, retry1, old] }), [])).toEqual([]);
  });

  it('leaves non-infra failures, release cards and failures older than 6 h alone', async () => {
    const s = setup();
    const checks = finished(s, 'A', 'branch hub/a · checks failed: lint · not integrated (checks failed)', NOW - 20 * MIN);
    const conflict = finished(s, 'B', 'branch hub/b · checks passed · not integrated (conflict with hub/integration)', NOW - 20 * MIN, 'done');
    const ancient = finished(s, 'C', NPM_TIMEOUT, NOW - 7 * 60 * MIN);
    const release = { ...finished(s, 'D', NPM_TIMEOUT, NOW - 20 * MIN), kind: 'release' as const };
    const session = { ...finished(s, 'E', NPM_TIMEOUT, NOW - 20 * MIN), runner: 'claude' as const };
    expect(await remediateOnce(s.deps, snap({ cards: [checks, conflict, ancient, release, session] }), [])).toEqual([]);
  });

  it('requeues a card the hub interrupted', async () => {
    const s = setup();
    const c = finished(s, 'Interrupted', 'interrupted: hub stopped while the worker was running', NOW - 15 * MIN);
    expect(await remediateOnce(s.deps, snap({ cards: [c] }), [])).toMatchObject([{ kind: 'requeue' }]);
  });
});

describe('rerun a check that failed under load', () => {
  it('recognises checks that timed out', () => {
    expect(checksUnderLoad(CHECKS_LOAD)).toBe(true);
    expect(checksUnderLoad('branch hub/x · checks failed: lint · not integrated (checks failed)')).toBe(false);
    expect(checksUnderLoad(NPM_TIMEOUT)).toBe(false);
  });

  it('reruns once, and not again when the rerun fails the same way', async () => {
    const s = setup();
    const c = finished(s, 'Add tests', CHECKS_LOAD, NOW - 11 * MIN, 'done');
    const r = await remediateOnce(s.deps, snap({ cards: [c] }), []);
    expect(r).toMatchObject([{ kind: 'rerun', ok: true }]);
    const rerun = s.cards.get(r[0]!.cardId)!;
    expect(rerun.title).toBe('Rerun: Add tests');
    const again = { ...rerun, status: 'done' as const, result: CHECKS_LOAD, finishedAt: iso(NOW + 30 * MIN) };
    expect(await remediateOnce(s.deps, snap({ nowMs: NOW + 60 * MIN, cards: [again, c] }), [])).toEqual([]);
  });
});

describe('resume an infra halt', () => {
  const halt = (failures: number) => ({ at: iso(NOW - MIN), failures, reason: NPM_TIMEOUT });

  it('clears a halt whose failed cards are all infra, as a supervisor card, once per halt', async () => {
    const s = setup();
    const cards = [1, 2, 3].map((i) => finished(s, `C${i}`, i === 2 ? 'interrupted: hub stopped' : NPM_TIMEOUT, NOW - (i + 1) * MIN));
    s.store.setState(HALT_KEY, JSON.stringify(halt(3)));
    const r = await remediateOnce(s.deps, snap({ halt: halt(3), cards }), []);
    const resume = r.find((a) => a.kind === 'resume')!;
    expect(resume.ok).toBe(true);
    expect(workerHalt(s.store)).toBeNull();
    const card = s.cards.get(resume.cardId)!;
    expect(card).toMatchObject({ title: 'Supervisor: resume the halted worker', status: 'done', runner: 'claude', source: 'claude' });
    expect(s.cards.notes(card.id).map((n) => n.text)).toEqual(['halt cleared; the queue takes the next approved card on its next check']);

    s.store.setState(HALT_KEY, JSON.stringify(halt(3)));
    const again = await remediateOnce(s.deps, snap({ nowMs: NOW + 5 * MIN, halt: halt(3), cards }), []);
    expect(again.filter((a) => a.kind === 'resume')).toEqual([]);
    expect(workerHalt(s.store)).not.toBeNull();
  });

  it('keeps a halt when one failure is not infra or the failed cards cannot be found', async () => {
    const s = setup();
    const cards = [
      finished(s, 'A', NPM_TIMEOUT, NOW - 2 * MIN),
      finished(s, 'B', 'worker isolation breach: plugin x', NOW - 3 * MIN),
      finished(s, 'C', NPM_TIMEOUT, NOW - 4 * MIN),
    ];
    s.store.setState(HALT_KEY, JSON.stringify(halt(3)));
    const r = await remediateOnce(s.deps, snap({ halt: halt(3), cards }), []);
    expect(r.filter((a) => a.kind === 'resume')).toEqual([]);
    const r2 = await remediateOnce(s.deps, snap({ halt: halt(3), cards: [cards[0]!] }), []);
    expect(r2.filter((a) => a.kind === 'resume')).toEqual([]);
    expect(workerHalt(s.store)).not.toBeNull();
  });
});

describe('restart serve', () => {
  const down: Alert[] = [{ kind: 'serveDown', subject: 'serve', text: 'hub serve heartbeat is stale (last beat 12 min ago)' }];

  it('kickstarts serve when its heartbeat is stale: at most 2 an hour, 10 min apart', async () => {
    const s = setup();
    const run = (min: number) => remediateOnce(s.deps, snap({ nowMs: NOW + min * MIN }), down);
    const r = await run(0);
    expect(r).toMatchObject([{ kind: 'kickstart', ok: true }]);
    expect(s.calls).toContain('launchctl kickstart -k gui/501/com.development-hub');
    expect(s.cards.get(r[0]!.cardId)).toMatchObject({ title: 'Supervisor: restart hub serve', status: 'done' });
    expect(await run(5)).toEqual([]);
    expect(await run(11)).toMatchObject([{ kind: 'kickstart' }]);
    expect(await run(25)).toEqual([]);
    expect(await run(61)).toMatchObject([{ kind: 'kickstart' }]);
    expect(s.calls.filter((c) => c.startsWith('launchctl'))).toHaveLength(3);
  });

  it('does nothing for a dashboard that is down, or a healthy serve', async () => {
    const s = setup();
    expect(await remediateOnce(s.deps, snap(), [{ kind: 'serveDown', subject: 'dashboard', text: 'x' }])).toEqual([]);
    expect(s.calls.filter((c) => c.startsWith('launchctl'))).toEqual([]);
  });

  it('fails the card and alerts the owner when launchctl fails', async () => {
    const s = setup((cmd) => (cmd === 'launchctl' ? { code: 113, stderr: 'Could not find service' } : undefined));
    const r = await remediateOnce(s.deps, snap(), down);
    expect(r).toMatchObject([{ kind: 'kickstart', ok: false }]);
    const card = s.cards.get(r[0]!.cardId)!;
    expect(card.status).toBe('failed');
    expect(card.result).toContain('Could not find service');
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatch(/^Hub fix failed · Supervisor: restart hub serve\nlaunchctl kickstart failed: exit 113/);
    expect(s.sent[0]).toContain(`Card ${card.id}`);
  });
});

describe('podman services', () => {
  it('tier 0: one servicesDown alert per port that does not answer', () => {
    expect(checkServices(snap({ services: services('running', true, true) }))).toEqual([]);
    expect(checkServices(snap())).toEqual([]);
    const alerts = runChecks(snap({ services: services('stopped', false, true) }));
    expect(alerts).toEqual([{
      kind: 'servicesDown', subject: 'postgres',
      text: 'postgres is not answering on port 5432 (container dev_postgres, podman VM stopped): checks and the review sweep fail until it is back',
    }]);
  });

  it('reads the VM state from podman machine inspect, and probes both ports', async () => {
    const { exec } = fakeExec(() => ({ stdout: JSON.stringify([{ Name: 'podman-machine-default', State: 'running' }]) }));
    expect(await machineState(exec)).toBe('running');
    expect(await machineState(fakeExec(() => ({ stdout: '[{"State":"stopped"}]' })).exec)).toBe('stopped');
    expect(await machineState(fakeExec(() => ({ code: 125, stderr: 'no machine' })).exec)).toBe('unknown');
    expect(await machineState(fakeExec(() => ({ stdout: 'not json' })).exec)).toBe('unknown');
    const sv = await probeServices(exec, async (port) => port === 6379);
    expect(sv.ports.map((p) => [p.name, p.up])).toEqual([['postgres', false], ['redis', true]]);
  });

  it('starts the VM, then the containers, and waits for the ports', async () => {
    let started = 0;
    const s = setup((cmd, args) => { if (cmd === 'podman' && args[0] === 'start') started += 1; return undefined; },
      async () => started > 0);
    const r = await remediateOnce(s.deps, snap({ services: services('stopped', false, false) }), []);
    expect(r).toMatchObject([{ kind: 'podman', ok: true, text: 'back: postgres (5432), redis (6379)' }]);
    expect(s.calls).toEqual(expect.arrayContaining([
      'podman machine start podman-machine-default', 'podman start dev_postgres dev_redis',
    ]));
    expect(s.calls.indexOf('podman machine start podman-machine-default'))
      .toBeLessThan(s.calls.indexOf('podman start dev_postgres dev_redis'));
    const card = s.cards.get(r[0]!.cardId)!;
    expect(card).toMatchObject({ title: 'Supervisor: restart podman services', status: 'done' });
    expect(s.cards.notes(card.id).map((n) => n.text)).toEqual([
      'podman machine start podman-machine-default: ok', 'podman start: ok',
    ]);
  });

  it('skips the VM start when it runs, and tries at most twice an hour', async () => {
    const s = setup(undefined, async () => true);
    const sv = services('running', true, false);
    const run = (min: number) => remediateOnce(s.deps, snap({ nowMs: NOW + min * MIN, services: sv }), []);
    expect(await run(0)).toMatchObject([{ kind: 'podman', ok: true }]);
    expect(s.calls).not.toContain('podman machine start podman-machine-default');
    expect(await run(5)).toMatchObject([{ kind: 'podman' }]);
    expect(await run(10)).toEqual([]);
    expect(await run(61)).toMatchObject([{ kind: 'podman' }]);
  });

  it('fails the card and alerts when podman cannot start them or the ports stay down', async () => {
    const s = setup((cmd, args) => (cmd === 'podman' && args[0] === 'machine' ? { code: 125, stderr: 'VM failed to boot' } : undefined),
      async () => false);
    const r = await remediateOnce(s.deps, snap({ services: services('stopped', false, false) }), []);
    expect(r).toMatchObject([{ kind: 'podman', ok: false, text: 'podman machine start failed: exit 125: VM failed to boot' }]);
    expect(s.sent[0]).toMatch(/^Hub fix failed · Supervisor: restart podman services/);

    const s2 = setup(undefined, async () => false);
    const r2 = await remediateOnce(s2.deps, snap({ services: services('running', false, true) }), []);
    expect(r2).toMatchObject([{ kind: 'podman', ok: false, text: 'started, but still not answering: postgres (5432)' }]);
    expect(s2.sent).toHaveLength(1);
  });
});

describe('prewarm the dependency cache', () => {
  it('builds the cache when main has a lockfile with no entry, then leaves it alone', async () => {
    const s = setup((cmd, args, cwd) => {
      if (cmd === 'git' && args[0] === 'show') {
        return args[1] === 'origin/main:frontend/package-lock.json' ? { stdout: '{"lockfileVersion":3}\n' }
          : args[1] === 'origin/main:frontend/package.json' ? { stdout: '{"name":"f"}\n' }
            : { code: 128, stderr: 'fatal: path does not exist' };
      }
      if (cmd === 'npm') mkdirSync(path.join(cwd, 'node_modules', 'pkg'), { recursive: true });
      if (cmd === 'cp') cpSync(args[1]!, args[2]!, { recursive: true });
      return undefined;
    });
    const r = await remediateOnce(s.deps, snap(), []);
    expect(r).toMatchObject([{ kind: 'prewarm', ok: true, text: 'cached: frontend' }]);
    expect(s.calls.filter((c) => c.startsWith('npm'))).toEqual(['npm ci']);
    expect(readdirSync(path.join(s.deps.config.dataDir, 'depcache')).some((d) => d.startsWith('frontend-'))).toBe(true);
    expect(existsSync(path.join(s.deps.config.dataDir, 'depcache-prewarm'))).toBe(false);
    expect(s.cards.get(r[0]!.cardId)).toMatchObject({ title: 'Supervisor: prewarm the dependency cache', status: 'done' });

    expect(await remediateOnce(s.deps, snap({ nowMs: NOW + 5 * MIN }), [])).toEqual([]);
    expect(s.calls.filter((c) => c.startsWith('npm'))).toHaveLength(1);
  });

  it('does nothing when main has no lockfile', async () => {
    const s = setup((cmd) => (cmd === 'git' ? { code: 128, stderr: 'fatal' } : undefined));
    expect(await remediateOnce(s.deps, snap(), [])).toEqual([]);
  });
});

describe('fix ledger', () => {
  it('reads an unreadable record as empty and drops tries older than a day', () => {
    const s = setup();
    s.store.setState(FIX_LEDGER_KEY, '{nope');
    expect(readFixLedger(s.store)).toEqual({ tries: {}, requeued: {}, chain: {}, resumed: [] });
    writeFixLedger(s.store, { tries: { kickstart: [iso(NOW - 25 * 60 * MIN), iso(NOW - MIN)] }, requeued: { a: 'b' }, chain: {}, resumed: [] }, NOW);
    const l = readFixLedger(s.store);
    expect(l.tries.kickstart).toEqual([iso(NOW - MIN)]);
    expect(mayTry(l, 'kickstart', NOW, { max: 2, windowMin: 60 })).toBe(true);
    expect(mayTry(l, 'kickstart', NOW, { max: 1, windowMin: 60 })).toBe(false);
    expect(mayTry(l, 'kickstart', NOW, { max: 2, windowMin: 60, gapMin: 10 })).toBe(false);
  });

  it('one failing step does not stop the others', async () => {
    const s = setup();
    const old = finished(s, 'Fix login', NPM_TIMEOUT, NOW - 11 * MIN);
    const deps = { ...s.deps, cards: { ...s.deps.cards, addNote: () => { throw new Error('db locked'); } } };
    const r = await remediateOnce(deps, snap({ cards: [old] }), [{ kind: 'serveDown', subject: 'serve', text: 'x' }]);
    expect(r.map((a) => [a.kind, a.ok])).toEqual([['kickstart', false], ['requeue', true]]);
  });
});
