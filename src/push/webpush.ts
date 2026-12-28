import { createECDH, createHmac, createCipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Web Push without a dependency: VAPID (RFC 8292) and the aes128gcm payload encryption (RFC 8291, RFC 8188), with
 * node:crypto. The push service (Google, Mozilla, Apple, Microsoft) only ever sees the encrypted payload.
 */

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (the browser's applicationServerKey). */
  publicKey: string;
  privateJwk: JsonWebKey;
}

export interface PushSubscriptionKeys {
  endpoint: string;
  /** The browser's P-256 public key, base64url (65 bytes). */
  p256dh: string;
  /** The browser's auth secret, base64url (16 bytes). */
  auth: string;
}

const VAPID_KEY = 'push_vapid';

/** The hub's VAPID key pair, made once and kept in hub_state (hub-wide, not per project). */
export function vapidKeys(db: DatabaseSync): VapidKeys {
  const row = db.prepare('SELECT value FROM hub_state WHERE key = ?').get(VAPID_KEY) as { value: string } | undefined;
  if (row) return JSON.parse(row.value) as VapidKeys;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(String(jwk.x), 'base64url'), Buffer.from(String(jwk.y), 'base64url')]);
  const keys: VapidKeys = { publicKey: pub.toString('base64url'), privateJwk: jwk };
  // Two processes making keys at once: the first insert wins and both read it back.
  db.prepare('INSERT OR IGNORE INTO hub_state (key, value) VALUES (?, ?)').run(VAPID_KEY, JSON.stringify(keys));
  return JSON.parse((db.prepare('SELECT value FROM hub_state WHERE key = ?').get(VAPID_KEY) as { value: string }).value) as VapidKeys;
}

/** Push services this hub sends to (https only); anything else is refused, so a subscription can't aim requests elsewhere. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];

export function isPushEndpoint(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port !== '' && u.port !== '443') || raw.length > 1024) return false;
  return PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

const b64 = (b: Buffer): string => b.toString('base64url');
const hmac = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest();

/** `Authorization: vapid t=<JWT>, k=<public key>` for one endpoint's origin, valid 12 h. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now: Date): string {
  const header = b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(now.getTime() / 1000) + 12 * 3600, sub: subject,
  })));
  const key = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64(signature)}, k=${keys.publicKey}`;
}

/**
 * The aes128gcm body for one subscription (one record: the payload, then the 0x02 delimiter). `salt` and `ephemeral`
 * are for tests; normally random.
 */
export function encryptPayload(
  payload: Buffer, sub: Pick<PushSubscriptionKeys, 'p256dh' | 'auth'>,
  opts: { salt?: Buffer; ephemeral?: ReturnType<typeof createECDH> } = {},
): Buffer {
  const uaPublic = Buffer.from(sub.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.auth, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length < 16) throw new Error('bad subscription keys');
  const ecdh = opts.ephemeral ?? createECDH('prime256v1');
  if (!opts.ephemeral) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  // RFC 8291 §3.4: IKM from the ECDH secret and the auth secret, bound to both public keys.
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

export interface PushMessage {
  title: string;
  body: string;
  /** Path on the dashboard to open on tap, e.g. `/?project=calc#approvals`. */
  url: string;
  /** Notifications with the same tag replace each other on the device. */
  tag: string;
}

/** Payloads stay well under the 4 KB push limit (after encryption overhead). */
export function messageBytes(m: PushMessage): Buffer {
  const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  return Buffer.from(JSON.stringify({ title: cut(m.title, 120), body: cut(m.body, 600), url: m.url.slice(0, 300), tag: m.tag.slice(0, 64) }));
}

export type PushOutcome = 'sent' | 'gone' | 'failed';

/** POST one encrypted message; 'gone' (404/410) means the subscription is dead and should be deleted. */
export async function sendPush(
  sub: PushSubscriptionKeys, message: PushMessage, keys: VapidKeys, subject: string, now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<{ outcome: PushOutcome; status: number }> {
  if (!isPushEndpoint(sub.endpoint)) return { outcome: 'gone', status: 0 };
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthorization(sub.endpoint, keys, subject, now),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(24 * 3600),
      Urgency: 'high',
    },
    body: new Uint8Array(encryptPayload(messageBytes(message), sub)),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  await res.arrayBuffer().catch(() => undefined);
  if (res.status === 404 || res.status === 410) return { outcome: 'gone', status: res.status };
  return { outcome: res.ok ? 'sent' : 'failed', status: res.status };
}
