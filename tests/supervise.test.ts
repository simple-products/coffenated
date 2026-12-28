import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardStore, createNotificationStore } from '../src/approvals/cardStore.js';
import { bootstrap } from '../src/bootstrap.js';
import { main } from '../src/cli.js';
import type { Exec } from '../src/exec.js';
import { createRedactor } from '../src/redact.js';
import { HEARTBEAT_KEY } from '../src/serveLink.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createTraceStore, openDatabase } from '../src/store/traceStore.js';
import {
  diffAlerts, readAlertState, SUPERVISOR_ALERTS_KEY, writeAlertState, type OpenAlert,
} from '../src/supervisor/alerts.js';
import type { Snapshot } from '../src/supervisor/checks.js';
import { configureServices } from '../src/supervisor/services.js';
import { buildSnapshot, dashboardUrl, superviseOnce } from '../src/supervisor/supervise.js';
import { chatIdFromUpdates, saveChatId, setEnvValue } from '../src/telegram/chatId.js';
import type { TelegramClient } from '../src/telegram/client.js';
import { createNotifier, type Notifier } from '../src/telegram/notifier.js';
import { HALT_KEY } from '../src/workers/halt.js';
import type { HubConfig } from '../src/types.js';

configureServices([{ name: 'postgres', container: 'dev_postgres', port: 5432 }, { name: 'redis', container: 'dev_redis', port: 6379 }]);

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

/** A healthy hub at `over.nowMs` (default NOW): serve beat 5 s before it. */
function healthy(over: Partial<Snapshot> = {}): Snapshot {
  const nowMs = over.nowMs ?? NOW;
  return {
    nowMs, serveHeartbeat: iso(nowMs - 5_000), dashboard: { url: 'u', ok: true, error: null }, halt: null,
    pausedUntil: null, readyCards: [], cards: [], runningRuns: [], integrationAhead: null, ...over,
  };
}
const halted = (over: Partial<Snapshot> = {}): Snapshot =>
  healthy({ halt: { at: iso(NOW - 60_000), failures: 3, reason: 'worker isolation breach: plugin cc-plugin-verbs' }, ...over });

function setup(sendImpl?: () => Promise<number | null>) {
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const store = createTraceStore(db, redactor);
  const notes = createNotificationStore(db);
  void createCardStore(db, redactor);
  const sent: string[] = [];
  const client = {
    sendMessage: async (text: string) => { sent.push(text); return sendImpl ? sendImpl() : 1; },
  } as unknown as TelegramClient;
  const notifier = createNotifier(client, notes, () => undefined);
  const deps = { store, notifier, config: {}, redact: (s: string) => s };
  const rows = () => db.prepare('SELECT kind, ref FROM notifications ORDER BY id').all() as { kind: string; ref: string }[];
  return { db, store, notes, sent, notifier, deps, rows };
}

describe('diffAlerts', () => {
  const a = (kind: OpenAlert['kind'], subject: string, since = 'S'): OpenAlert => ({ kind, subject, text: 't', since });

  it('opens new alerts at now, keeps since for ongoing ones, resolves the rest, drops duplicates', () => {
    const d = diffAlerts([a('halted', 'worker'), a('stalled', 'queue')], [
      { kind: 'halted', subject: 'worker', text: 'new text' },
      { kind: 'serveDown', subject: 'serve', text: 'x' },
      { kind: 'serveDown', subject: 'serve', text: 'dup' },
    ], 'NOW');
    expect(d.open).toEqual([
      { kind: 'halted', subject: 'worker', text: 'new text', since: 'S' },
      { kind: 'serveDown', subject: 'serve', text: 'x', since: 'NOW' },
    ]);
    expect(d.raised.map((x) => x.kind)).toEqual(['serveDown']);
    expect(d.resolved.map((x) => x.kind)).toEqual(['stalled']);
  });
});

