import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/**
 * Devices paired with the dashboard for use away from this machine (a phone over a private HTTPS proxy such as
 * `tailscale serve`). A pairing code is made on this machine, typed or opened on the device once, and traded for a
 * long random token kept in an HttpOnly cookie; the database keeps only hashes of both.
 */
export interface Device {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface Pairing {
  /** `XXXX-XXXX`, shown once. */
  code: string;
  expiresAt: string;
}

export interface DeviceStore {
  /** A new one-time pairing code, valid for PAIRING_MS. */
  createPairing(): Pairing;
  /** Trade a pairing code for a device and its token; null when the code is unknown, used or expired. */
  pair(code: string, name: string): { device: Device; token: string } | null;
  /** The device a cookie token names, or null. Updates last seen at most once a minute. */
  authenticate(token: string): Device | null;
  list(): Device[];
  /** Forget a device and its push subscriptions; false when there is none. */
  revoke(id: string): boolean;
}

export const PAIRING_MS = 10 * 60 * 1000;
export const DEVICE_COOKIE = 'hub_device';
/** Cookie lifetime: a year; a revoked device is refused at once whatever its cookie says. */
export const DEVICE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const TOKEN_PREFIX = 'hubd_';
/** No 0/O, 1/I/L: codes are typed on a phone. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const SEEN_EVERY_MS = 60_000;

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Upper-case, no separators or spaces; null when it cannot be a code. */
export function normalizeCode(raw: string): string | null {
  const c = raw.toUpperCase().replace(/[\s-]/g, '');
  return c.length === 8 && [...c].every((ch) => ALPHABET.includes(ch)) ? c : null;
}

/** 1–40 printable characters, trimmed; a default when empty. */
export function deviceName(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'Phone';
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name.length >= 1 && name.length <= 40 ? name : null;
}

const toDevice = (r: Record<string, unknown>): Device => ({
  id: String(r.id), name: String(r.name), createdAt: String(r.created_at),
  lastSeenAt: typeof r.last_seen_at === 'string' ? r.last_seen_at : null,
});

export function createDeviceStore(db: DatabaseSync, now: () => Date = () => new Date()): DeviceStore {
  return {
    createPairing() {
      const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
      const at = now().getTime();
      db.prepare('DELETE FROM device_pairings WHERE expires_at < ?').run(new Date(at - PAIRING_MS).toISOString());
      const expiresAt = new Date(at + PAIRING_MS).toISOString();
      db.prepare('INSERT INTO device_pairings (code_hash, expires_at) VALUES (?, ?)').run(sha(raw), expiresAt);
      return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
    },
    pair(code, name) {
      const c = normalizeCode(code);
      if (!c) return null;
      const at = now().toISOString();
      // One statement claims the code, so two devices racing with the same code cannot both pair.
      const claimed = db.prepare('UPDATE device_pairings SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?')
        .run(at, sha(c), at);
      if (Number(claimed.changes) !== 1) return null;
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const id = randomUUID().slice(0, 8);
      db.prepare('INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, sha(token), at, at);
      return { device: { id, name, createdAt: at, lastSeenAt: at }, token };
    },
    authenticate(token) {
      if (!token.startsWith(TOKEN_PREFIX) || token.length > 100) return null;
      const hash = sha(token);
      const row = db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(hash) as Record<string, unknown> | undefined;
      // The lookup is by hash, so the comparison below only guards against a collation surprise.
      if (!row || !timingSafeEqual(Buffer.from(String(row.token_hash)), Buffer.from(hash))) return null;
      const device = toDevice(row);
      const at = now();
      if (!device.lastSeenAt || at.getTime() - Date.parse(device.lastSeenAt) > SEEN_EVERY_MS) {
        db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(at.toISOString(), device.id);
        device.lastSeenAt = at.toISOString();
      }
      return device;
    },
    list() {
      return (db.prepare('SELECT * FROM devices ORDER BY created_at').all() as Record<string, unknown>[]).map(toDevice);
    },
    revoke(id) {
      const gone = db.prepare('DELETE FROM devices WHERE id = ?').run(id);
      if (Number(gone.changes) === 0) return false;
      db.prepare('DELETE FROM push_subscriptions WHERE device_id = ?').run(id);
      return true;
    },
  };
}

/** The device cookie's value from a Cookie header, or null. */
export function cookieToken(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === DEVICE_COOKIE) return v.join('=') || null;
  }
  return null;
}
