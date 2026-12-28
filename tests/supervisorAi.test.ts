import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardStore, createNotificationStore, type Card } from '../src/approvals/cardStore.js';
import { loadConfig } from '../src/config.js';
import type { Exec, ExecResult } from '../src/exec.js';
import { createRedactor } from '../src/redact.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import { AI_LEDGER_KEY, readAiLedger, writeAiLedger, type PendingShip } from '../src/supervisor/aiLedger.js';
import { aiEvidence, aiPass, incidentOf, type AiPassDeps } from '../src/supervisor/aiPass.js';
import { aiPrompt } from '../src/supervisor/aiRun.js';
import { localOrigin } from '../src/supervisor/aiShip.js';
import type { AlertKind, OpenAlert } from '../src/supervisor/alerts.js';
import type { Snapshot } from '../src/supervisor/checks.js';
import { DEFAULT_SUPERVISOR_AI, DEFAULT_SUPERVISOR_THRESHOLDS, type SupervisorAi } from '../src/supervisor/thresholds.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier } from '../src/telegram/notifier.js';
import type { HubConfig } from '../src/types.js';
import { HALT_KEY, workerHalt } from '../src/workers/halt.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-02T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const BREACH = 'worker isolation breach: plugins loaded: cc-plugin-newverb';

type Handler = (cmd: string, args: string[]) => Partial<ExecResult> | undefined;

function setup(ai: Partial<SupervisorAi> = {}, handler: Handler = () => undefined) {
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const store = createTraceStore(db, redactor);
  const cards = createCardStore(db, redactor);
  const sent: string[] = [];
  const client = { sendMessage: async (text: string) => { sent.push(text); return 1; } } as unknown as TelegramClient;
  const notifier = createNotifier(client, createNotificationStore(db), () => undefined);
  const dir = mkdtempSync(path.join(tmpdir(), 'sup-ai-'));
  mkdirSync(path.join(dir, 'observed', '.git'), { recursive: true });
  writeFileSync(path.join(dir, 'observed', '.git', 'hub-observed'), 'x');
  const config = {
    dataDir: path.join(dir, 'data'), observedRepoPath: path.join(dir, 'observed'), observedBranch: 'main',
    supervisor: { ...DEFAULT_SUPERVISOR_THRESHOLDS, ai: { ...DEFAULT_SUPERVISOR_AI, enabled: true, ...ai } },
  } as HubConfig;
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const argv = cmd === 'git' ? args.slice(args.indexOf('core.fsmonitor=false') + 1) : args;
    calls.push(`${cmd} ${argv.join(' ')}`);
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...handler(cmd, argv) };
  };
  const spawned: string[] = [];
  const deps: AiPassDeps = {
    config, store, cards, exec, notifier, redact: (s) => s, uid: 501, platform: 'darwin', spawnRun: (id) => { spawned.push(id); },
  };
  return { store, cards, sent, deps, calls, spawned, dir };
}

const alert = (kind: AlertKind, since: number, subject = 'worker'): OpenAlert =>
  ({ kind, subject, text: `${kind} text`, since: iso(since) });

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    nowMs: NOW, serveHeartbeat: iso(NOW), dashboard: null, halt: null, pausedUntil: null, readyCards: [],
    cards: [], runningRuns: [], integrationAhead: null, ...over,
  };
}

function failedCard(s: ReturnType<typeof setup>, title: string, result: string): Card {
  const c = s.cards.createTask({ title, detail: 'd', runner: 'hub', source: 'owner', status: 'approved', via: 'cli' });
  s.cards.markRunning(c.id, 'run', 'hub/b');
  s.cards.finish(c.id, 'failed', result);
  return s.cards.get(c.id) as Card;
}