describe('alert state', () => {
  it('reads an unreadable or missing record as no alerts and drops malformed entries', () => {
    const { store } = setup();
    expect(readAlertState(store)).toEqual({ checkedAt: null, alerts: [] });
    store.setState(SUPERVISOR_ALERTS_KEY, '{nope');
    expect(readAlertState(store)).toEqual({ checkedAt: null, alerts: [] });
    store.setState(SUPERVISOR_ALERTS_KEY, JSON.stringify({ checkedAt: 'c', alerts: [{ kind: 'bogus' }, { kind: 'halted', subject: 's', text: 't', since: 'x' }] }));
    expect(readAlertState(store)).toEqual({ checkedAt: 'c', alerts: [{ kind: 'halted', subject: 's', text: 't', since: 'x' }] });
  });
});

describe('superviseOnce', () => {
  it('sends one alert per incident however many runs see it, then one resolved message', async () => {
    const s = setup();
    const r1 = await superviseOnce(s.deps, halted());
    expect(r1.raised).toHaveLength(1);
    await superviseOnce(s.deps, halted({ nowMs: NOW + 300_000 }));
    await superviseOnce(s.deps, halted({ nowMs: NOW + 600_000 }));
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatch(/^Hub alert · Worker halted\nWorker halted after 3 failed cards in a row/);
    expect(readAlertState(s.store).alerts).toMatchObject([{ kind: 'halted', since: iso(NOW) }]);

    const r4 = await superviseOnce(s.deps, healthy({ nowMs: NOW + 1_200_000 }));
    expect(r4.resolved).toHaveLength(1);
    await superviseOnce(s.deps, healthy({ nowMs: NOW + 1_500_000 }));
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toMatch(/^Resolved · Worker halted\nWorker halted after 3[^\n]*\n\nOpen for 20 min$/);
    expect(readAlertState(s.store)).toEqual({ checkedAt: iso(NOW + 1_500_000), alerts: [] });
    expect(s.rows()).toEqual([
      { kind: 'halted', ref: `worker@${iso(NOW)}` },
      { kind: 'resolved', ref: `halted:worker@${iso(NOW)}` },
    ]);
  });

  it('alerts again when the same problem comes back later (a new incident)', async () => {
    const s = setup();
    await superviseOnce(s.deps, halted());
    await superviseOnce(s.deps, healthy({ nowMs: NOW + 60_000 }));
    await superviseOnce(s.deps, halted({ nowMs: NOW + 120_000 }));
    expect(s.sent.map((t) => t.split(' · ')[0])).toEqual(['Hub alert', 'Resolved', 'Hub alert']);
  });

  it('keeps separate alerts per kind and subject', async () => {
    const s = setup();
    await superviseOnce(s.deps, halted({ serveHeartbeat: '', dashboard: { url: 'u', ok: false, error: 'down' } }));
    expect(s.rows().map((r) => r.kind)).toEqual(['serveDown', 'serveDown', 'halted']);
    expect(readAlertState(s.store).alerts.map((a) => a.subject)).toEqual(['serve', 'dashboard', 'worker']);
  });

  it('sends an alert a crash cut off on the next run, and never twice', async () => {
    const s = setup();
    // A run that wrote the open set but crashed before sending.
    writeAlertState(s.store, { checkedAt: iso(NOW), alerts: [{ kind: 'halted', subject: 'worker', text: 't', since: iso(NOW) }] });
    await superviseOnce(s.deps, halted({ nowMs: NOW + 300_000 }));
    await superviseOnce(s.deps, halted({ nowMs: NOW + 600_000 }));
    expect(s.sent).toHaveLength(1);
  });

  it('records a failed send without throwing, and records telegram off without a client', async () => {
    const s = setup(async () => { throw new Error('telegram sendMessage failed: nope'); });
    await expect(superviseOnce(s.deps, halted())).resolves.toMatchObject({ open: [{ kind: 'halted' }] });
    const err = s.db.prepare('SELECT error FROM notifications').get() as { error: string };
    expect(err.error).toContain('nope');

    const off = setup();
    const notifier = createNotifier(null, off.notes, () => undefined);
    await superviseOnce({ ...off.deps, notifier }, halted());
    expect((off.db.prepare('SELECT error FROM notifications').get() as { error: string }).error).toBe('telegram off');
  });

  it('redacts alert text before it is stored or sent', async () => {
    const s = setup();
    const notifier: Notifier = { ...s.notifier };
    await superviseOnce({ ...s.deps, notifier, redact: (t) => t.replace('cc-plugin-verbs', '[REDACTED]') }, halted());
    expect(readAlertState(s.store).alerts[0]!.text).toContain('[REDACTED]');
    expect(s.sent[0]).toContain('[REDACTED]');
    expect(s.sent[0]).not.toContain('cc-plugin-verbs');
  });

  it('uses the configured thresholds', async () => {
    const s = setup();
    const snap = healthy({ serveHeartbeat: iso(NOW - 4 * 60_000) });
    expect((await superviseOnce(s.deps, snap)).open).toEqual([]);
    const cfg = { supervisor: { ...(await import('../src/supervisor/thresholds.js')).DEFAULT_SUPERVISOR_THRESHOLDS, serveStaleMin: 3 } };
    expect((await superviseOnce({ ...s.deps, config: cfg }, snap)).open).toMatchObject([{ kind: 'serveDown' }]);
  });
});

