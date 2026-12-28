import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDashboardServer } from '../src/dashboard/server.js';
import { createDeviceStore, normalizeCode, PAIRING_MS } from '../src/dashboard/devices.js';
import { resetPairLimit } from '../src/dashboard/appRoutes.js';
import { buildHome } from '../src/dashboard/home.js';
import { createRedactor } from '../src/redact.js';
import { openDatabase, createTraceStore } from '../src/store/traceStore.js';
import { createReviewStore } from '../src/store/reviewStore.js';
import { createOpsReads } from '../src/store/opsReads.js';
import { createCardStore, type Card } from '../src/approvals/cardStore.js';
import type { HubConfig } from '../src/types.js';
import { encryptPayload, isPushEndpoint, vapidAuthorization, vapidKeys } from '../src/push/webpush.js';
import { createPushSender, parseSubscription, PushInputError, withPush } from '../src/push/push.js';
import type { Notifier } from '../src/telegram/notifier.js';
import { loadConfig } from '../src/config.js';

const ORIGIN = 'https://hub.tail0000.ts.net';
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); })));
});
beforeEach(() => resetPairLimit());

/** A browser's push keys, and how it decrypts what the hub sends (RFC 8291 receiver side). */
function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = Buffer.from('0123456789abcdef');
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
  const decrypt = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    const idlen = body[20] as number;
    const asPublic = body.subarray(21, 21 + idlen);
    const ct = body.subarray(21 + idlen);
    const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
    const shared = ecdh.computeSecret(asPublic);
    const ikm = hmac(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic, Buffer.from([1])]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
    return plain.subarray(0, plain.length - 1).toString();
  };
  return { keys, decrypt };
}

describe('device pairing', () => {
  it('a code pairs one device once, before it expires; the token signs in until revoked', () => {
    const db = openDatabase(':memory:');
    let t = Date.parse('2026-12-06T10:00:00Z');
    const store = createDeviceStore(db, () => new Date(t));
    const { code } = store.createPairing();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(store.pair('WRONG-CODE', 'x')).toBeNull();
    const paired = store.pair(code.toLowerCase().replace('-', ' '), 'Phone');
    expect(paired?.token).toMatch(/^hubd_/);
    expect(store.pair(code, 'Second')).toBeNull(); // single use
    expect(store.authenticate(paired!.token)?.name).toBe('Phone');
    expect(store.authenticate('hubd_nope')).toBeNull();
    expect(JSON.stringify(db.prepare('SELECT * FROM devices').all())).not.toContain(paired!.token);
    const late = store.createPairing();
    t += PAIRING_MS + 1;
    expect(store.pair(late.code, 'Late')).toBeNull();
    db.prepare("INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, created_at) VALUES ('https://fcm.googleapis.com/x', ?, 'k', 'a', 'now')").run(paired!.device.id);
    expect(store.revoke(paired!.device.id)).toBe(true);
    expect(store.authenticate(paired!.token)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get()).toEqual({ n: 0 });
    expect(normalizeCode('abcd-0000')).toBeNull(); // 0 is not in the alphabet
  });
});