describe('tier 2: starting an AI supervisor run', () => {
  it('starts one detached run for an alert open 20 min, as a running supervisor card holding the evidence', async () => {
    const s = setup();
    const bad = failedCard(s, 'Fix login', BREACH);
    const a = alert('halted', NOW - 19 * MIN);
    const halt = { at: iso(NOW - 19 * MIN), failures: 3, reason: BREACH };
    expect(await aiPass(s.deps, snap({ cards: [bad], halt }), [a])).toEqual([]);

    const r = await aiPass(s.deps, snap({ nowMs: NOW + MIN, cards: [bad], halt }), [a]);
    expect(r).toMatchObject([{ kind: 'start', ok: true, text: 'for halted (worker)' }]);
    expect(s.spawned).toEqual([r[0]!.cardId]);
    const card = s.cards.get(r[0]!.cardId)!;
    expect(card).toMatchObject({ title: 'Supervisor AI: halted (worker)', status: 'running', runner: 'claude', source: 'claude' });
    expect(card.detail).toContain('halted text');
    expect(card.detail).toContain(`Worker halt at ${halt.at} after 3 failed cards: ${BREACH}`);
    expect(card.detail).toContain(`- ${bad.id} · Fix login`);
    expect(s.cards.notes(card.id)[0]?.text).toContain('token budget 1000000');
    expect(readAiLedger(s.store).runs).toEqual([
      { cardId: card.id, incident: incidentOf(a), startedAt: iso(NOW + MIN), finishedAt: null, outcome: null },
    ]);
    expect(aiPrompt(card)).toContain(card.detail);
  });

  it('does nothing while tier 2 is off (the default)', async () => {
    const s = setup({ enabled: false });
    expect(await aiPass(s.deps, snap(), [alert('halted', NOW - 60 * MIN)])).toEqual([]);
    expect(s.spawned).toEqual([]);
  });

  it('ignores alerts a code fix cannot help with (services, serve, integration backlog)', async () => {
    const s = setup();
    const open = (['servicesDown', 'serveDown', 'integrationBacklog'] as const).map((k) => alert(k, NOW - 60 * MIN));
    expect(await aiPass(s.deps, snap(), open)).toEqual([]);
  });

  it('runs one at a time, once per incident, and at most perDay a day', async () => {
    const s = setup({ perDay: 2 });
    const a1 = alert('halted', NOW - 60 * MIN);
    const a2 = alert('repeatedFailure', NOW - 50 * MIN, 'sig');
    const r1 = await aiPass(s.deps, snap(), [a1, a2]);
    expect(r1).toMatchObject([{ kind: 'start' }]);
    expect(s.cards.get(r1[0]!.cardId)?.title).toBe('Supervisor AI: halted (worker)');
    // The first is still running: no second run.
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 5 * MIN }), [a1, a2])).toEqual([]);

    const l = readAiLedger(s.store);
    l.runs[0]!.finishedAt = iso(NOW + 6 * MIN);
    l.runs[0]!.outcome = 'no-fix';
    writeAiLedger(s.store, l);
    // The same incident never gets a second run; the next one does.
    const r2 = await aiPass(s.deps, snap({ nowMs: NOW + 10 * MIN }), [a1, a2]);
    expect(s.cards.get(r2[0]!.cardId)?.title).toBe('Supervisor AI: repeatedFailure (sig)');
    const l2 = readAiLedger(s.store);
    l2.runs[1]!.finishedAt = iso(NOW + 15 * MIN);
    writeAiLedger(s.store, l2);
    // perDay 2: a third incident waits for the day to pass.
    const a3 = alert('stalled', NOW - 30 * MIN, 'queue');
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 20 * MIN }), [a3])).toEqual([]);
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 24 * 60 * MIN + MIN }), [a3])).toMatchObject([{ kind: 'start' }]);
  });

  it('fails the card and tells the owner when the run cannot be spawned', async () => {
    const s = setup();
    s.deps.spawnRun = () => { throw new Error('spawn ENOENT'); };
    const r = await aiPass(s.deps, snap(), [alert('halted', NOW - 30 * MIN)]);
    expect(r).toMatchObject([{ kind: 'start', ok: false, text: 'AI supervisor run could not start: spawn ENOENT' }]);
    expect(s.cards.get(r[0]!.cardId)?.status).toBe('failed');
    expect(readAiLedger(s.store).runs[0]?.outcome).toBe('failed');
    expect(s.sent[0]).toMatch(/^Hub AI fix failed · Supervisor AI: halted \(worker\)/);
  });
});

