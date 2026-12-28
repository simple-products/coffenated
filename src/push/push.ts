import type { DatabaseSync } from 'node:sqlite';
import type { Card } from '../approvals/cardStore.js';
import type { OpenAlert } from '../supervisor/alerts.js';
import { ALERT_TITLE, type Notifier } from '../telegram/notifier.js';
import {
  isPushEndpoint, sendPush, vapidKeys, type PushMessage, type PushSubscriptionKeys,
} from './webpush.js';

/** A browser that asked for notifications: `deviceId` is a paired device's id, or 'local' for this machine. */
export interface PushSubscriptionInfo {
  endpoint: string;
  deviceId: string;
  createdAt: string;
  lastOkAt: string | null;
  failures: number;
}

export interface PushSender {
  /** The applicationServerKey browsers subscribe with. */
  publicKey(): string;
  /** Add or move a subscription (same endpoint again replaces its keys and device). Throws PushInputError. */
  subscribe(deviceId: string, sub: PushSubscriptionKeys): void;
  /** Forget one subscription, only if it belongs to `deviceId`. */
  unsubscribe(deviceId: string, endpoint: string): boolean;
  subscriptions(): PushSubscriptionInfo[];
  /** Send to every subscription, once ever per kind+ref; resolves to how many devices got it. Never throws. */
  notify(kind: string, ref: string, message: PushMessage): Promise<number>;
  /** Send now to one device's subscriptions (or all), without the once-only record; for "send a test". */
  test(deviceId: string | null, message: PushMessage): Promise<number>;
}

export class PushInputError extends Error {}

/** A dead subscription is dropped after this many failed sends in a row (404/410 drops it at once). */
const MAX_FAILURES = 10;

/** The VAPID contact: the configured one, else the proxy's origin, else a placeholder the push services accept. */
export function pushSubject(dashboard: { remoteOrigin?: string | null; pushSubject?: string | undefined }): string {
  return dashboard.pushSubject ?? dashboard.remoteOrigin ?? 'mailto:hub@example.com';
}

/** A project's display name for notices (its id when unknown). */
export function projectNames(db: DatabaseSync): (id: string) => string {
  const q = db.prepare('SELECT name FROM projects WHERE id = ?');
  return (id) => {
    const r = q.get(id) as { name?: string } | undefined;
    return typeof r?.name === 'string' && r.name !== '' ? r.name : id;
  };
}

export interface PushDeps {
  db: DatabaseSync;
  /** VAPID `sub` claim: a mailto: or https: URL the push services can reach the owner by. */
  subject: string;
  log: (line: string) => void;
  fetch?: typeof fetch;
  now?: () => Date;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

/** A browser's PushSubscription JSON (`{ endpoint, keys: { p256dh, auth } }`), checked; throws PushInputError. */
export function parseSubscription(v: unknown): PushSubscriptionKeys {
  if (typeof v !== 'object' || v === null) throw new PushInputError('expected a subscription object');
  const { endpoint, keys } = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof endpoint !== 'string' || !isPushEndpoint(endpoint)) throw new PushInputError('not a known push service endpoint');
  const p256dh = keys?.p256dh;
  const auth = keys?.auth;
  if (typeof p256dh !== 'string' || !B64URL.test(p256dh) || Buffer.from(p256dh, 'base64url').length !== 65) throw new PushInputError('bad p256dh key');
  if (typeof auth !== 'string' || !B64URL.test(auth) || Buffer.from(auth, 'base64url').length !== 16) throw new PushInputError('bad auth secret');
  return { endpoint, p256dh, auth };
}