describe('web push', () => {
  it('encrypts so the browser decrypts it (RFC 8291), and signs a VAPID JWT for the endpoint origin', () => {
    const db = openDatabase(':memory:');
    const b = browser();
    expect(b.decrypt(encryptPayload(Buffer.from('{"title":"hi"}'), b.keys))).toBe('{"title":"hi"}');
    const keys = vapidKeys(db);
    expect(vapidKeys(db).publicKey).toBe(keys.publicKey); // made once
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:a@example.com', new Date('2026-12-06T10:00:00Z'));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(m[4]).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(m[2]!, 'base64url').toString())).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:a@example.com' });
    const { d: _d, ...pub } = keys.privateJwk;
    expect(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: createPublicKey({ key: pub, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url'))).toBe(true);
  });

  it('sends only to known push services over https', () => {
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(true);
    expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true);
    expect(isPushEndpoint('https://wns2-par02p.notify.windows.com/w/?token=x')).toBe(true);
    for (const bad of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://127.0.0.1/x', 'https://u:p@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x']) {
      expect(isPushEndpoint(bad), bad).toBe(false);
    }
    const b = browser();
    expect(() => parseSubscription({ endpoint: 'https://evil.example/x', keys: b.keys })).toThrow(PushInputError);
    expect(() => parseSubscription({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'short', auth: b.keys.auth } })).toThrow(PushInputError);
  });

  it('notify sends once per kind+ref, drops gone subscriptions, and the payload decrypts on the device', async () => {
    const db = openDatabase(':memory:');
    const b = browser();
    const bodies: string[] = [];
    let status = 201;
    const fetchFake = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://fcm.googleapis.com/fcm/send/abc');
      expect((init?.headers as Record<string, string>)['Content-Encoding']).toBe('aes128gcm');
      bodies.push(b.decrypt(Buffer.from(init?.body as Uint8Array)));
      return new Response(null, { status });
    });
    const push = createPushSender({ db, subject: 'mailto:a@example.com', log: () => undefined, fetch: fetchFake as unknown as typeof fetch });
    push.subscribe('local', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...b.keys });
    const msg = { title: 'Approval needed · calc', body: 'Add multiply', url: '/?project=calc#approvals', tag: 'card-1' };
    expect(await push.notify('card', '1', msg)).toBe(1);
    expect(await push.notify('card', '1', msg)).toBe(0); // once
    expect(JSON.parse(bodies[0]!)).toEqual(msg);
    status = 410;
    expect(await push.test(null, msg)).toBe(0);
    expect(push.subscriptions()).toEqual([]);
  });

  it('withPush pushes a waiting card and a failed card next to the Telegram notice, not a done one', async () => {
    const sent: { kind: string; ref: string; title: string; url: string }[] = [];
    const push = { notify: async (kind: string, ref: string, m: { title: string; url: string }) => { sent.push({ kind, ref, title: m.title, url: m.url }); return 1; } };
    const calls = new Map<PropertyKey, ReturnType<typeof vi.fn>>();
    const inner = new Proxy({}, {
      get: (_t, k) => {
        if (!calls.has(k)) calls.set(k, vi.fn(async () => undefined));
        return calls.get(k);
      },
    }) as unknown as Notifier;
    const n = withPush(inner, push as never, (id) => (id === 'calc' ? 'Tiny Calc' : id));
    const card = { id: 'c1', projectId: 'calc', title: 'Add multiply', status: 'open', severity: 'info', release: null, result: null } as unknown as Card;
    await n.cardOpened(card);
    await n.workerResult({ ...card, status: 'done' });
    await n.workerResult({ ...card, status: 'failed', result: 'checks failed\nmore' });
    expect(sent).toEqual([
      { kind: 'card', ref: 'c1', title: 'Approval needed · Tiny Calc', url: '/?project=calc#approvals' },
      { kind: 'failed', ref: 'c1', title: 'Card failed · Tiny Calc', url: '/?project=calc#approvals' },
    ]);
    expect(inner.cardOpened).toHaveBeenCalledTimes(1);
  });
});