describe('tier 2: crashed runs', () => {
  it('a run not finished 30 min past its time limit is failed, which frees the slot', async () => {
    const s = setup({ timeoutMs: 60 * MIN });
    const a = alert('halted', NOW - 30 * MIN);
    const r = await aiPass(s.deps, snap(), [a]);
    const id = r[0]!.cardId;
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 89 * MIN }), [])).toEqual([]);
    const b = alert('stuckCard', NOW, 'abc');
    const out = await aiPass(s.deps, snap({ nowMs: NOW + 91 * MIN }), [b]);
    expect(out.map((x) => x.kind)).toEqual(['crashed', 'start']);
    expect(s.cards.get(id)).toMatchObject({ status: 'failed' });
    expect(s.cards.get(id)?.result).toContain('did not finish');
    expect(readAiLedger(s.store).runs[0]).toMatchObject({ outcome: 'crashed', finishedAt: iso(NOW + 91 * MIN) });
    expect(s.calls.some((c) => c.includes('worktree remove --force'))).toBe(true);
  });
});

describe('tier 2: shipping at a boundary', () => {
  function ready(s: ReturnType<typeof setup>): { card: Card; ship: PendingShip } {
    const card = s.cards.createTask({ title: 'Supervisor AI: halted (worker)', detail: 'e', runner: 'claude', source: 'claude', status: 'running' });
    const ship: PendingShip = {
      cardId: card.id, branch: `hub/${card.id}-supervisor-ai`, dir: path.join(s.deps.config.dataDir, 'worktrees', card.id),
      gitDir: path.join(s.deps.config.observedRepoPath, '.git', 'worktrees', card.id), sha: 'a'.repeat(40),
      readyAt: iso(NOW), heldAt: null, heldByUs: false,
    };
    writeAiLedger(s.store, { runs: [{ cardId: card.id, incident: 'x', startedAt: iso(NOW - 30 * MIN), finishedAt: iso(NOW), outcome: 'ready' }], ship });
    return { card, ship };
  }

  it('holds the queue first (its own halt), waits while a hub card runs, and starts no new run meanwhile', async () => {
    const s = setup({}, (cmd, args) => (args[0] === 'remote' ? { stdout: 'https://dev.azure.com/org/repo\n' } : undefined));
    const { card } = ready(s);
    const running = { ...failedCard(s, 'Busy', ''), status: 'running' as const };
    const r1 = await aiPass(s.deps, snap({ cards: [running] }), [alert('halted', NOW - 60 * MIN)]);
    expect(r1).toMatchObject([{ kind: 'hold', text: `waiting for ${running.id} to finish` }]);
    expect(workerHalt(s.store)?.reason).toContain(`holding the queue to ship fix aaaaaaaa (card ${card.id})`);
    expect(readAiLedger(s.store).ship).toMatchObject({ heldAt: iso(NOW), heldByUs: true });
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 5 * MIN, cards: [running] }), [])).toMatchObject([{ kind: 'hold' }]);
    expect(s.spawned).toEqual([]);
  });

  it('re-holds when the halt cleared itself before the boundary', async () => {
    const s = setup();
    ready(s);
    await aiPass(s.deps, snap(), []);
    s.store.setState(HALT_KEY, '');
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 5 * MIN }), [])).toMatchObject([{ kind: 'hold' }]);
    expect(workerHalt(s.store)).not.toBeNull();
  });

  it('never ships towards a remote origin: the fix goes to the owner and the queue is released', async () => {
    const s = setup({}, (cmd, args) => (args[0] === 'remote' ? { stdout: 'https://dev.azure.com/org/repo\n' } : undefined));
    const { card } = ready(s);
    await aiPass(s.deps, snap(), []);
    const r = await aiPass(s.deps, snap({ nowMs: NOW + 5 * MIN }), []);
    expect(r).toMatchObject([{ kind: 'ship', ok: false, text: expect.stringContaining('never pushes off it') }]);
    expect(s.calls.some((c) => c.includes(' push '))).toBe(false);
    expect(readAiLedger(s.store).ship).toBeNull();
    expect(workerHalt(s.store)).toBeNull();
    expect(s.cards.get(card.id)?.status).toBe('done');
    const owner = s.cards.list({ statuses: ['open'] })[0]!;
    expect(owner.title).toBe('Review supervisor fix: halted (worker)');
    expect(owner.detail).toContain('origin is not a repository on this machine');
    expect(s.sent[0]).toMatch(/^Hub fix needs the owner · Review supervisor fix/);
    // Nothing is retried: the entry is gone.
    expect(await aiPass(s.deps, snap({ nowMs: NOW + 10 * MIN }), [])).toEqual([]);
  });

  it('keeps an incident halt it did not set when shipping fails', async () => {
    const s = setup({}, (cmd, args) => (args[0] === 'remote' ? { stdout: '/no/such/repo\n' } : undefined));
    ready(s);
    s.store.setState(HALT_KEY, JSON.stringify({ at: iso(NOW - 40 * MIN), failures: 3, reason: BREACH }));
    expect(await aiPass(s.deps, snap(), [])).toMatchObject([{ kind: 'hold' }]);
    expect(readAiLedger(s.store).ship?.heldByUs).toBe(false);
    await aiPass(s.deps, snap({ nowMs: NOW + 5 * MIN }), []);
    expect(workerHalt(s.store)?.reason).toBe(BREACH);
  });

  it('drops the entry when the owner already ended the card', async () => {
    const s = setup();
    const { card } = ready(s);
    s.cards.finishTask(card.id, 'failed', 'stopped by the owner');
    expect(await aiPass(s.deps, snap(), [])).toEqual([]);
    expect(readAiLedger(s.store).ship).toBeNull();
  });
});

