import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboardServer, type DashboardServerDeps } from '../src/dashboard/server.js';
import { createRedactor } from '../src/redact.js';
import { openDatabase, createTraceStore } from '../src/store/traceStore.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createOpsReads, type OpsReads } from '../src/store/opsReads.js';
import type { ModuleDef } from '../src/modules.js';
import type { HubConfig } from '../src/types.js';
import type { PayloadDeps } from '../src/dashboard/payloads.js';
import type { ReviewStart } from '../src/serveLink.js';
import { createCardStore, type CardStore } from '../src/approvals/cardStore.js';

const MODS: ModuleDef[] = [{ id: 'invoices', name: 'Invoices', frontendPaths: [], backendPaths: [], docsPaths: [] }];
const servers: Server[] = [];

function fixtures() {
  const root = mkdtempSync(path.join(tmpdir(), 'dash-'));
  const publicDir = path.join(root, 'public');
  mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
  writeFileSync(path.join(publicDir, 'index.html'), '<html>INDEX</html>');
  writeFileSync(path.join(publicDir, 'assets', 'app.css'), 'body{}');
  writeFileSync(path.join(root, 'secret.txt'), 'TOP-SECRET');
  return { root, publicDir };
}

async function start(over: Partial<PayloadDeps> = {}, onApproved?: () => void, extra: Partial<DashboardServerDeps> = {}) {
  const { root, publicDir } = fixtures();
  const db = openDatabase(':memory:');
  const redactor = createRedactor([]);
  const trace = createTraceStore(db, redactor);
  const cards = createCardStore(db, redactor);
  const deps: PayloadDeps = {
    config: { observedRepoPath: root } as HubConfig,
    review: createReviewStore(db, redactor), ops: createOpsReads(db), trace, modules: MODS, cards,
    exec: async () => ({ stdout: '' }), ...over,
  };
  const log = vi.fn();
  const server = createDashboardServer({
    ...deps, publicDir, now: () => new Date('2026-10-28T15:00:00.000Z'), log,
    ...(onApproved ? { onApproved } : {}), ...extra,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, trace, root, log, cards, db };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});