describe('dashboard through the private https proxy', () => {
  async function start(remoteOrigin: string | null) {
    const root = mkdtempSync(path.join(tmpdir(), 'app-'));
    const publicDir = path.join(root, 'public');
    mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
    writeFileSync(path.join(publicDir, 'index.html'), '<html>INDEX</html>');
    writeFileSync(path.join(publicDir, 'pair.html'), '<html>PAIR</html>');
    writeFileSync(path.join(publicDir, 'sw.js'), 'self;');
    writeFileSync(path.join(publicDir, 'manifest.webmanifest'), '{}');
    writeFileSync(path.join(publicDir, 'assets', 'app.js'), 'x');
    const db = openDatabase(':memory:');
    const redactor = createRedactor([]);
    const cards = createCardStore(db, redactor);
    const devices = createDeviceStore(db);
    const push = createPushSender({ db, subject: 'mailto:a@example.com', log: () => undefined, fetch: (async () => new Response(null, { status: 201 })) as unknown as typeof fetch });
    const server = createDashboardServer({
      config: { observedRepoPath: root } as HubConfig, review: createReviewStore(db, redactor), ops: createOpsReads(db),
      trace: createTraceStore(db, redactor), modules: [], cards, exec: async () => ({ stdout: '' }), publicDir,
      log: () => undefined, app: { devices, push, remoteOrigin, home: (now) => buildHome(db, now) },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const req = (method: string, p: string, headers: http.OutgoingHttpHeaders = {}, body?: string) =>
      new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
          let data = '';
          res.on('data', (c) => { data += String(c); });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
        });
        r.on('error', reject);
        r.end(body);
      });
    // What `tailscale serve` sends: the public Host plus forwarding headers, from loopback.
    const proxied = { Host: new URL(ORIGIN).host, 'X-Forwarded-For': '100.64.0.7', 'X-Forwarded-Proto': 'https' };
    return { req, proxied, devices, db, port };
  }

  it('without remoteOrigin a proxied request is refused, even with a loopback Host', async () => {
    const { req, port } = await start(null);
    expect((await req('GET', '/api/overview', { 'X-Forwarded-For': '100.64.0.7' })).status).toBe(403);
    expect((await req('GET', '/api/overview', { Host: `localhost:${port}` })).status).toBe(200);
  });

  it('an unpaired device gets only the pairing page and static files; pairing sets the cookie that opens the rest', async () => {
    const { req, proxied, devices } = await start(ORIGIN);
    const root = await req('GET', '/', proxied);
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe('/pair');
    expect((await req('GET', '/api/overview', proxied)).status).toBe(401);
    expect((await req('GET', '/api/home', proxied)).status).toBe(401);
    expect((await req('GET', '/pair', proxied)).body).toContain('PAIR');
    expect((await req('GET', '/sw.js', proxied)).headers['content-type']).toContain('javascript');
    expect((await req('GET', '/manifest.webmanifest', proxied)).headers['content-type']).toContain('manifest+json');
    expect((await req('GET', '/api/overview', { ...proxied, Host: 'evil.example' })).status).toBe(403);

    const { code } = devices.createPairing();
    const json = { 'Content-Type': 'application/json', 'X-Hub-Action': '1' };
    // Wrong origin (a page elsewhere): refused before the code is looked at.
    expect((await req('POST', '/api/pair', { ...proxied, ...json, Origin: 'https://evil.example' }, JSON.stringify({ code, name: 'Phone' }))).status).toBe(403);
    expect((await req('POST', '/api/pair', { ...proxied, ...json, Origin: ORIGIN }, JSON.stringify({ code: 'AAAA-BBBB', name: 'Phone' }))).status).toBe(401);
    const paired = await req('POST', '/api/pair', { ...proxied, ...json, Origin: ORIGIN }, JSON.stringify({ code, name: 'Phone' }));
    expect(paired.status).toBe(201);
    const setCookie = String(paired.headers['set-cookie']);
    expect(setCookie).toMatch(/^hub_device=hubd_[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000$/);
    const cookie = setCookie.split(';')[0]!;
    const signed = { ...proxied, Cookie: cookie };
    expect((await req('GET', '/api/overview', signed)).status).toBe(200);
    expect((await req('GET', '/', signed)).body).toContain('INDEX');
    const home = JSON.parse((await req('GET', '/api/home', signed)).body);
    expect(home.attention).toEqual({ waiting: 0, failed: 0, proposals: 0 });

    // Writes from the device need the proxy's origin; only this machine makes pairing codes.
    expect((await req('POST', '/api/devices/pair', { ...signed, 'X-Hub-Action': '1', Origin: ORIGIN })).status).toBe(403);
    expect((await req('POST', '/api/worker/resume', { ...signed, 'X-Hub-Action': '1', Origin: `http://127.0.0.1` })).status).toBe(403);
    expect((await req('POST', '/api/worker/resume', { ...signed, 'X-Hub-Action': '1', Origin: ORIGIN })).status).toBe(200);

    const list = JSON.parse((await req('GET', '/api/devices', signed)).body);
    expect(list).toMatchObject({ local: false, remoteOrigin: ORIGIN, devices: [{ name: 'Phone' }] });
    expect(list.current).toBe(list.devices[0].id);
    const revoked = await req('POST', `/api/devices/${list.current}/revoke`, { ...signed, 'X-Hub-Action': '1', Origin: ORIGIN });
    expect(revoked.status).toBe(200);
    expect(String(revoked.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await req('GET', '/api/overview', signed)).status).toBe(401);
  });

  it('this machine makes pairing codes; push subscriptions are checked and belong to the device that made them', async () => {
    const { req, port } = await start(ORIGIN);
    const local = { Origin: `http://127.0.0.1:${port}`, 'X-Hub-Action': '1' };
    const made = await req('POST', '/api/devices/pair', local);
    expect(made.status).toBe(201);
    const p = JSON.parse(made.body);
    expect(p.url).toBe(`${ORIGIN}/pair#${p.code}`);
    expect((await req('POST', '/api/pair', { ...local, 'Content-Type': 'application/json' }, JSON.stringify({ code: p.code }))).status).toBe(409);

    const b = browser();
    const json = { ...local, 'Content-Type': 'application/json' };
    expect((await req('POST', '/api/push/subscribe', json, JSON.stringify({ endpoint: 'https://evil.example/x', keys: b.keys }))).status).toBe(400);
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    expect((await req('POST', '/api/push/subscribe', json, JSON.stringify({ endpoint, keys: b.keys }))).status).toBe(201);
    const info = JSON.parse((await req('GET', '/api/push')).body);
    expect(info.endpoints).toEqual([endpoint]);
    expect(info.publicKey).toMatch(/^[\w-]{87}$/);
    expect(JSON.parse((await req('POST', '/api/push/test', local)).body)).toEqual({ sent: 1 });
    expect(JSON.parse((await req('POST', '/api/push/unsubscribe', json, JSON.stringify({ endpoint }))).body)).toEqual({ removed: true });
  });

  it('stops answering pairing attempts after too many wrong codes', async () => {
    const { req, proxied } = await start(ORIGIN);
    const h = { ...proxied, 'Content-Type': 'application/json', 'X-Hub-Action': '1', Origin: ORIGIN };
    for (let i = 0; i < 20; i++) expect((await req('POST', '/api/pair', h, JSON.stringify({ code: 'AAAA-BBBB' }))).status).toBe(401);
    expect((await req('POST', '/api/pair', h, JSON.stringify({ code: 'AAAA-BBBB' }))).status).toBe(429);
  });
});

