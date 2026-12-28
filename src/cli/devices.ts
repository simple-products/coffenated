import type { Bootstrapped } from '../bootstrap.js';
import { createDeviceStore, PAIRING_MS } from '../dashboard/devices.js';
import { createPushSender, pushSubject } from '../push/push.js';

export interface DevicesIo {
  out(line: string): void;
  err(line: string): void;
}

export const DEVICES_USAGE = 'usage: hub devices list | hub devices pair | hub devices revoke <id> | hub push test';

/** `hub devices …`: pair a phone with the dashboard app, list and revoke paired devices. */
export function devicesCommand(boot: Bootstrapped, args: string[], io: DevicesIo): number {
  const [sub, id] = args;
  const store = createDeviceStore(boot.db);
  const origin = boot.config.dashboard.remoteOrigin ?? null;
  if (sub === 'list' || sub === undefined) {
    if (!origin) io.out('remote access is off: set dashboard.remoteOrigin in the hub config (see docs/app.md)');
    const subs = createPushSender({ db: boot.db, subject: pushSubject(boot.config.dashboard), log: io.err }).subscriptions();
    const local = subs.filter((s) => s.deviceId === 'local').length;
    if (local) io.out(`this machine · ${local} browser(s) with notifications`);
    const devices = store.list();
    if (devices.length === 0) io.out('no paired devices; pair one with: hub devices pair');
    for (const d of devices) {
      const n = subs.filter((s) => s.deviceId === d.id).length;
      io.out(`${d.id}  ${d.name.padEnd(20)} paired ${d.createdAt.slice(0, 10)} · last seen ${d.lastSeenAt ?? 'never'} · notifications ${n ? 'on' : 'off'}`);
    }
    return 0;
  }
  if (sub === 'pair') {
    if (!origin) {
      io.err('set dashboard.remoteOrigin in the hub config to the private https address first (see docs/app.md)');
      return 1;
    }
    const p = store.createPairing();
    io.out(`Pairing code ${p.code} (one use, ${PAIRING_MS / 60_000} minutes). On the device open:`);
    io.out(`${origin}/pair#${p.code}`);
    return 0;
  }
  if (sub === 'revoke' && id) {
    if (!store.revoke(id)) {
      io.err(`no device ${id}`);
      return 1;
    }
    io.out(`device ${id} revoked (signed out, notifications off)`);
    return 0;
  }
  io.err(DEVICES_USAGE);
  return 1;
}

/** `hub push test`: send a test notification to every subscribed browser. */
export async function pushTestCommand(boot: Bootstrapped, io: DevicesIo): Promise<number> {
  const push = createPushSender({ db: boot.db, subject: pushSubject(boot.config.dashboard), log: io.err });
  const all = push.subscriptions().length;
  if (all === 0) {
    io.out('no browser has turned notifications on (Home → Notifications in the app)');
    return 1;
  }
  const sent = await push.test(null, { title: 'Development Hub', body: 'A test notification from hub push test.', url: '/#home', tag: 'test' });
  io.out(`sent to ${sent} of ${all} browser(s)`);
  return sent > 0 ? 0 : 1;
}