describe('tier 2 helpers', () => {
  it('localOrigin accepts only an existing path or file:// URL', async () => {
    const s = setup();
    const answer = (url: string): Exec => async () => ({ code: 0, stdout: `${url}\n`, stderr: '', timedOut: false });
    expect(await localOrigin(s.deps.config, answer(s.dir))).toBe(s.dir);
    expect(await localOrigin(s.deps.config, answer(`file://${s.dir}`))).toBe(s.dir);
    expect(await localOrigin(s.deps.config, answer('git@ssh.dev.azure.com:v3/org/p/repo'))).toBeNull();
    expect(await localOrigin(s.deps.config, answer('/does/not/exist'))).toBeNull();
  });

  it('reads an unreadable ledger as empty', () => {
    const s = setup();
    s.store.setState(AI_LEDGER_KEY, '{nope');
    expect(readAiLedger(s.store)).toEqual({ runs: [], ship: null });
    s.store.setState(AI_LEDGER_KEY, JSON.stringify({ runs: [{ cardId: 1 }, { cardId: 'a', incident: 'i', startedAt: 't', outcome: 'odd' }], ship: { cardId: 'a' } }));
    expect(readAiLedger(s.store)).toEqual({ runs: [{ cardId: 'a', incident: 'i', startedAt: 't', finishedAt: null, outcome: null }], ship: null });
  });

  it('evidence lists the newest failed hub cards only', () => {
    const s = setup();
    const c = failedCard(s, 'One', BREACH);
    const text = aiEvidence(snap({ cards: [c, { ...c, id: 'x', runner: 'claude' }] }), alert('halted', NOW));
    expect(text.match(/^- /gm)).toHaveLength(1);
  });

  it('config: supervisor.ai is off by default; true/false is shorthand; fields override', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sup-ai-cfg-'));
    const load = (supervisor: unknown): HubConfig => {
      const file = path.join(dir, 'hub.config.json');
      writeFileSync(file, JSON.stringify({ observedRepoPath: 'repo', ...(supervisor === undefined ? {} : { supervisor }) }));
      return loadConfig(file);
    };
    expect(load(undefined).supervisor?.ai).toEqual(DEFAULT_SUPERVISOR_AI);
    expect(load({ ai: true }).supervisor?.ai).toEqual({ ...DEFAULT_SUPERVISOR_AI, enabled: true });
    expect(load({ ai: false }).supervisor?.ai?.enabled).toBe(false);
    expect(load({ ai: { enabled: true, perDay: 2, maxTokens: 500_000 } }).supervisor?.ai)
      .toEqual({ ...DEFAULT_SUPERVISOR_AI, enabled: true, perDay: 2, maxTokens: 500_000 });
    expect(() => load({ ai: { enabled: true, bogus: 1 } })).toThrow(/Invalid config/);
  });
});
