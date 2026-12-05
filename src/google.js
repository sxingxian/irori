// Google Calendar, signed in with the home's own Google app key (an OAuth client of the
// "TV and Limited Input devices" type that the household creates in its own Google Cloud project).
// Sign-in uses Google's device flow: the screen shows a short code, the person enters it on
// google.com/device on any phone, and the hub picks up the tokens. Nothing passes through irori's servers.

const DEVICE_URL = 'https://oauth2.googleapis.com/device/code';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/calendar/v3';
export const SCOPES = 'openid email https://www.googleapis.com/auth/calendar.readonly';
const APP_KEY = 'google_app';
const MAX_FLOWS = 20;

const fail = (code) => Object.assign(new Error(code), { code });

export function createGoogle(vault, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const flows = new Map(); // flow id -> { device, interval, nextPoll, expires, tokens?, email?, calendars? }

  async function form(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body), signal: AbortSignal.timeout(10_000) });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }
  async function get(url, token) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401) throw fail('signin_expired');
    if (!res.ok) throw fail('google_unreachable');
    return res.json();
  }

  function app() {
    if (vault.locked) throw fail('vault_locked');
    const raw = vault.get(APP_KEY);
    if (!raw) throw fail('no_app_key');
    return JSON.parse(raw);
  }

  // The client ID ends in .apps.googleusercontent.com; the secret starts with GOCSPX- for new clients.
  function setApp({ clientId, clientSecret }) {
    if (typeof clientId !== 'string' || !/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(clientId.trim())) return 'bad_client_id';
    if (typeof clientSecret !== 'string' || !/^[\w-]{10,200}$/.test(clientSecret.trim())) return 'bad_client_secret';
    if (vault.locked) return 'vault_locked';
    vault.set(APP_KEY, JSON.stringify({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
    return null;
  }
  const appStatus = () => { const p = vault.peek(APP_KEY); return { saved: p.saved, updatedAt: p.updatedAt ?? null }; };
  const removeApp = () => vault.remove(APP_KEY);

  async function start(owner) {
    const { clientId } = app();
    for (const [id, f] of flows) if (f.expires < now()) flows.delete(id);
    if (flows.size >= MAX_FLOWS) throw fail('too_many_flows');
    const r = await form(DEVICE_URL, { client_id: clientId, scope: SCOPES });
    if (!r.ok) throw fail(r.data.error === 'invalid_client' ? 'bad_app_key' : 'google_unreachable');
    const id = crypto.randomUUID();
    const interval = Math.max(5, Number(r.data.interval) || 5) * 1000;
    flows.set(id, { owner, device: r.data.device_code, interval, nextPoll: now() + interval, expires: now() + Math.min(1800, Number(r.data.expires_in) || 1800) * 1000 });
    return { flowId: id, userCode: String(r.data.user_code), verificationUrl: 'https://www.google.com/device', expiresIn: Math.min(1800, Number(r.data.expires_in) || 1800) };
  }

  // The screen asks every few seconds; the hub asks Google no faster than Google allows.
  async function poll(id, owner) {
    const f = flows.get(id);
    if (!f || f.owner !== owner || f.expires < now()) { if (f?.owner === owner) flows.delete(id); return { error: 'flow_expired' }; }
    if (f.calendars) return { done: true, email: f.email, calendars: f.calendars };
    if (now() < f.nextPoll) return { pending: true };
    f.nextPoll = now() + f.interval;
    const { clientId, clientSecret } = app();
    const r = await form(TOKEN_URL, { client_id: clientId, client_secret: clientSecret, device_code: f.device, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    if (!r.ok) {
      if (r.data.error === 'authorization_pending') return { pending: true };
      if (r.data.error === 'slow_down') { f.interval += 5000; return { pending: true }; }
      flows.delete(id);
      return { error: r.data.error === 'access_denied' ? 'signin_declined' : r.data.error === 'expired_token' ? 'flow_expired' : 'google_unreachable' };
    }
    if (!r.data.refresh_token) { flows.delete(id); return { error: 'google_unreachable' }; }
    f.tokens = { refresh: r.data.refresh_token, access: r.data.access_token, accessUntil: now() + (Number(r.data.expires_in) || 3000) * 1000 };
    f.email = emailOf(r.data.id_token);
    const list = await get(`${API}/users/me/calendarList?minAccessRole=reader&maxResults=250`, f.tokens.access);
    f.calendars = (list.items ?? []).slice(0, 100).map((c) => ({ remoteId: String(c.id), name: String(c.summaryOverride || c.summary || 'Calendar').slice(0, 40), primary: !!c.primary }));
    return { done: true, email: f.email, calendars: f.calendars };
  }

  // Hands the finished sign-in to the caller once, then forgets it.
  function take(id, owner) {
    const f = flows.get(id);
    if (!f || f.owner !== owner) return null;
    flows.delete(id);
    return f?.tokens ? { refresh: f.tokens.refresh, email: f.email, calendars: f.calendars } : null;
  }

  async function accessToken(refresh) {
    const { clientId, clientSecret } = app();
    const r = await form(TOKEN_URL, { client_id: clientId, client_secret: clientSecret, refresh_token: refresh, grant_type: 'refresh_token' });
    if (!r.ok) throw fail(r.data.error === 'invalid_grant' ? 'signin_expired' : r.data.error === 'invalid_client' ? 'bad_app_key' : 'google_unreachable');
    return r.data.access_token;
  }

  // Google expands repeats itself (singleEvents), so each item is one occurrence.
  async function events(refresh, remoteId, { from, to }) {
    const token = await accessToken(refresh);
    const out = [];
    let page = '';
    for (let i = 0; i < 4; i++) {
      const q = new URLSearchParams({ timeMin: `${from}T00:00:00Z`, timeMax: `${to}T23:59:59Z`, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500', ...(page ? { pageToken: page } : {}) });
      const data = await get(`${API}/calendars/${encodeURIComponent(remoteId)}/events?${q}`, token);
      for (const e of data.items ?? []) if (e.status !== 'cancelled' && e.start) out.push(e);
      page = data.nextPageToken;
      if (!page || out.length >= 5000) break;
    }
    return out;
  }

  async function revoke(refresh) {
    try { await form(REVOKE_URL, { token: refresh }); } catch {} // best effort; the token is deleted here either way
  }

  return { setApp, appStatus, removeApp, start, poll, take, events, revoke };
}

// The email in Google's ID token, only to label the account. It came straight from Google over TLS.
function emailOf(idToken) {
  try { return String(JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')).email ?? '').slice(0, 80) || 'Google account'; } catch { return 'Google account'; }
}

// A Google event's start on the home's own clock.
export function googleStart(e, homeTz) {
  if (e.start.date) return /^\d{4}-\d\d-\d\d$/.test(e.start.date) ? { day: e.start.date, time: null } : null;
  const ms = Date.parse(e.start.dateTime);
  if (Number.isNaN(ms)) return null;
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: homeTz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
