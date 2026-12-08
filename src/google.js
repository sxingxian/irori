// Google Calendar, signed in with the home's own Google app key (an OAuth client of the
// "TV and Limited Input devices" type that the household creates in its own Google Cloud project).
import { createDeviceSignIn, homeClock, homeToMs, nextDay } from './oauthdevice.js';

const API = 'https://www.googleapis.com/calendar/v3';

export const googleProvider = {
  name: 'google',
  label: 'Google account',
  appKey: 'google_app',
  deviceUrl: 'https://oauth2.googleapis.com/device/code',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  verificationUrl: 'https://www.google.com/device',
  apiOrigin: 'https://www.googleapis.com',
  scopes: 'openid email https://www.googleapis.com/auth/calendar.readonly',
  // Google's code sign-in accepts only its full calendar permission for changes; the hub still writes to one calendar.
  writeScopes: 'openid email https://www.googleapis.com/auth/calendar',
  refreshScopes: false,
  // The client ID ends in .apps.googleusercontent.com; the secret starts with GOCSPX- for new clients.
  checkApp({ clientId, clientSecret }) {
    if (typeof clientId !== 'string' || !/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(clientId.trim())) return { error: 'bad_client_id' };
    if (typeof clientSecret !== 'string' || !/^[\w-]{10,200}$/.test(clientSecret.trim())) return { error: 'bad_client_secret' };
    return { value: { clientId: clientId.trim(), clientSecret: clientSecret.trim() } };
  },
  async calendars(get) {
    const list = await get(`${API}/users/me/calendarList?minAccessRole=reader&maxResults=250`);
    return (list.items ?? []).map((c) => ({ remoteId: String(c.id), name: String(c.summaryOverride || c.summary || 'Calendar').slice(0, 40), primary: !!c.primary }));
  },
  // Google expands repeats itself (singleEvents), so each item is one occurrence.
  async events(get, remoteId, { from, to }, tz) {
    const out = [];
    let page = '';
    for (let i = 0; i < 4; i++) {
      const q = new URLSearchParams({ timeMin: `${from}T00:00:00Z`, timeMax: `${to}T23:59:59Z`, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500', ...(page ? { pageToken: page } : {}) });
      const data = await get(`${API}/calendars/${encodeURIComponent(remoteId)}/events?${q}`);
      for (const e of data.items ?? []) {
        if (e.status === 'cancelled' || !e.start) continue;
        const at = googleStart(e, tz);
        if (at) out.push({ ...at, name: e.summary, place: e.location, remoteId: e.id ? String(e.id) : null });
      }
      page = data.nextPageToken;
      if (!page || out.length >= 5000) break;
    }
    return out;
  },
  async write({ call, get }, action, remoteId, eventId, v, tz) {
    const base = `${API}/calendars/${encodeURIComponent(remoteId)}/events`;
    if (action === 'remove') { await call('DELETE', `${base}/${encodeURIComponent(eventId)}`); return eventId; }
    // A changed start keeps the event's length there; a new one lasts an hour, or the whole day.
    let length = null;
    if (action === 'update') {
      const old = await get(`${base}/${encodeURIComponent(eventId)}`);
      length = old.start?.dateTime ? Date.parse(old.end?.dateTime) - Date.parse(old.start.dateTime) : null;
    }
    const when = v.time
      ? (() => { const start = homeToMs(v.day, v.time, tz), end = homeClock(start + (length > 0 ? length : 3_600_000), tz); return { start: { dateTime: `${v.day}T${v.time}:00`, timeZone: tz }, end: { dateTime: `${end.day}T${end.time}:00`, timeZone: tz } }; })()
      : { start: { date: v.day }, end: { date: nextDay(v.day) } };
    const body = { summary: v.name, location: v.place, ...when };
    const r = action === 'add' ? await call('POST', base, body) : await call('PATCH', `${base}/${encodeURIComponent(eventId)}`, body);
    return r.id ? String(r.id) : eventId ?? null;
  },
};

export const createGoogle = (vault, opts) => createDeviceSignIn(vault, googleProvider, opts);

// A Google event's start on the home's own clock.
export function googleStart(e, homeTz) {
  if (e.start.date) return /^\d{4}-\d\d-\d\d$/.test(e.start.date) ? { day: e.start.date, time: null } : null;
  const ms = Date.parse(e.start.dateTime);
  return Number.isNaN(ms) ? null : homeClock(ms, homeTz);
}

// Google Tasks, two-way like every linked list. Google allows Tasks only through a browser sign-in, so this
// uses the home's second Google app key, a "Web application" client, kept apart from the TV one above.
// "Calendars" in the shared sign-in are task lists here.
const TASKS_API = 'https://tasks.googleapis.com/tasks/v1';
const TASKS = 'openid email https://www.googleapis.com/auth/tasks';
export const googleTasksProvider = {
  ...googleProvider,
  appKey: 'google_web_app',
  deviceUrl: null,
  verificationUrl: null,
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  apiOrigin: 'https://tasks.googleapis.com',
  scopes: TASKS,
  writeScopes: TASKS,
  async calendars(get) {
    const list = await get(`${TASKS_API}/users/@me/lists?maxResults=100`);
    return (list.items ?? []).filter((l) => l.id).map((l, i) => ({ remoteId: String(l.id), name: String(l.title || 'Tasks').slice(0, 24), primary: i === 0 }));
  },
  // Google keeps a due day as midnight UTC on that day; only the day counts.
  async events(get, remoteId) {
    const out = [];
    let page = '';
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams({ maxResults: '100', showCompleted: 'true', showHidden: 'true', ...(page ? { pageToken: page } : {}) });
      const data = await get(`${TASKS_API}/lists/${encodeURIComponent(remoteId)}/tasks?${q}`);
      for (const t of data.items ?? []) {
        if (!t.id || t.deleted) continue;
        const done = t.status === 'completed';
        out.push({ remoteId: String(t.id), text: t.title, due: /^\d{4}-\d\d-\d\d/.test(t.due ?? '') ? t.due.slice(0, 10) : null, doneAt: done ? (Date.parse(t.completed) || 0) : null });
      }
      page = data.nextPageToken;
      if (!page) break;
    }
    return out;
  },
  // Only what changed is sent. Opening a done task again clears when it was done.
  async write({ call }, action, remoteId, taskId, v) {
    const base = `${TASKS_API}/lists/${encodeURIComponent(remoteId)}/tasks`;
    const one = `${base}/${encodeURIComponent(taskId ?? '')}`;
    if (action === 'remove') { await call('DELETE', one); return taskId; }
    const body = {};
    if ('text' in v) body.title = v.text;
    if ('due' in v) body.due = v.due ? `${v.due}T00:00:00.000Z` : null;
    if ('done' in v) Object.assign(body, v.done ? { status: 'completed' } : { status: 'needsAction', completed: null });
    const r = action === 'add' ? await call('POST', base, body) : await call('PATCH', one, body);
    return r.id ? String(r.id) : taskId ?? null;
  },
};
export const createGoogleTasks = (vault, opts) => createDeviceSignIn(vault, googleTasksProvider, opts);