describe('buildSnapshot', () => {
  function stores() {
    const db = openDatabase(':memory:');
    const redactor = createRedactor([]);
    return { db, store: createTraceStore(db, redactor), cards: createCardStore(db, redactor), ops: createOpsReads(db) };
  }
  const config = {
    observedRepoPath: '/repo', observedBranch: 'main', dashboard: { host: '127.0.0.1', port: 4400 },
  } as HubConfig;

  it('reads heartbeat, halt, cards, the dashboard ping and git into a snapshot', async () => {
    const s = stores();
    s.store.setState(HEARTBEAT_KEY, iso(NOW - 1000));
    s.store.setState(HALT_KEY, JSON.stringify({ at: iso(NOW), failures: 3, reason: 'r' }));
    const ready = s.cards.createTask({ title: 'Ready', detail: '', runner: 'hub', source: 'owner', status: 'approved', via: 'cli' });
    const blocked = s.cards.createTask({
      title: 'Blocked', detail: '', runner: 'hub', source: 'owner', status: 'approved', via: 'cli', dependsOn: [ready.id],
    });
    s.cards.createTask({ title: 'Session', detail: '', runner: 'claude', source: 'owner', status: 'approved', via: 'cli' });
    const calls: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      calls.push(args);
      return { code: 0, stdout: '2026-11-28T10:00:00+00:00\n2026-11-29T10:00:00+00:00\n', stderr: '', timedOut: false };
    };
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const probePort = async (port: number): Promise<boolean> => port === 5432;
    const snap = await buildSnapshot({ config, store: s.store, cards: s.cards, ops: s.ops, exec, fetch: fetchImpl, probePort }, NOW);
    expect(snap.services).toMatchObject({
      machine: 'unknown',
      ports: [{ name: 'postgres', port: 5432, up: true }, { name: 'redis', port: 6379, up: false }],
    });
    expect(snap.serveHeartbeat).toBe(iso(NOW - 1000));
    expect(snap.halt).toMatchObject({ failures: 3 });
    expect(snap.readyCards.map((c) => c.id)).toEqual([ready.id]);
    expect(snap.readyCards.map((c) => c.id)).not.toContain(blocked.id);
    expect(snap.dashboard).toEqual({ url: 'http://127.0.0.1:4400/api/now', ok: true, error: null });
    expect(snap.integrationAhead).toEqual({ commits: 2, oldestAt: '2026-11-28T10:00:00.000Z' });
    expect(calls[0]).toContain('origin/main..origin/hub/integration');
  });

  it('reports a dashboard that refuses or errors, and git that cannot say', async () => {
    const s = stores();
    const exec: Exec = async () => ({ code: 128, stdout: '', stderr: 'unknown revision', timedOut: false });
    const refused = (async () => { throw new Error('fetch failed'); }) as unknown as typeof fetch;
    const probePort = async (): Promise<boolean> => true;
    const snap = await buildSnapshot({ config, store: s.store, cards: s.cards, ops: s.ops, exec, fetch: refused, probePort }, NOW);
    expect(snap.dashboard).toMatchObject({ ok: false, error: 'fetch failed' });
    expect(snap.integrationAhead).toBeNull();
    const http500 = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    const snap2 = await buildSnapshot({ config, store: s.store, cards: s.cards, ops: s.ops, exec, fetch: http500, probePort }, NOW);
    expect(snap2.dashboard).toMatchObject({ ok: false, error: 'HTTP 500' });
  });

  it('brackets an IPv6 dashboard host', () => {
    expect(dashboardUrl({ dashboard: { host: '::1', port: 4400 } })).toBe('http://[::1]:4400/api/now');
  });
});