describe('host guard and no token', () => {
  const hostOf = (base: string) => new URL(base).host;

  it('GET /api/overview with the right Host is 200 without any cookie; JSON is no-store', async () => {
    const { base } = await start();
    const r = await raw(base, 'GET', '/api/overview', { Host: hostOf(base) });
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['set-cookie']).toBeUndefined();
    expect((r.body as { generatedAt: string }).generatedAt).toBe('2026-10-28T15:00:00.000Z');
  });

  it('accepts localhost:<port> and [::1]:<port> as Host', async () => {
    const { base } = await start();
    const { port } = new URL(base);
    for (const host of [`localhost:${port}`, `[::1]:${port}`]) {
      expect((await raw(base, 'GET', '/api/overview', { Host: host })).status, host).toBe(200);
    }
  });

  it('403 forbidden host for a foreign hostname, a wrong port, a missing port and no Host, on every route', async () => {
    const { base } = await start();
    const { port } = new URL(base);
    for (const host of [`evil.example:${port}`, '127.0.0.1:1', '127.0.0.1', `127.0.0.1.evil.example:${port}`]) {
      for (const p of ['/', '/api/overview', '/assets/app.css']) {
        const r = await raw(base, 'GET', p, { Host: host });
        expect(r.status, `${host} ${p}`).toBe(403);
        expect(r.body).toEqual({ error: 'forbidden host' });
      }
    }
    const noHost = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(port), '127.0.0.1', () => sock.write('GET /api/overview HTTP/1.0\r\n\r\n'));
      let data = '';
      sock.on('data', (c) => { data += String(c); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    expect(noHost).toMatch(/^HTTP\/1\.[01] 403 /);
  });

  it('/?token=x is not special: it serves the page', async () => {
    const { base } = await start();
    const r = await fetch(`${base}/?token=x`, { redirect: 'manual' });
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(await r.text()).toContain('INDEX');
  });

  it('a foreign Host is rejected before the approval checks and decides nothing', async () => {
    const { base, cards } = await start();
    const id = seedCard(cards);
    const { port } = new URL(base);
    const r = await raw(base, 'POST', `/api/approvals/${id}/approve`,
      { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}`, 'X-Hub-Action': '1' });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'forbidden host' });
    expect(cards.get(id)?.status).toBe('open');
  });
});

describe('headers and methods', () => {
  it('sets security headers on every response', async () => {
    const { base } = await start();
    for (const p of ['/', '/api/overview', '/assets/app.css', '/nope']) {
      const r = await fetch(`${base}${p}`);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.get('content-security-policy'))
        .toBe(
          "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
          + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        );
    }
  });

  it('400 bad request for a malformed URL, without logging', async () => {
    const { base, log } = await start();
    const { port } = new URL(base);
    const reply = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(port), '127.0.0.1', () => sock.write(`GET //[ HTTP/1.1\r\nHost: ${base.slice('http://'.length)}\r\nConnection: close\r\n\r\n`));
      let data = '';
      sock.on('data', (c) => { data += String(c); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400 /);
    expect(reply).toContain('{"error":"bad request"}');
    expect(log).not.toHaveBeenCalled();
  });

  it('405 for non-GET methods', async () => {
    const { base } = await start();
    for (const method of ['POST', 'PUT', 'DELETE']) {
      expect((await fetch(`${base}/api/overview`, { method })).status).toBe(405);
    }
  });
});

describe('static files', () => {
  it('serves assets without auth with the right content type', async () => {
    const { base } = await start();
    const r = await fetch(`${base}/assets/app.css`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/css');
    expect(await r.text()).toBe('body{}');
  });

  it('returns 404 for traversal attempts and never leaks outside publicDir', async () => {
    const { base } = await start();
    for (const p of ['/assets/../../package.json', '/assets/%2e%2e/%2e%2e/hub.db', '/assets/..%2f..%2fsecret.txt',
      '/assets/%2e%2e%5c%2e%2e%5csecret.txt', '/assets/..%2f..%2f..%2fsecret.txt', '/assets/nul%00', '/assets/', '/assets/missing.js']) {
      const r = await fetch(`${base}${p}`);
      expect(r.status, p).toBe(404);
      expect(await r.text()).not.toContain('TOP-SECRET');
    }
  });

  it('404 for assets under index.html siblings (assets root only)', async () => {
    const { base } = await start();
    expect((await fetch(`${base}/assets/../index.html`)).status).toBe(404);
  });
});

describe('api routes', () => {
  it('unknown /api path is 404 JSON; unknown module and run are 404', async () => {
    const { base } = await start();
    const a = await fetch(`${base}/api/nothing`);
    expect(a.status).toBe(404);
    expect(await a.json()).toEqual({ error: 'not found' });
    expect((await fetch(`${base}/api/modules/unknown`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/unknown`)).status).toBe(404);
  });

  it('serves modules, module detail, ops and runs', async () => {
    const { base, trace } = await start();
    const runId = trace.createRun('full', 't');
    expect((await fetch(`${base}/api/modules`)).status).toBe(200);
    expect((await fetch(`${base}/api/modules/invoices`)).status).toBe(200);
    const runs = (await (await fetch(`${base}/api/runs`)).json()) as { total: number };
    expect(runs.total).toBe(1);
    expect((await fetch(`${base}/api/runs/${runId}`)).status).toBe(200);
  });

  it('clamps days to 1..90 (default 14) and limit/offset', async () => {
    const usageByDay = vi.fn(() => []);
    const listRuns = vi.fn(() => ({ runs: [], total: 0 }));
    const threadPage = vi.fn(() => ({ entries: [], total: 0, offset: 0, limit: 200 }));
    const ops = { usageByDay, usageByAgent: () => [], listRuns, threadPage } as unknown as OpsReads;
    const { base } = await start({ ops });
    const get = (p: string) => fetch(`${base}${p}`);
    await get('/api/ops?days=500');
    await get('/api/ops?days=abc');
    await get('/api/ops?days=0');
    await get('/api/ops');
    expect(usageByDay.mock.calls.map((c) => (c as unknown[])[0])).toEqual([90, 14, 1, 14]);
    listRuns.mockClear();
    await get('/api/runs?limit=9999&offset=-5');
    await get('/api/runs?limit=0');
    await get('/api/runs?limit=x&offset=x');
    expect(listRuns.mock.calls.filter((c) => (c as unknown[]).length === 2).slice(-3))
      .toEqual([[200, 0], [1, 0], [50, 0]]);
    await get('/api/runs/abc?limit=9999&offset=-1');
    await get('/api/runs/abc');
    expect(threadPage.mock.calls.slice(-2)).toEqual([['abc', 0, 200], ['abc', 0, 200]]);
  });

  it('handler exceptions give 500 {"error":"internal"}, log one line, and the server survives', async () => {
    const ops = {
      usageByDay: () => { throw new Error(`boom`); }, usageByAgent: () => [],
      listRuns: () => ({ runs: [], total: 0 }), threadPage: () => null,
    } as unknown as OpsReads;
    const { base, log } = await start({ ops });
    const r = await fetch(`${base}/api/ops`);
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: 'internal' });
    expect(log).toHaveBeenCalledTimes(1);
    expect((await fetch(`${base}/api/modules`)).status).toBe(200);
  });
});

interface RawReply { status: number; body: unknown; headers: http.IncomingHttpHeaders }

/** Raw request (fetch would add or forbid Origin/Host); the body, if any, is written as is. */
function raw(base: string, method: string, p: string, headers: http.OutgoingHttpHeaders, body?: string): Promise<RawReply> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: Number(port), method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += String(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function seedCard(cards: CardStore, fp = 'fp1'): string {
  return cards.createForFinding({
    id: fp, runId: 'r', moduleId: 'invoices', severity: 'critical', title: 'SQL injection', detail: 'd',
    agent: 'security', fingerprint: fp, status: 'open', firstSeenAt: 'x', lastSeenAt: 'x',
  })!.id;
}

describe('approvals', () => {
  const good = (base: string) => ({ Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1' });

  it('GET /api/approvals lists cards', async () => {
    const { base, cards } = await start();
    const id = seedCard(cards);
    const r = await fetch(`${base}/api/approvals`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { telegram: string; open: { id: string; moduleName: string }[] };
    expect(body.telegram).toBe('off');
    expect(body.open).toEqual([expect.objectContaining({ id, moduleName: 'Invoices' })]);
  });

  it('403 without Origin, with a foreign Origin, without Host, or without X-Hub-Action', async () => {
    const onApproved = vi.fn();
    const { base, cards } = await start({}, onApproved);
    const id = seedCard(cards);
    const { Origin: _o, ...noOrigin } = good(base);
    const { 'X-Hub-Action': _x, ...noAction } = good(base);
    const cases: http.OutgoingHttpHeaders[] = [
      noOrigin, { ...good(base), Origin: 'http://evil' }, { ...good(base), Origin: 'null' },
      { ...good(base), Origin: `https://${new URL(base).host}` }, noAction, { ...good(base), 'X-Hub-Action': '0' },
    ];
    for (const headers of cases) {
      const r = await raw(base, 'POST', `/api/approvals/${id}/approve`, headers);
      expect(r.status, JSON.stringify(headers)).toBe(403);
      expect(r.body).toEqual({ error: 'forbidden' });
    }
    const { port } = new URL(base);
    const noHost = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(port), '127.0.0.1', () => sock.write(
        `POST /api/approvals/${id}/approve HTTP/1.0\r\nOrigin: ${base}\r\n`
        + 'X-Hub-Action: 1\r\nContent-Length: 0\r\n\r\n'));
      let data = '';
      sock.on('data', (c) => { data += String(c); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    expect(noHost).toMatch(/^HTTP\/1\.1 403 /);
    expect(cards.get(id)?.status).toBe('open');
    expect(onApproved).not.toHaveBeenCalled();
  });

  it('approve is 200 while a dependency is not done and integrated; the card lists what it waits for', async () => {
    const onApproved = vi.fn();
    const { base, cards } = await start({}, onApproved);
    const first = cards.createTask({ title: 'Plan 1', detail: '', runner: 'hub', source: 'claude', status: 'open' });
    const second = cards.createTask({ title: 'Plan 2', detail: '', runner: 'hub', source: 'claude', status: 'open', dependsOn: [first.id] });
    const listed = await raw(base, 'GET', '/api/approvals', { Host: new URL(base).host });
    const open = (listed.body as { open: { id: string; dependsOn: string[]; waitingOn: unknown[] }[] }).open;
    expect(open.find((c) => c.id === second.id)).toMatchObject({
      dependsOn: [first.id], waitingOn: [{ id: first.id, title: 'Plan 1', status: 'open' }],
    });
    expect(open.find((c) => c.id === first.id)).toMatchObject({ dependsOn: [], waitingOn: [] });
    const ok = await raw(base, 'POST', `/api/approvals/${second.id}/approve`, good(base));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      card: { id: second.id, status: 'approved', waitingOn: [{ id: first.id, title: 'Plan 1', status: 'open', reason: 'not done' }] },
    });
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it('approve gives 200 with the card, decidedVia dashboard, and kicks the queue; a second POST is 409', async () => {
    const onApproved = vi.fn();
    const { base, cards } = await start({}, onApproved);
    const id = seedCard(cards);
    const r = await raw(base, 'POST', `/api/approvals/${id}/approve`, good(base), 'ignored body');
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toMatchObject({ card: { id, status: 'approved', decidedVia: 'dashboard', moduleName: 'Invoices' }, queued: true });
    expect(cards.get(id)).toMatchObject({ status: 'approved', decidedVia: 'dashboard' });
    expect(onApproved).toHaveBeenCalledTimes(1);
    const again = await raw(base, 'POST', `/api/approvals/${id}/reject`, good(base));
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'already_decided' });
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it('reject gives 200 without kicking the queue; queued is 409 not_open; unknown is 404', async () => {
    const onApproved = vi.fn();
    const { base, cards, db } = await start({}, onApproved);
    const id = seedCard(cards);
    const r = await raw(base, 'POST', `/api/approvals/${id}/reject`, good(base));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ card: { id, status: 'rejected' } });
    expect(onApproved).not.toHaveBeenCalled();
    const q = seedCard(cards, 'fp2');
    db.prepare("UPDATE approvals SET status = 'queued' WHERE id = ?").run(q);
    const nq = await raw(base, 'POST', `/api/approvals/${q}/approve`, good(base));
    expect(nq.status).toBe(409);
    expect(nq.body).toEqual({ error: 'not_open' });
    const nf = await raw(base, 'POST', '/api/approvals/deadbeef/approve', good(base));
    expect(nf.status).toBe(404);
    expect(nf.body).toEqual({ error: 'not_found' });
    expect(onApproved).not.toHaveBeenCalled();
  });

  it('405 for other methods and other POST paths; GET on a decision path is 404', async () => {
    const { base, cards } = await start();
    const id = seedCard(cards);
    for (const [method, p] of [
      ['DELETE', '/api/approvals/x'], ['PUT', `/api/approvals/${id}/approve`], ['POST', '/api/approvals'],
      ['POST', `/api/approvals/${id}`], ['POST', `/api/approvals/${id}/delete`], ['POST', '/'],
    ] as const) {
      const r = await raw(base, method, p, good(base));
      expect(r.status, `${method} ${p}`).toBe(405);
    }
    expect((await fetch(`${base}/api/approvals/${id}/approve`)).status).toBe(404);
    expect(cards.get(id)?.status).toBe('open');
  });
});

describe('approval decision edge cases', () => {
  const good = (base: string) => ({ Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1' });

  it('queued is false without onApproved (hub dashboard alone)', async () => {
    const { base, cards } = await start();
    const id = seedCard(cards);
    const r = await raw(base, 'POST', `/api/approvals/${id}/approve`, good(base));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ card: { id, status: 'approved' }, queued: false });
  });

  it('a decision refills the freed open slot from the queue and hands the opened card on', async () => {
    const onCardsOpened = vi.fn();
    const { base, cards, db } = await start({}, undefined, { onCardsOpened });
    const id = seedCard(cards);
    const q = seedCard(cards, 'fp2');
    db.prepare("UPDATE approvals SET status = 'queued' WHERE id = ?").run(q);
    const r = await raw(base, 'POST', `/api/approvals/${id}/reject`, good(base));
    expect(r.status).toBe(200);
    expect(cards.get(q)?.status).toBe('open');
    expect(onCardsOpened).toHaveBeenCalledTimes(1);
    expect(onCardsOpened.mock.calls[0]?.[0]).toEqual([expect.objectContaining({ id: q, status: 'open' })]);
    const nothingQueued = await raw(base, 'POST', `/api/approvals/${q}/approve`, good(base));
    expect(nothingQueued.status).toBe(200);
    expect(onCardsOpened).toHaveBeenCalledTimes(1);
  });

  it('a failing hand-on still gives 200 and the promotion stands, one log line', async () => {
    const onCardsOpened = () => { throw new Error('telegram down'); };
    const { base, cards, db, log } = await start({}, undefined, { onCardsOpened });
    const id = seedCard(cards);
    const q = seedCard(cards, 'fp2');
    db.prepare("UPDATE approvals SET status = 'queued' WHERE id = ?").run(q);
    const r = await raw(base, 'POST', `/api/approvals/${id}/approve`, good(base));
    expect(r.status).toBe(200);
    expect(cards.get(q)?.status).toBe('open');
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('telegram down');
  });

  it('onApproved throwing still gives 200, the card stays approved, one log line', async () => {
    const onApproved = () => { throw new Error(`kick failed`); };
    const { base, cards, log } = await start({}, onApproved);
    const id = seedCard(cards);
    const r = await raw(base, 'POST', `/api/approvals/${id}/approve`, good(base));
    expect(r.status).toBe(200);
    expect(cards.get(id)?.status).toBe('approved');
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain('kick failed');
  });

  it('a body over 16 KiB does not hang the request and the response still arrives', async () => {
    const { base, cards } = await start();
    const id = seedCard(cards);
    const big = 'x'.repeat(40_000);
    const r = await raw(base, 'POST', `/api/approvals/${id}/reject`, { ...good(base), 'Content-Length': String(big.length) }, big);
    expect(r.status).toBe(200);
    expect(cards.get(id)?.status).toBe('rejected');
    expect((await fetch(`${base}/api/approvals`)).status).toBe(200);
  }, 10_000);

  it('HEAD on a decision path decides nothing', async () => {
    const onApproved = vi.fn();
    const { base, cards } = await start({}, onApproved);
    const id = seedCard(cards);
    expect((await raw(base, 'HEAD', `/api/approvals/${id}/approve`, good(base))).status).toBe(404);
    expect(cards.get(id)?.status).toBe('open');
    expect(onApproved).not.toHaveBeenCalled();
  });
});

describe('start a review', () => {
  const good = (base: string) => ({ Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1' });

  it('403 without the action header, and the hook is never called', async () => {
    const startReview = vi.fn((): ReviewStart => ({ status: 'started' }));
    const { base } = await start({}, undefined, { startReview });
    const { 'X-Hub-Action': _x, ...noAction } = good(base);
    const r = await raw(base, 'POST', '/api/reviews/light', noAction);
    expect(r.status).toBe(403);
    expect(startReview).not.toHaveBeenCalled();
  });

  it('409 no_service under the dashboard alone', async () => {
    const { base } = await start();
    const r = await raw(base, 'POST', '/api/reviews/full', good(base));
    expect(r).toMatchObject({ status: 409, body: { error: 'no_service' } });
  });

  it('202 when started and 409 busy, with the reason, when a review is running', async () => {
    const startReview = vi.fn<(t: 'light' | 'full') => ReviewStart>()
      .mockReturnValueOnce({ status: 'started' })
      .mockReturnValueOnce({ status: 'busy', reason: 'run lock held by pid 42' });
    const { base } = await start({}, undefined, { startReview });
    expect(await raw(base, 'POST', '/api/reviews/light', good(base))).toMatchObject({ status: 202, body: { started: true } });
    expect(await raw(base, 'POST', '/api/reviews/full', good(base)))
      .toMatchObject({ status: 409, body: { error: 'busy', reason: 'run lock held by pid 42' } });
    expect(startReview.mock.calls).toEqual([['light'], ['full']]);
  });

  it('405 for an unknown review type (like any other POST path) and 404 for GET, as decision paths do', async () => {
    const startReview = vi.fn((): ReviewStart => ({ status: 'started' }));
    const { base } = await start({}, undefined, { startReview });
    const r = await raw(base, 'POST', '/api/reviews/medium', good(base));
    expect(r.status).toBe(405);
    expect(r.headers['allow']).toBe('GET, HEAD');
    expect((await raw(base, 'GET', '/api/reviews/light', {})).status).toBe(404);
    expect((await raw(base, 'PUT', '/api/reviews/light', good(base))).headers['allow']).toBe('POST');
    expect(startReview).not.toHaveBeenCalled();
  });
});

describe('owner tasks and now', () => {
  const good = (base: string) => ({
    Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1', 'Content-Type': 'application/json',
  });
  const task = { title: 'Tidy the README', detail: 'Shorten the intro.', runner: 'claude' };

  it('201 creates an approved owner task; only a hub-runner task kicks the worker queue', async () => {
    const onApproved = vi.fn();
    const { base, cards } = await start({}, onApproved);
    const r = await raw(base, 'POST', '/api/tasks', good(base), JSON.stringify(task));
    expect(r.status).toBe(201);
    const id = (r.body as { card: { id: string } }).card.id;
    expect(cards.get(id)).toMatchObject({ kind: 'task', status: 'approved', source: 'owner', runner: 'claude', decidedVia: 'dashboard' });
    expect(onApproved).not.toHaveBeenCalled();
    const hub = await raw(base, 'POST', '/api/tasks', good(base), JSON.stringify({ ...task, runner: 'hub' }));
    expect(hub.status).toBe(201);
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it('role: researcher is stored, omitted → fixer, unknown → 400', async () => {
    const { base, cards } = await start();
    const post = (body: unknown) => raw(base, 'POST', '/api/tasks', good(base), JSON.stringify(body));
    const research = await post({ ...task, runner: 'hub', role: 'researcher' });
    expect(research.status).toBe(201);
    expect(cards.get((research.body as { card: { id: string } }).card.id)?.workerRole).toBe('researcher');
    const omitted = await post(task);
    expect(cards.get((omitted.body as { card: { id: string } }).card.id)?.workerRole).toBe('fixer');
    for (const role of ['tester', 'release-manager', 7]) expect((await post({ ...task, role })).status, String(role)).toBe(400);
    expect(cards.list({ kinds: ['task'] })).toHaveLength(2);
  });

  it('moduleId: a configured module is kept, omitted → project, unknown or non-string → 400', async () => {
    const { base, cards } = await start();
    const post = (body: unknown) => raw(base, 'POST', '/api/tasks', good(base), JSON.stringify(body));
    const valid = await post({ ...task, moduleId: 'invoices' });
    expect(valid.status).toBe(201);
    expect(cards.get((valid.body as { card: { id: string } }).card.id)?.moduleId).toBe('invoices');
    const omitted = await post(task);
    expect(omitted.status).toBe(201);
    expect(cards.get((omitted.body as { card: { id: string } }).card.id)?.moduleId).toBe('project');
    expect((await post({ ...task, moduleId: 'project' })).status).toBe(201);
    expect((await post({ ...task, moduleId: 'nowhere' })).status).toBe(400);
    expect((await post({ ...task, moduleId: 7 })).status).toBe(400);
    expect(cards.list({ kinds: ['task'] })).toHaveLength(3);
  });

  it('GET /api/approvals lists the modules the task form offers', async () => {
    const { base } = await start();
    const body = (await (await fetch(`${base}/api/approvals`)).json()) as { modules: unknown };
    expect(body.modules).toEqual([{ id: 'invoices', name: 'Invoices' }]);
  });

  it('400 for a missing title, a bad runner or a non-JSON body; 413 for a 20 KB body', async () => {
    const { base, cards } = await start();
    for (const body of ['{}', JSON.stringify({ ...task, runner: 'everyone' }), 'not json', JSON.stringify([task])]) {
      expect((await raw(base, 'POST', '/api/tasks', good(base), body)).status, body).toBe(400);
    }
    const big = JSON.stringify({ ...task, detail: 'x'.repeat(20_000) });
    expect((await raw(base, 'POST', '/api/tasks', good(base), big)).status).toBe(413);
    expect(cards.list({ kinds: ['task'] })).toEqual([]);
  });

  it('403 without the action header; nothing is created', async () => {
    const { base, cards } = await start();
    const { 'X-Hub-Action': _x, ...noAction } = good(base);
    expect((await raw(base, 'POST', '/api/tasks', noAction, JSON.stringify(task))).status).toBe(403);
    expect(cards.list({ kinds: ['task'] })).toEqual([]);
  });

  it('GET /api/now reports no worker queue under the dashboard alone', async () => {
    const { base, cards } = await start({ config: { budgets: {} } as HubConfig });
    cards.createTask({ title: 'W', detail: '', runner: 'hub', source: 'owner', status: 'approved' });
    const r = await fetch(`${base}/api/now`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { workerQueue: boolean; waiting: { pickedUpBy: string }[] };
    expect(body.workerQueue).toBe(false);
    expect(body.waiting.map((w) => w.pickedUpBy)).toEqual(['hub worker']);
  });
});

describe('timeline route', () => {
  it('GET /api/timeline defaults to 6 h, accepts 24 and 168, and falls back to 6 for anything else', async () => {
    const { base } = await start({ config: { budgets: {} } as HubConfig });
    for (const [q, hours] of [['', 6], ['?hours=24', 24], ['?hours=168', 168], ['?hours=5', 6], ['?hours=abc', 6]] as const) {
      const r = await fetch(`${base}/api/timeline${q}`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { hours: number; jobs: unknown[]; lanes: unknown[] };
      expect(body.hours, q).toBe(hours);
      expect(body.jobs).toEqual([]);
    }
  });
});

describe('branches route', () => {
  it('GET /api/branches defaults to 7 days, accepts 24 and 0 (all), falls back to 168; lists card branches', async () => {
    const { base, cards } = await start();
    const c = cards.createTask({ title: 'Fix list', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'invoices' });
    for (const [q, hours] of [['', 168], ['?hours=24', 24], ['?hours=0', 0], ['?hours=5', 168], ['?hours=', 168], ['?hours=abc', 168]] as const) {
      const r = await fetch(`${base}/api/branches${q}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const body = (await r.json()) as { hours: number; rows: Array<{ id: string; stage: string; moduleName: string }>; git: { ok: boolean } };
      expect(body.hours, q).toBe(hours);
      expect(body.rows).toEqual([expect.objectContaining({ id: c.id, stage: 'queued', moduleName: 'Invoices' })]);
      expect(body).toHaveProperty('graph', null); // no git here: the diagram is left out
    }
  });
});

describe('delivery route', () => {
  it('GET /api/delivery defaults to 7d, accepts today, 30d and all, falls back to 7d; card figures without git', async () => {
    const { base, cards, db, trace } = await start();
    const c = cards.createTask({ title: 'Fix list', detail: '', runner: 'hub', source: 'owner', status: 'approved', moduleId: 'invoices' });
    cards.markRunning(c.id, trace.createRun('worker', `card ${c.id}`), 'hub/abcd1234-fix');
    cards.finish(c.id, 'done', 'branch hub/abcd1234-fix · checks passed · 1 file changed · not integrated (conflicts with hub/integration)');
    db.prepare('UPDATE approvals SET finished_at = ? WHERE id = ?').run('2026-10-28T14:00:00.000Z', c.id);
    for (const [q, period] of [['', '7d'], ['?period=today', 'today'], ['?period=30d', '30d'], ['?period=all', 'all'], ['?period=24h', '7d'], ['?period=x', '7d']] as const) {
      const r = await fetch(`${base}/api/delivery${q}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const body = (await r.json()) as { period: string; git: { ok: boolean }; open: { count: number; rows: Array<{ id: string; ageMs: number }> } };
      expect(body.period, q).toBe(period);
      expect(body.git.ok).toBe(false);
      expect(body.open.count).toBe(1);
      expect(body.open.rows[0]).toMatchObject({ id: c.id, ageMs: 3_600_000 });
    }
  });
});

describe('team route', () => {
  it('GET /api/team defaults to 24 h, accepts 6 and 168, and falls back to 24 for anything else', async () => {
    const { base } = await start();
    for (const [q, hours] of [['', 24], ['?hours=6', 6], ['?hours=168', 168], ['?hours=5', 24], ['?hours=abc', 24]] as const) {
      const r = await fetch(`${base}/api/team${q}`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { hours: number; nodes: Array<{ id: string }>; links: unknown[] };
      expect(body.hours, q).toBe(hours);
      expect(body.nodes.map((n) => n.id)).toEqual(['owner', 'schedule', 'reporter', 'board', 'claude-session']);
      expect(body.links).toEqual([]);
    }
  });
});

describe('team playback route', () => {
  it('GET /api/team/playback follows the team windows (default 24 h) and lists flows and calls', async () => {
    const { base } = await start();
    for (const [q, hours] of [['', 24], ['?hours=6', 6], ['?hours=168', 168], ['?hours=2', 24]] as const) {
      const r = await fetch(`${base}/api/team/playback${q}`);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ hours, flows: [], calls: [], truncated: false });
    }
    expect((await fetch(`${base}/api/team/other`)).status).toBe(404);
  });
});

describe('dashboard as its own process', () => {
  const good = (base: string) => ({ Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1' });

  it('reports the worker queue from workerAttached, for approvals and the Now strip', async () => {
    let attached = false;
    const { base, cards } = await start({}, undefined, { workerAttached: () => attached });
    const a = seedCard(cards);
    expect((await raw(base, 'POST', `/api/approvals/${a}/approve`, good(base))).body).toMatchObject({ queued: false });
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerQueue: false });
    attached = true;
    const b = seedCard(cards, 'fp2');
    expect((await raw(base, 'POST', `/api/approvals/${b}/approve`, good(base))).body).toMatchObject({ queued: true });
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerQueue: true });
  });

  it('409 paused while the hub waits out the usage limit', async () => {
    const { base } = await start({}, undefined, { startReview: () => ({ status: 'paused' }) });
    const r = await raw(base, 'POST', '/api/reviews/full', good(base));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'paused' });
  });

  it('409 no_service when the review request finds no hub serve', async () => {
    const { base } = await start({}, undefined, { startReview: () => ({ status: 'no_service' }) });
    const r = await raw(base, 'POST', '/api/reviews/light', good(base));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'no_service' });
  });
});

describe('worker halt', () => {
  const good = (base: string) => ({ Origin: base, Host: new URL(base).host, 'X-Hub-Action': '1' });

  it('/api/now shows the halt; POST /api/worker/resume clears it and kicks the queue', async () => {
    const onApproved = vi.fn();
    const { base, trace } = await start({}, onApproved);
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerHalt: null });
    trace.setState('worker_halt', JSON.stringify({ at: '2026-11-02T03:40:00.000Z', failures: 3, reason: 'Failed to authenticate' }));
    expect(await (await fetch(`${base}/api/now`)).json()).toMatchObject({ workerHalt: { failures: 3, reason: 'Failed to authenticate' } });
    expect((await raw(base, 'POST', '/api/worker/resume', { Origin: base, Host: new URL(base).host })).status).toBe(403);
    expect(trace.getState('worker_halt')).not.toBe('');
    const r = await raw(base, 'POST', '/api/worker/resume', good(base));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ resumed: true });
    expect(trace.getState('worker_halt')).toBe('');
    expect(onApproved).toHaveBeenCalledTimes(1);
  });
});