describe('home', () => {
  it('counts what waits for the owner per project, needs first', () => {
    const db = openDatabase(':memory:');
    db.prepare("UPDATE projects SET repo_url = 'https://example.com/app.git' WHERE id = 'example'").run();
    const now = new Date('2026-12-06T10:00:00Z');
    db.prepare("INSERT INTO projects (id, name, repo_url, created_at, settings_json) VALUES ('calc', 'Tiny Calc', 'https://example.com/calc.git', 'x', '{\"priority\":\"P1\"}')").run();
    const ins = db.prepare(`INSERT INTO approvals (id, kind, fingerprint, project_id, module_id, severity, title, detail, worker_role, status, created_at, finished_at)
      VALUES (?1, 'task', ?1, ?2, 'm', 'info', 't', 'd', 'fixer', ?3, ?4, ?5)`);
    ins.run('a', 'calc', 'open', '2026-12-06T08:00:00Z', null);
    ins.run('b', 'calc', 'failed', '2026-12-06T08:00:00Z', '2026-12-06T09:00:00Z');
    ins.run('c', 'calc', 'failed', '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z');
    ins.run('d', 'example', 'done', '2026-12-06T08:00:00Z', '2026-12-06T09:30:00Z');
    db.prepare("INSERT INTO convention_proposals (id, project_id, status, conventions, changes_json, created_at) VALUES ('p', 'calc', 'proposed', '', '[]', 'x')").run();
    const home = buildHome(db, now);
    expect(home.projects.map((p) => p.id)).toEqual(['calc', 'example']);
    expect(home.projects[0]).toMatchObject({ waitingForOwner: 1, failed24h: 1, proposals: 1, waitingSince: '2026-12-06T08:00:00Z', priority: 'P1' });
    expect(home.projects[1]).toMatchObject({ done24h: 1, failed24h: 0 });
    expect(home.attention).toEqual({ waiting: 1, failed: 1, proposals: 1 });
    expect(home.hub).toMatchObject({ scheduler: false, workerSlots: 1, nodesOnline: 0, running: 0, queued: 0, pausedUntil: null });
  });

  it('hub status: shared slots, online nodes, scheduler heartbeat, usage pause', () => {
    const db = openDatabase(':memory:');
    db.prepare("UPDATE projects SET repo_url = 'https://example.com/app.git' WHERE id = 'example'").run();
    const now = new Date('2026-12-06T10:00:00Z');
    db.prepare("INSERT INTO projects (id, name, repo_url, created_at, settings_json) VALUES ('calc', 'Tiny Calc', 'https://example.com/calc.git', 'x', '{}')").run();
    const ins = db.prepare(`INSERT INTO approvals (id, kind, fingerprint, project_id, module_id, severity, title, detail, worker_role, status, created_at)
      VALUES (?1, 'task', ?1, ?2, 'm', 'info', 't', 'd', 'fixer', ?3, 'x')`);
    ins.run('a', 'calc', 'running');
    ins.run('b', 'calc', 'approved');
    ins.run('c', 'example', 'approved');
    const node = db.prepare("INSERT INTO nodes (id, name, token_hash, capabilities_json, last_seen_at, created_at) VALUES (?1, ?1, ?1, ?2, ?3, 'x')");
    node.run('n1', '{"slots":2}', '2026-12-06T09:59:30Z');
    node.run('n2', '{"slots":3}', '2026-12-06T09:00:00Z'); // offline
    const state = db.prepare('INSERT INTO hub_state (key, value) VALUES (?, ?)');
    state.run('serve_heartbeat', '2026-12-06T09:59:50Z');
    state.run('paused_until', String(now.getTime() + 60_000));
    expect(buildHome(db, now, { workerSlots: 2 }).hub).toEqual({
      scheduler: true, workerSlots: 2, nodesOnline: 1, nodeSlots: 2, running: 1, queued: 2, busyProjects: 2,
      pausedUntil: '2026-12-06T10:01:00.000Z', sandboxNeeded: false,
    });
  });

  it('a fresh install: the placeholder project has no repository, and off macOS the sandbox is still to choose', () => {
    const db = openDatabase(':memory:');
    const config = { projectId: 'example', observedRemote: null, observedRepoPath: '/nowhere', sandbox: undefined };
    const home = buildHome(db, new Date('2026-12-06T10:00:00Z'), { config, platform: 'win32' });
    expect(home.projects.find((p) => p.id === 'example')?.hasRepository).toBe(false);
    expect(home.hub.sandboxNeeded).toBe(true);
    expect(buildHome(db, new Date(), { config: { ...config, sandbox: 'none' }, platform: 'win32' }).hub.sandboxNeeded).toBe(false);
  });
});

describe('config', () => {
  it('remoteOrigin must be a bare https origin', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cfg-'));
    const write = (remoteOrigin: unknown) => {
      const f = path.join(dir, 'hub.config.json');
      writeFileSync(f, JSON.stringify({ observedRepoPath: 'repo', sandbox: 'none', dashboard: { remoteOrigin } }));
      return f;
    };
    expect(loadConfig(write(ORIGIN)).dashboard.remoteOrigin).toBe(ORIGIN);
    for (const bad of ['http://hub.example', `${ORIGIN}/app`, 'hub.example']) expect(() => loadConfig(write(bad)), bad).toThrow(/remoteOrigin/);
  });
});