describe('telegram chat id', () => {
  it('picks the newest /start chat, else the newest message', () => {
    expect(chatIdFromUpdates([])).toBeNull();
    expect(chatIdFromUpdates([
      { update_id: 3, message: { chat: { id: 30 }, text: 'hello' } },
      { update_id: 1, message: { chat: { id: 10 }, text: '/start' } },
      { update_id: 2, message: { chat: { id: 20 }, text: '/start' } },
    ])).toBe('20');
    expect(chatIdFromUpdates([{ update_id: 1, message: { chat: { id: -100 }, text: 'hi' } }])).toBe('-100');
    expect(chatIdFromUpdates([{ update_id: 1, callback_query: { id: 'q', from: { id: 1 } } }])).toBeNull();
  });

  it('replaces an existing key and keeps the rest of the file; appends otherwise; new files are 0600', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chatid-'));
    const f = path.join(dir, '.env');
    writeFileSync(f, 'HUB_TELEGRAM_TOKEN=tok\nHUB_TELEGRAM_CHAT_ID=old\nOTHER=1');
    setEnvValue(f, 'HUB_TELEGRAM_CHAT_ID', '42');
    expect(readFileSync(f, 'utf8')).toBe('HUB_TELEGRAM_TOKEN=tok\nHUB_TELEGRAM_CHAT_ID=42\nOTHER=1');
    writeFileSync(f, 'HUB_TELEGRAM_TOKEN=tok');
    setEnvValue(f, 'HUB_TELEGRAM_CHAT_ID', '42');
    expect(readFileSync(f, 'utf8')).toBe('HUB_TELEGRAM_TOKEN=tok\nHUB_TELEGRAM_CHAT_ID=42\n');
    const fresh = path.join(dir, 'new.env');
    setEnvValue(fresh, 'K', 'v');
    // Windows has no POSIX modes (the file is still written).
    if (process.platform !== 'win32') expect(statSync(fresh).mode & 0o777).toBe(0o600);
  });

  it('asks for /start when the bot has no message', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chatid-'));
    const r = await saveChatId({ getUpdates: async () => [] }, path.join(dir, '.env'));
    expect(r).toMatchObject({ ok: false });
    expect(r.message).toContain('send /start to the bot');
  });
});

