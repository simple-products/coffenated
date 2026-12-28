import type http from 'node:http';
import { readJsonBody } from './body.js';
import {
  cookieToken, DEVICE_COOKIE, DEVICE_COOKIE_MAX_AGE, deviceName, type Device, type DeviceStore,
} from './devices.js';
import type { HomeReport } from './home.js';
import { parseSubscription, PushInputError, type PushSender } from '../push/push.js';

/**
 * The installable app's server side: who a request is (this machine, or a paired device through the HTTPS proxy),
 * pairing, devices, push subscriptions and the all-projects home.
 */
export interface AppDeps {
  devices: DeviceStore;
  /** Absent: push is off (no routes). */
  push?: PushSender;
  /** The proxy's https origin (config dashboard.remoteOrigin); null = this machine only, as before. */
  remoteOrigin: string | null;
  home?: (now: Date) => HomeReport;
}

/** This machine (loopback, not proxied) or a request through the proxy, with its paired device if any. */
export interface Access {
  local: boolean;
  device: Device | null;
}

/** Headers a reverse proxy adds: a loopback request carrying one came from elsewhere through a proxy. */
const FORWARDED = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'tailscale-user-login'];

/** Paths an unpaired remote device may load: the pairing page and the app's static files. */
export function isPublicPath(p: string): boolean {
  return p === '/pair' || p === '/api/pair' || p === '/manifest.webmanifest' || p === '/sw.js' || p.startsWith('/assets/');
}

/**
 * Who is asking, or why not: 'host' (a Host that is neither this machine nor the proxy's: DNS rebinding or a proxy
 * without remoteOrigin set).
 */
export function accessOf(req: http.IncomingMessage, localHost: boolean, app: AppDeps | undefined): Access | 'host' {
  const proxied = FORWARDED.some((h) => req.headers[h] !== undefined);
  if (localHost && !proxied) return { local: true, device: null };
  if (!app?.remoteOrigin) return 'host';
  const remoteHost = new URL(app.remoteOrigin).host;
  const fwdHost = req.headers['x-forwarded-host'];
  const host = req.headers.host;
  if (host !== remoteHost && (typeof fwdHost !== 'string' || fwdHost.split(',')[0]?.trim() !== remoteHost)) return 'host';
  const token = cookieToken(req.headers.cookie);
  return { local: false, device: token ? app.devices.authenticate(token) : null };
}

/** Writes need the custom header and the exact origin the page was served from (this machine's http, or the proxy's). */
export function sameOriginAction(req: http.IncomingMessage, access: Access, remoteOrigin: string | null): boolean {
  const { host, origin } = req.headers;
  if (req.headers['x-hub-action'] !== '1' || !origin) return false;
  return access.local ? (host !== undefined && origin === `http://${host}`) : origin === remoteOrigin;
}

type SendJson = (res: http.ServerResponse, status: number, value: unknown) => void;

const MAX_BODY = 8_192;
/** Wrong pairing codes allowed per window before /api/pair refuses everything for the rest of it. */
const PAIR_FAILURES = 20;
const PAIR_WINDOW_MS = 15 * 60 * 1000;
const DEVICE_REVOKE = /^\/api\/devices\/([0-9a-f]{8})\/revoke$/;

export interface AppRouteCtx {
  app: AppDeps;
  access: Access;
  sendJson: SendJson;
  now: () => Date;
  log: (line: string) => void;
}

const failures: { at: number; n: number } = { at: 0, n: 0 };

/** For tests: forget wrong pairing attempts. */
export function resetPairLimit(): void {
  failures.at = 0;
  failures.n = 0;
}

