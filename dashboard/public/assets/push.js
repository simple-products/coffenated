// This device's Web Push subscription: register the service worker, subscribe with the hub's key, tell the hub.
import { getJson, postJson } from './api.js';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Register the service worker (needed to install the app and for notifications). Best effort. */
export async function registerWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    return null;
  }
}

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

/** { status: 'unsupported'|'denied'|'off'|'on', reason? } for this browser. */
export async function pushState() {
  if (!window.isSecureContext) return { status: 'unsupported', reason: 'Notifications need https or this machine (localhost). Open the app through its https address.' };
  if (!supported()) {
    return { status: 'unsupported', reason: isIos() && !standalone()
      ? 'On iPhone and iPad, add the app to the Home Screen first (Share → Add to Home Screen), then turn notifications on from there.'
      : 'This browser does not support web notifications.' };
  }
  if (Notification.permission === 'denied') return { status: 'denied' };
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub) return { status: 'off' };
  // Subscribed in the browser but unknown to the hub (revoked, or another hub): show it off so it can be redone.
  const known = await getJson('/api/push').catch(() => null);
  return known?.endpoints?.includes(sub.endpoint) ? { status: 'on' } : { status: 'off' };
}

const keyBytes = (b64url) => {
  const s = atob(b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

export async function turnOn() {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return { ok: false, text: 'Notifications were not allowed.' };
  const reg = (await registerWorker()) ?? (await navigator.serviceWorker.getRegistration('/'));
  if (!reg) return { ok: false, text: 'The service worker did not start; reload and try again.' };
  await navigator.serviceWorker.ready;
  const info = await getJson('/api/push');
  if (!info) return { ok: false, text: 'This hub has notifications off.' };
  let sub = await reg.pushManager.getSubscription();
  const key = keyBytes(info.publicKey);
  // A subscription made for another key (a reset hub) can't receive this hub's pushes: replace it.
  const same = sub?.options?.applicationServerKey
    && new Uint8Array(sub.options.applicationServerKey).every((b, i) => b === key[i]);
  if (sub && !same) {
    await sub.unsubscribe();
    sub = null;
  }
  sub = sub ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const r = await postJson('/api/push/subscribe', sub.toJSON());
  return r.ok ? { ok: true, text: 'Notifications are on for this device.' } : { ok: false, text: r.body?.message ?? `The hub refused (${r.status}).` };
}

export async function turnOff() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    await postJson('/api/push/unsubscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe();
  }
  return { ok: true, text: 'Notifications are off for this device.' };
}

export async function sendTest() {
  const r = await postJson('/api/push/test');
  if (!r.ok) return { ok: false, text: `The hub refused (${r.status}).` };
  return r.body.sent > 0
    ? { ok: true, text: 'Sent. It should arrive in a few seconds.' }
    : { ok: false, text: 'The push service did not accept it; turn notifications off and on again.' };
}
