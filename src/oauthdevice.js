// Signing in at an outside service with a code (the OAuth device flow), shared by Google and Microsoft.
// The screen shows a short code; the person enters it on the service's own page on any phone; the hub
// picks up the tokens. Each home uses its own app key, so nothing passes through irori's servers.
// A provider supplies its endpoints, scopes, how to check its app key, and how to read calendars.

const MAX_FLOWS = 20;
const MAX_TEXT_BYTES = 1_000_000;
export const fail = (code) => Object.assign(new Error(code), { code });

export function createDeviceSignIn(vault, p, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const flows = new Map(); // id -> { owner, device, interval, nextPoll, expires, tokens?, email?, calendars? }

  async function form(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body), signal: AbortSignal.timeout(10_000) });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
  }
  // Only ever the provider's own API host, so a paging link can't send the token elsewhere.
  async function get(url, access, headers = {}) {
    if (new URL(url).origin !== p.apiOrigin) throw fail(`${p.name}_unreachable`);
    const res = await fetch(url, { headers: { authorization: `Bearer ${access}`, ...headers }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401) throw fail('signin_expired');
    if (!res.ok) throw fail(`${p.name}_unreachable`);
    // A page's content comes back as HTML; it's read as text, and only so much of it.
    return headers.accept === 'text/html' ? (await res.text()).slice(0, MAX_TEXT_BYTES) : res.json();
  }
  // Writing goes to the same host only. A 403 means the account never gave edit permission.
  // A string body is HTML (a OneNote page); anything else goes as JSON.
  async function send(method, url, access, body) {
    if (new URL(url).origin !== p.apiOrigin) throw fail(`${p.name}_unreachable`);
    const html = typeof body === 'string';
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${access}`, ...(body ? { 'content-type': html ? 'text/html' : 'application/json' } : {}) }, body: body ? (html ? body : JSON.stringify(body)) : undefined, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401) throw fail('signin_expired');
    if (res.status === 403) throw fail('no_write_access');
    if (method === 'DELETE' && (res.status === 404 || res.status === 410)) return {}; // already gone there
    if (!res.ok) throw fail(`${p.name}_unreachable`);
    return res.status === 204 ? {} : res.json().catch(() => ({}));
  }

  function app() {
    if (vault.locked) throw fail('vault_locked');
    const raw = vault.get(p.appKey);
    if (!raw) throw fail('no_app_key');
    return JSON.parse(raw);
  }
  const secretOf = (a) => (a.clientSecret ? { client_secret: a.clientSecret } : {});

  function setApp(body) {
    const checked = p.checkApp(body ?? {});
    if (checked.error) return checked.error;
    if (vault.locked) return 'vault_locked';
    vault.set(p.appKey, JSON.stringify(checked.value));
    return null;
  }
  const appStatus = () => { const s = vault.peek(p.appKey); return { saved: s.saved, updatedAt: s.updatedAt ?? null }; };
  const removeApp = () => vault.remove(p.appKey);

  // A sign-in asks to read calendars, or, when someone turns on "Add events here", to change them too.
  async function start(owner, { write = false } = {}) {
    const a = app();
    for (const [id, f] of flows) if (f.expires < now()) flows.delete(id);
    if (flows.size >= MAX_FLOWS) throw fail('too_many_flows');
    const r = await form(p.deviceUrl, { client_id: a.clientId, scope: write ? p.writeScopes : p.scopes });
    if (!r.ok) throw fail(['invalid_client', 'unauthorized_client'].includes(r.data.error) ? 'bad_app_key' : `${p.name}_unreachable`);
    const id = crypto.randomUUID();
    const interval = Math.max(5, Number(r.data.interval) || 5) * 1000;
    const life = Math.min(1800, Number(r.data.expires_in) || 900);
    flows.set(id, { owner, write: !!write, device: r.data.device_code, interval, nextPoll: now() + interval, expires: now() + life * 1000 });
    return { flowId: id, userCode: String(r.data.user_code), verificationUrl: p.verificationUrl, expiresIn: life };
  }

  // The screen asks every few seconds; the hub asks the service no faster than it allows.
  async function poll(id, owner) {
    const f = flows.get(id);
    if (!f || f.owner !== owner || f.expires < now()) { if (f?.owner === owner) flows.delete(id); return { error: 'flow_expired' }; }
    if (f.calendars) return { done: true, email: f.email, calendars: f.calendars };
    if (now() < f.nextPoll) return { pending: true };
    f.nextPoll = now() + f.interval;
    const a = app();
    const r = await form(p.tokenUrl, { client_id: a.clientId, ...secretOf(a), device_code: f.device, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (!r.ok) {
      if (r.data.error === 'authorization_pending') return { pending: true };
      if (r.data.error === 'slow_down') { f.interval += 5000; return { pending: true }; }
      flows.delete(id);
      return { error: ['access_denied', 'authorization_declined'].includes(r.data.error) ? 'signin_declined' : r.data.error === 'expired_token' ? 'flow_expired' : `${p.name}_unreachable` };
    }
    if (!r.data.refresh_token) { flows.delete(id); return { error: `${p.name}_unreachable` }; }
    f.tokens = { refresh: r.data.refresh_token, access: r.data.access_token };
    f.email = emailOf(r.data.id_token, p.label);
    f.calendars = (await p.calendars((url, h) => get(url, f.tokens.access, h))).slice(0, 100);
    return { done: true, email: f.email, calendars: f.calendars };
  }

  // Hands a finished sign-in to the caller once, then forgets it.
  function take(id, owner) {
    const f = flows.get(id);
    if (!f || f.owner !== owner) return null;
    flows.delete(id);
    return f.tokens ? { refresh: f.tokens.refresh, email: f.email, calendars: f.calendars, write: f.write } : null;
  }

  // Some services hand out a new refresh token with each use; the caller keeps whichever comes back.
  async function access(refresh, write) {
    const a = app();
    const r = await form(p.tokenUrl, { client_id: a.clientId, ...secretOf(a), refresh_token: refresh, grant_type: 'refresh_token', ...(p.refreshScopes ? { scope: write ? p.writeScopes : p.scopes } : {}) });
    if (!r.ok) throw fail(r.data.error === 'invalid_grant' ? 'signin_expired' : ['invalid_client', 'unauthorized_client'].includes(r.data.error) ? 'bad_app_key' : `${p.name}_unreachable`);
    return { token: r.data.access_token, refresh: r.data.refresh_token && r.data.refresh_token !== refresh ? r.data.refresh_token : null };
  }

  async function events(refresh, remoteId, span, tz, write = false) {
    const t = await access(refresh, write);
    return { events: await p.events((url, h) => get(url, t.token, h), remoteId, span, tz), refresh: t.refresh };
  }

  // Adds, changes or removes one event on the picked calendar. value is { day, time, name, place } on the home clock.
  async function write(refresh, action, remoteId, eventId, value, tz) {
    const t = await access(refresh, true);
    const call = (method, url, body) => send(method, url, t.token, body);
    const at = (url) => get(url, t.token);
    return { remoteId: await p.write({ call, get: at }, action, remoteId, eventId, value, tz), refresh: t.refresh };
  }

  async function revoke(refresh) {
    if (!p.revokeUrl) return; // Microsoft has no revoke call for this; deleting the token here is the sign-out
    try { await form(p.revokeUrl, { token: refresh }); } catch {}
  }

  return { name: p.name, setApp, appStatus, removeApp, start, poll, take, events, write, revoke };
}

// The email in the ID token, only to label the account. It came straight from the service over TLS.
function emailOf(idToken, fallback) {
  try {
    const c = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'));
    return String(c.email ?? c.preferred_username ?? '').slice(0, 80) || fallback;
  } catch { return fallback; }
}

// An instant to the home's own day and time.
export function homeClock(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// The home's day and time to an instant, whatever the offset is on that day.
export function homeToMs(day, time, tz) {
  const want = Date.parse(`${day}T${time ?? '00:00'}:00Z`);
  let ms = want;
  for (let i = 0; i < 3; i++) {
    const c = homeClock(ms, tz);
    ms += want - Date.parse(`${c.day}T${c.time}:00Z`);
  }
  return ms;
}
export const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