describe('cli: hub supervise --once / hub telegram chat-id', () => {
  const TOKEN = '123456:SECRET-bot-token-value';
  const okExec: Exec = async () => ({ code: 0, stdout: '', stderr: '', timedOut: false });
  const up = async (): Promise<boolean> => true;

  beforeEach(() => {
    vi.stubEnv('HUB_TELEGRAM_TOKEN', '');
    vi.stubEnv('HUB_TELEGRAM_CHAT_ID', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  function hub() {
    const root = mkdtempSync(path.join(tmpdir(), 'sup-'));
    mkdirSync(path.join(root, 'repo'));
    writeFileSync(path.join(root, 'repo', 'CLAUDE.md'), 'RULES');
    const configPath = path.join(root, 'hub.config.json');
    writeFileSync(configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', supervisor: { serveStaleMin: 10 }, services: [{ name: 'postgres', container: 'dev_postgres', port: 5432 }, { name: 'redis', container: 'dev_redis', port: 6379 }] }));
    const out: string[] = [];
    const err: string[] = [];
    return { root, configPath, out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
  }

  it('raises, dedups and resolves against a temp hub DB, sending to Telegram', async () => {
    const h = hub();
    const boot = bootstrap(h.configPath);
    boot.store.setState(HALT_KEY, JSON.stringify({ at: iso(NOW), failures: 3, reason: 'npm ci timed out' }));
    boot.store.setState(HEARTBEAT_KEY, iso(NOW));
    boot.store.close();
    const sends: string[] = [];
    const telegramFetch = (async (_url: string, init: { body: string }) => {
      sends.push((JSON.parse(init.body) as { text: string }).text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
    }) as unknown as typeof fetch;
    const dashboardFetch = (async () => new Response('{}')) as unknown as typeof fetch;
    const env = { HUB_TELEGRAM_TOKEN: TOKEN, HUB_TELEGRAM_CHAT_ID: '42' };
    const o = { env, telegramFetch, dashboardFetch, now: () => NOW, exec: okExec, probePort: up };

    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, o)).toBe(0);
    expect(h.out).toContain('supervise: 1 open alert (halted)');
    expect(h.out.some((l) => l.startsWith('raised halted (worker): Worker halted after 3 failed cards'))).toBe(true);
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, { ...o, now: () => NOW + 300_000 })).toBe(0);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain('class infra');

    const b2 = bootstrap(h.configPath);
    b2.store.setState(HALT_KEY, '');
    b2.store.setState(HEARTBEAT_KEY, iso(NOW + 600_000));
    b2.store.close();
    h.out.length = 0;
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, { ...o, now: () => NOW + 600_000 })).toBe(0);
    expect(h.out).toEqual(['resolved halted (worker)', 'supervise: all clear']);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatch(/^Resolved · Worker halted/);
    expect([...h.out, ...h.err].join('\n')).not.toContain(TOKEN);
  });

  it('reports serve down, kickstarts it as a supervisor card, and says when Telegram is off', async () => {
    const h = hub();
    const dashboardFetch = (async () => { throw new Error('fetch failed'); }) as unknown as typeof fetch;
    const calls: string[] = [];
    const exec: Exec = async (cmd, args) => { calls.push(`${cmd} ${args.join(' ')}`); return { code: 0, stdout: '', stderr: '', timedOut: false }; };
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, {
      env: {}, dashboardFetch, now: () => NOW, exec, probePort: up, platform: 'darwin',
    })).toBe(0);
    expect(h.out).toContain('supervise: 2 open alerts (serveDown, serveDown)');
    expect(h.out.some((l) => /^fix kickstart \(card [0-9a-f]{8}\): ok: kickstarted com\.development-hub/.test(l))).toBe(true);
    expect(calls.some((c) => /^launchctl kickstart -k gui\/\d+\/com\.development-hub$/.test(c))).toBe(true);
    expect(h.out).toContain('Telegram off (set HUB_TELEGRAM_TOKEN and HUB_TELEGRAM_CHAT_ID in the hub home .env)');
  });

  it('reports Postgres and Redis down and starts the podman VM and containers', async () => {
    const h = hub();
    const dashboardFetch = (async () => new Response('{}')) as unknown as typeof fetch;
    const calls: string[] = [];
    let started = false;
    const exec: Exec = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'podman' && args[0] === 'start') started = true;
      const stdout = args[1] === 'inspect' ? JSON.stringify([{ State: 'stopped' }]) : '';
      return { code: 0, stdout, stderr: '', timedOut: false };
    };
    const b = bootstrap(h.configPath);
    b.store.setState(HEARTBEAT_KEY, iso(NOW));
    b.store.close();
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, {
      env: {}, dashboardFetch, now: () => NOW, exec, probePort: async () => started, sleep: async () => undefined,
    })).toBe(0);
    expect(h.out).toContain('supervise: 2 open alerts (servicesDown, servicesDown)');
    expect(calls).toContain('podman machine start podman-machine-default');
    expect(calls).toContain('podman start dev_postgres dev_redis');
    expect(h.out.some((l) => /^fix podman \(card [0-9a-f]{8}\): ok: back: postgres \(5432\), redis \(6379\)$/.test(l))).toBe(true);
  });

  it('with supervisor.ai on, starts one detached AI run for an alert open 20 min; --ai-run on a stray id does nothing', async () => {
    const h = hub();
    writeFileSync(h.configPath, JSON.stringify({ observedRepoPath: 'repo', dataDir: 'data', supervisor: { ai: true } }));
    const b = bootstrap(h.configPath);
    b.store.setState(HALT_KEY, JSON.stringify({ at: iso(NOW), failures: 3, reason: 'worker isolation breach: plugins loaded: x' }));
    b.store.setState(HEARTBEAT_KEY, iso(NOW + 25 * 60_000));
    b.store.close();
    const dashboardFetch = (async () => new Response('{}')) as unknown as typeof fetch;
    const spawned: string[] = [];
    const o = { env: {}, dashboardFetch, exec: okExec, probePort: up, spawnRun: (id: string) => { spawned.push(id); } };
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, { ...o, now: () => NOW })).toBe(0);
    expect(spawned).toEqual([]);
    expect(await main(['supervise', '--once', '--config', h.configPath], h.io, { ...o, now: () => NOW + 25 * 60_000 })).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(h.out).toContain(`ai start (card ${spawned[0]}): ok: for halted (worker)`);
    h.out.length = 0;
    expect(await main(['supervise', '--ai-run', 'ffffffff', '--config', h.configPath], h.io, { env: {}, now: () => NOW })).toBe(0);
    expect(h.out).toEqual(['supervise --ai-run ffffffff: nothing to do']);
  });

  it('refuses supervise without --once', async () => {
    const h = hub();
    expect(await main(['supervise', '--config', h.configPath], h.io, { env: {} })).toBe(1);
    expect(h.err[0]).toContain('hub supervise --once');
  });

  it('chat-id reads getUpdates, writes hub/.env and never prints the token', async () => {
    const h = hub();
    const envFile = path.join(h.root, '.env');
    writeFileSync(envFile, `HUB_TELEGRAM_TOKEN=${TOKEN}\n`);
    const urls: string[] = [];
    const telegramFetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ ok: true, result: [{ update_id: 5, message: { chat: { id: 987654 }, text: '/start' } }] }));
    }) as unknown as typeof fetch;
    const code = await main(['telegram', 'chat-id'], h.io, { env: { HUB_TELEGRAM_TOKEN: TOKEN }, hubEnvFile: envFile, telegramFetch });
    expect(code).toBe(0);
    expect(urls[0]).toMatch(/\/getUpdates$/);
    expect(readFileSync(envFile, 'utf8')).toBe(`HUB_TELEGRAM_TOKEN=${TOKEN}\nHUB_TELEGRAM_CHAT_ID=987654\n`);
    expect(h.out[0]).toContain('HUB_TELEGRAM_CHAT_ID saved to');
    expect([...h.out, ...h.err].join('\n')).not.toContain(TOKEN);
  });

  it('chat-id fails without a token, and scrubs the token from an API error', async () => {
    const h = hub();
    expect(await main(['telegram', 'chat-id'], h.io, { env: {} })).toBe(1);
    expect(h.err[0]).toContain('HUB_TELEGRAM_TOKEN is not set');
    const telegramFetch = (async () => { throw new Error(`connect failed for bot${TOKEN}`); }) as unknown as typeof fetch;
    const envFile = path.join(h.root, '.env');
    expect(await main(['telegram', 'chat-id'], h.io, { env: { HUB_TELEGRAM_TOKEN: TOKEN }, hubEnvFile: envFile, telegramFetch })).toBe(1);
    expect(h.err.join('\n')).toContain('[REDACTED]');
    expect([...h.out, ...h.err].join('\n')).not.toContain(TOKEN);
    expect(await main(['telegram', 'nope'], h.io, { env: {} })).toBe(1);
  });
});