export function createPushSender(d: PushDeps): PushSender {
  const now = d.now ?? (() => new Date());
  const keys = () => vapidKeys(d.db);

  async function deliver(rows: Record<string, unknown>[], message: PushMessage): Promise<number> {
    let sent = 0;
    const k = keys();
    await Promise.all(rows.map(async (r) => {
      const sub = { endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth) };
      const host = (() => { try { return new URL(sub.endpoint).hostname; } catch { return '?'; } })();
      try {
        const { outcome, status } = await sendPush(sub, message, k, d.subject, now(), d.fetch);
        if (outcome === 'sent') {
          sent += 1;
          d.db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE endpoint = ?').run(now().toISOString(), sub.endpoint);
        } else if (outcome === 'gone') {
          d.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(sub.endpoint);
          d.log(`push: a subscription at ${host} expired (${status}); removed`);
        } else {
          failed(sub.endpoint);
          d.log(`push: ${host} answered ${status}`);
        }
      } catch (err) {
        failed(sub.endpoint);
        d.log(`push: sending to ${host} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }));
    return sent;
  }

  function failed(endpoint: string): void {
    d.db.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = ?').run(endpoint);
    d.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND failures >= ?').run(endpoint, MAX_FAILURES);
  }

  return {
    publicKey: () => keys().publicKey,
    subscribe(deviceId, sub) {
      const s = parseSubscription({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } });
      d.db.prepare(`INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth, failures = 0`)
        .run(s.endpoint, deviceId, s.p256dh, s.auth, now().toISOString());
    },
    unsubscribe(deviceId, endpoint) {
      return Number(d.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND device_id = ?').run(endpoint, deviceId).changes) > 0;
    },
    subscriptions() {
      return (d.db.prepare('SELECT endpoint, device_id, created_at, last_ok_at, failures FROM push_subscriptions ORDER BY created_at').all() as Record<string, unknown>[])
        .map((r) => ({
          endpoint: String(r.endpoint), deviceId: String(r.device_id), createdAt: String(r.created_at),
          lastOkAt: typeof r.last_ok_at === 'string' ? r.last_ok_at : null, failures: Number(r.failures),
        }));
    },
    async notify(kind, ref, message) {
      try {
        const rows = d.db.prepare('SELECT * FROM push_subscriptions').all() as Record<string, unknown>[];
        if (rows.length === 0) return 0;
        const claimed = d.db.prepare('INSERT OR IGNORE INTO push_sent (kind, ref, sent_at) VALUES (?, ?, ?)').run(kind, ref, now().toISOString());
        if (Number(claimed.changes) === 0) return 0;
        return await deliver(rows, message);
      } catch (err) {
        d.log(`push: ${kind} ${ref} failed: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
      }
    },
    async test(deviceId, message) {
      const rows = (deviceId === null
        ? d.db.prepare('SELECT * FROM push_subscriptions').all()
        : d.db.prepare('SELECT * FROM push_subscriptions WHERE device_id = ?').all(deviceId)) as Record<string, unknown>[];
      return deliver(rows, message);
    },
  };
}

const firstLine = (s: string | null | undefined): string => (s ?? '').split('\n').find((l) => l.trim() !== '')?.trim() ?? '';

/** What a card's notice opens: its project's Work tab. */
const workUrl = (projectId: string): string => `/?project=${encodeURIComponent(projectId)}#approvals`;

/**
 * The Telegram notifier plus push for what needs the owner: a card waiting for a decision, a failed card, a usage-limit
 * pause, a supervisor alert. Push never delays or breaks the Telegram side.
 */
export function withPush(inner: Notifier, push: PushSender, projectName: (id: string) => string = (id) => id): Notifier {
  // Sent alongside the Telegram notice and awaited with it, so a one-shot CLI process doesn't exit before the push is out.
  const both = async (kind: string, ref: string, m: PushMessage, tg: () => Promise<void>): Promise<void> => {
    await Promise.all([push.notify(kind, ref, m), tg()]);
  };
  return {
    ...inner,
    cardOpened: (c: Card) => both('card', c.id, {
      title: `${c.release ? 'Release' : 'Approval'} needed · ${projectName(c.projectId)}`,
      body: `${c.title}${c.severity && c.severity !== 'info' ? ` (${c.severity})` : ''}`, url: workUrl(c.projectId), tag: `card-${c.id}`,
    }, () => inner.cardOpened(c)),
    workerResult: (c: Card) => (c.status !== 'failed' ? inner.workerResult(c) : both('failed', c.id, {
      title: `Card failed · ${projectName(c.projectId)}`, body: `${c.title}\n${firstLine(c.result)}`, url: workUrl(c.projectId), tag: `card-${c.id}`,
    }, () => inner.workerResult(c))),
    paused: (untilMs: number) => both('paused', String(untilMs), {
      title: 'Hub paused: usage limit', body: `Work resumes at ${new Date(untilMs).toLocaleTimeString()}.`, url: '/#home', tag: 'paused',
    }, () => inner.paused(untilMs)),
    supervisorAlert: (a: OpenAlert) => both('alert', `${a.kind}:${a.subject}@${a.since}`, {
      title: ALERT_TITLE[a.kind], body: a.text, url: '/#home', tag: `alert-${a.kind}`,
    }, () => inner.supervisorAlert(a)),
  };
}

/** A conventions proposal waits for the owner (Projects tab). */
export function conventionsMessage(projectId: string, projectName: string, changes: number): PushMessage {
  return {
    title: `Conventions to review · ${projectName}`,
    body: `${changes} proposed change${changes === 1 ? '' : 's'} learned from your feedback.`,
    url: `/?project=${encodeURIComponent(projectId)}#projects`, tag: `conventions-${projectId}`,
  };
}
