// Phone notifications on this device. The browser makes the subscription; the hub keeps it for the
// person who turned it on, and only this device can read what's sent to it.
import { api } from './ui.js';

const works = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const apple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let key = null;

export function startPush() {
  if (works()) navigator.serviceWorker.register('/sw.js').catch(() => {});
}

async function current() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg?.pushManager.getSubscription() ?? null;
}

// What this device can do now. Fetches the hub's key ahead, so turning on needs no wait after the tap.
export async function pushState() {
  if (!window.isSecureContext) return { state: 'insecure' };
  if (!works()) return { state: apple() ? 'install' : 'unsupported' };
  if (Notification.permission === 'denied') return { state: 'denied' };
  const sub = await current().catch(() => null);
  const r = await api('POST', '/api/push/check', { endpoint: sub?.endpoint ?? '' });
  if (r.status !== 200) return { state: 'error' };
  key = r.key;
  return r.for ? { state: 'on', for: r.for } : { state: 'off' };
}

// Called straight from the tap, as Safari asks.
export async function pushOn() {
  if (await Notification.requestPermission() !== 'granted') return { error: 'push_denied' };
  const reg = await navigator.serviceWorker.ready;
  const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  let sub;
  try {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
  } catch {
    // A subscription made for an older hub key: start again.
    await (await current())?.unsubscribe();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
  }
  const r = await api('PUT', '/api/push', sub.toJSON());
  if (r.status !== 200) { await sub.unsubscribe(); return { error: r.error }; }
  return { for: r.for };
}

export async function pushOff() {
  const sub = await current();
  if (!sub) return;
  await api('DELETE', '/api/push', { endpoint: sub.endpoint });
  await sub.unsubscribe();
}