describe('supervisor banner route', () => {
  it('GET /api/supervisor returns the open alerts hub supervise recorded (none before its first run)', async () => {
    const { base, trace } = await start();
    const empty = await fetch(`${base}/api/supervisor`);
    expect(empty.headers.get('cache-control')).toBe('no-store');
    expect(await empty.json())
      .toEqual({ generatedAt: '2026-10-28T15:00:00.000Z', checkedAt: null, alerts: [], heartbeat: 'never' });
    const alert = { kind: 'halted', subject: 'worker', text: 'Worker halted after 3 failed cards', since: '2026-10-28T14:50:00.000Z' };
    trace.setState('supervisor_alerts', JSON.stringify({ checkedAt: '2026-10-28T14:55:00.000Z', alerts: [alert] }));
    expect(await (await fetch(`${base}/api/supervisor`)).json()).toEqual({
      generatedAt: '2026-10-28T15:00:00.000Z', checkedAt: '2026-10-28T14:55:00.000Z', alerts: [alert], heartbeat: 'ok',
    });
    expect((await fetch(`${base}/api/supervisor/x`)).status).toBe(404);
  });

  it('reports the supervisor heartbeat stale after 15 min without a run, even with no open alert', async () => {
    const { base, trace } = await start();
    trace.setState('supervisor_alerts', JSON.stringify({ checkedAt: '2026-10-28T14:44:59.000Z', alerts: [] }));
    expect(await (await fetch(`${base}/api/supervisor`)).json()).toMatchObject({ alerts: [], heartbeat: 'stale' });
  });
});