const cookie = (value: string, maxAge: number): string =>
  `${DEVICE_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

function discard(req: http.IncomingMessage): void {
  req.on('error', () => undefined);
  req.resume();
}

/** Handles the app's routes; false when the path is not one of them. */
export async function appRoute(p: string, req: http.IncomingMessage, res: http.ServerResponse, c: AppRouteCtx): Promise<boolean> {
  const { app, access, sendJson } = c;
  const post = req.method === 'POST';
  const deviceId = access.device?.id ?? 'local';
  const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): true => {
    if (post) discard(req);
    sendJson(res, status, { error, ...extra });
    return true;
  };
  const write = (): boolean => post && sameOriginAction(req, access, app.remoteOrigin);

  if (p === '/api/home' && app.home) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, 'method not allowed');
    sendJson(res, 200, app.home(c.now()));
    return true;
  }

  if (p === '/api/pair') {
    if (!write()) return refuse(post ? 403 : 405, post ? 'forbidden' : 'method not allowed');
    if (access.local) return refuse(409, 'local', { message: 'This machine needs no pairing. Open the dashboard through the private https address on the device.' });
    const at = c.now().getTime();
    if (at - failures.at > PAIR_WINDOW_MS) { failures.at = at; failures.n = 0; }
    if (failures.n >= PAIR_FAILURES) return refuse(429, 'too_many_attempts');
    const body = await readJsonBody(req, MAX_BODY);
    if (!body.ok || typeof body.value !== 'object' || body.value === null) return refuse(400, 'bad_request');
    const { code, name } = body.value as { code?: unknown; name?: unknown };
    const label = deviceName(name);
    if (typeof code !== 'string' || label === null) return refuse(400, 'bad_request');
    const paired = app.devices.pair(code, label);
    if (!paired) {
      failures.n += 1;
      return refuse(401, 'bad_code', { message: 'That code is wrong, used or expired. Make a new one on the hub machine.' });
    }
    c.log(`dashboard: paired device ${paired.device.name} (${paired.device.id})`);
    res.setHeader('Set-Cookie', cookie(paired.token, DEVICE_COOKIE_MAX_AGE));
    sendJson(res, 201, { device: paired.device });
    return true;
  }

  if (p === '/api/devices') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, 'method not allowed');
    sendJson(res, 200, {
      local: access.local, current: access.device?.id ?? null, remoteOrigin: app.remoteOrigin, devices: app.devices.list(),
      push: app.push ? app.push.subscriptions().map(({ deviceId: d, createdAt, lastOkAt }) => ({ deviceId: d, createdAt, lastOkAt })) : null,
    });
    return true;
  }

  if (p === '/api/devices/pair') {
    if (!write()) return refuse(post ? 403 : 405, post ? 'forbidden' : 'method not allowed');
    discard(req);
    // Only this machine mints pairing codes: a paired phone can't add more devices.
    if (!access.local) return refuse(403, 'local_only', { message: 'Pair new devices from the hub machine.' });
    if (!app.remoteOrigin) {
      return refuse(409, 'no_remote', { message: 'Set dashboard.remoteOrigin in the hub config to the private https address (see docs/app.md), then restart.' });
    }
    const pairing = app.devices.createPairing();
    sendJson(res, 201, { ...pairing, url: `${app.remoteOrigin}/pair#${pairing.code}` });
    return true;
  }

  const revoke = DEVICE_REVOKE.exec(p);
  if (revoke) {
    if (!write()) return refuse(post ? 403 : 405, post ? 'forbidden' : 'method not allowed');
    discard(req);
    const id = revoke[1] as string;
    if (!app.devices.revoke(id)) return refuse(404, 'not_found');
    c.log(`dashboard: device ${id} revoked`);
    if (access.device?.id === id) res.setHeader('Set-Cookie', cookie('', 0));
    sendJson(res, 200, { revoked: id });
    return true;
  }

  if (p.startsWith('/api/push') && app.push) {
    const push = app.push;
    if (p === '/api/push') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405, 'method not allowed');
      const mine = push.subscriptions().filter((s) => s.deviceId === deviceId).map((s) => s.endpoint);
      sendJson(res, 200, { publicKey: push.publicKey(), endpoints: mine });
      return true;
    }
    if (p === '/api/push/subscribe' || p === '/api/push/unsubscribe') {
      if (!write()) return refuse(post ? 403 : 405, post ? 'forbidden' : 'method not allowed');
      const body = await readJsonBody(req, MAX_BODY);
      if (!body.ok) return refuse(body.status === 413 ? 413 : 400, 'bad_request');
      if (p === '/api/push/unsubscribe') {
        const endpoint = (body.value as { endpoint?: unknown } | null)?.endpoint;
        if (typeof endpoint !== 'string') return refuse(400, 'bad_request');
        sendJson(res, 200, { removed: push.unsubscribe(deviceId, endpoint) });
        return true;
      }
      try {
        push.subscribe(deviceId, parseSubscription(body.value));
      } catch (err) {
        if (err instanceof PushInputError) return refuse(400, 'bad_request', { message: err.message });
        throw err;
      }
      sendJson(res, 201, { subscribed: true });
      return true;
    }
    if (p === '/api/push/test') {
      if (!write()) return refuse(post ? 403 : 405, post ? 'forbidden' : 'method not allowed');
      discard(req);
      const sent = await push.test(deviceId, {
        title: 'Development Hub', body: 'Notifications work on this device.', url: '/#home', tag: 'test',
      });
      sendJson(res, 200, { sent });
      return true;
    }
  }
  return false;
}
