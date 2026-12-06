// Outlook, Hotmail and Microsoft 365 calendars, signed in with the home's own Microsoft app key:
// an app registration the household makes in its own (free) Microsoft Entra directory, open to
// personal and work accounts, with public client flows allowed. No client secret is needed.
import { createDeviceSignIn, homeClock, homeToMs, nextDay } from './oauthdevice.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const microsoftProvider = {
  name: 'microsoft',
  label: 'Microsoft account',
  appKey: 'microsoft_app',
  deviceUrl: `${LOGIN}/devicecode`,
  tokenUrl: `${LOGIN}/token`,
  revokeUrl: null,
  verificationUrl: 'https://microsoft.com/devicelogin',
  apiOrigin: 'https://graph.microsoft.com',
  scopes: 'openid email offline_access https://graph.microsoft.com/Calendars.Read',
  writeScopes: 'openid email offline_access https://graph.microsoft.com/Calendars.ReadWrite',
  refreshScopes: true,
  checkApp({ clientId }) {
    if (typeof clientId !== 'string' || !GUID.test(clientId.trim())) return { error: 'bad_client_id' };
    return { value: { clientId: clientId.trim().toLowerCase() } };
  },
  async calendars(get) {
    const list = await get(`${GRAPH}/me/calendars?$select=id,name,isDefaultCalendar&$top=100`);
    return (list.value ?? []).map((c) => ({ remoteId: String(c.id), name: String(c.name || 'Calendar').slice(0, 40), primary: !!c.isDefaultCalendar }));
  },
  // calendarView expands repeats. Times come back in UTC because we ask for it.
  async events(get, remoteId, { from, to }, tz) {
    const out = [];
    const q = new URLSearchParams({ startDateTime: `${from}T00:00:00Z`, endDateTime: `${to}T23:59:59Z`, $select: 'id,subject,location,start,isAllDay,isCancelled', $top: '500' });
    let url = `${GRAPH}/me/calendars/${encodeURIComponent(remoteId)}/calendarView?${q}`;
    for (let i = 0; i < 10 && url; i++) {
      const data = await get(url, { prefer: 'outlook.timezone="UTC"' });
      for (const e of data.value ?? []) {
        if (e.isCancelled || !e.start?.dateTime) continue;
        const at = microsoftStart(e, tz);
        if (at) out.push({ ...at, name: e.subject, place: e.location?.displayName, remoteId: e.id ? String(e.id) : null });
      }
      url = data['@odata.nextLink'] ?? null;
      if (out.length >= 5000) break;
    }
    return out;
  },
  // Times go out in UTC, like they come back, so no Windows time zone names are needed.
  async write({ call, get }, action, remoteId, eventId, v, tz) {
    const one = `${GRAPH}/me/events/${encodeURIComponent(eventId ?? '')}`;
    if (action === 'remove') { await call('DELETE', one); return eventId; }
    let length = null;
    if (action === 'update') {
      const old = await get(`${one}?$select=start,end,isAllDay`);
      length = old.isAllDay ? null : Date.parse(`${old.end?.dateTime}Z`) - Date.parse(`${old.start?.dateTime}Z`);
    }
    const utc = (ms) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: 'UTC' });
    const when = v.time
      ? (() => { const start = homeToMs(v.day, v.time, tz); return { isAllDay: false, start: utc(start), end: utc(start + (length > 0 ? length : 3_600_000)) }; })()
      : { isAllDay: true, start: { dateTime: `${v.day}T00:00:00`, timeZone: 'UTC' }, end: { dateTime: `${nextDay(v.day)}T00:00:00`, timeZone: 'UTC' } };
    const body = { subject: v.name, location: { displayName: v.place }, ...when };
    const r = action === 'add' ? await call('POST', `${GRAPH}/me/calendars/${encodeURIComponent(remoteId)}/events`, body) : await call('PATCH', one, body);
    return r.id ? String(r.id) : eventId ?? null;
  },
};

export const createMicrosoft = (vault, opts) => createDeviceSignIn(vault, microsoftProvider, opts);

// All-day events keep their date; timed ones are UTC ("2026-12-10T02:00:00.0000000") moved to the home's clock.
export function microsoftStart(e, homeTz) {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)/.exec(e.start.dateTime);
  if (!m) return null;
  if (e.isAllDay) return { day: m[1], time: null };
  const ms = Date.parse(`${m[1]}T${m[2]}Z`);
  return Number.isNaN(ms) ? null : homeClock(ms, homeTz);
}

// Microsoft To Do, with the same app key. Linked lists are two-way, so the one sign-in asks to read and
// change tasks, and only tasks: linking lists never gives the hub a calendar, or the other way round.
// "Calendars" in the shared sign-in are lists here.
const TASKS = 'openid email offline_access https://graph.microsoft.com/Tasks.ReadWrite';
export const microsoftTodoProvider = {
  ...microsoftProvider,
  scopes: TASKS,
  writeScopes: TASKS,
  async calendars(get) {
    const list = await get(`${GRAPH}/me/todo/lists?$top=100`);
    // Flagged emails is a view of the mailbox, not a list anyone can add to.
    return (list.value ?? []).filter((l) => l.wellknownListName !== 'flaggedEmails')
      .map((l) => ({ remoteId: String(l.id), name: String(l.displayName || 'Tasks').slice(0, 24), primary: l.wellknownListName === 'defaultList' }));
  },
  async events(get, remoteId, _span, tz) {
    const out = [];
    let url = `${GRAPH}/me/todo/lists/${encodeURIComponent(remoteId)}/tasks?$top=100`;
    for (let i = 0; i < 20 && url; i++) {
      const data = await get(url);
      for (const t of data.value ?? []) {
        if (!t.id) continue;
        const done = t.status === 'completed';
        out.push({ remoteId: String(t.id), text: t.title, due: todoDay(t.dueDateTime, tz), doneAt: done ? (Date.parse(`${String(t.completedDateTime?.dateTime ?? '').slice(0, 19)}Z`) || 0) : null });
      }
      url = data['@odata.nextLink'] ?? null;
    }
    return out;
  },
  // Only what changed is sent, so a long title cut short here is never written back cut.
  async write({ call }, action, remoteId, taskId, v, tz) {
    const base = `${GRAPH}/me/todo/lists/${encodeURIComponent(remoteId)}/tasks`;
    const one = `${base}/${encodeURIComponent(taskId ?? '')}`;
    if (action === 'remove') { await call('DELETE', one); return taskId; }
    const body = {};
    if ('text' in v) body.title = v.text;
    if ('due' in v) body.dueDateTime = v.due ? { dateTime: new Date(homeToMs(v.due, null, tz)).toISOString().slice(0, 19), timeZone: 'UTC' } : null;
    if ('done' in v) body.status = v.done ? 'completed' : 'notStarted';
    const r = action === 'add' ? await call('POST', base, body) : await call('PATCH', one, body);
    return r.id ? String(r.id) : taskId ?? null;
  },
};

export const createMicrosoftTodo = (vault, opts) => createDeviceSignIn(vault, microsoftTodoProvider, opts);

// To Do keeps a due day as midnight where the person is, often sent back in UTC; it becomes the home's day.
export function todoDay(due, homeTz) {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)/.exec(String(due?.dateTime ?? ''));
  if (!m) return null;
  if (due.timeZone && due.timeZone !== 'UTC') return m[1];
  return homeClock(Date.parse(`${m[1]}T${m[2]}Z`), homeTz).day;
}

// OneNote, with the same app key, two-way: its own sign-in asks only for notebooks. Each picked section's
// newest pages become typed notes. "Calendars" in the shared sign-in are sections here.
const MAX_PAGES = 50; // per section, newest first
const NOTES = 'openid email offline_access https://graph.microsoft.com/Notes.ReadWrite';
export const microsoftNotesProvider = {
  ...microsoftProvider,
  scopes: NOTES,
  writeScopes: NOTES,
  async calendars(get) {
    const list = await get(`${GRAPH}/me/onenote/sections?$select=id,displayName&$expand=parentNotebook($select=displayName)&$top=100`);
    return (list.value ?? []).map((s) => ({ remoteId: String(s.id), name: [s.parentNotebook?.displayName, s.displayName].filter(Boolean).join(' · ').slice(0, 40) || 'Section', primary: false }));
  },
  // known maps a page's id to when it last changed, as kept on the hub; only changed pages are fetched again.
  async events(get, remoteId, known) {
    const q = new URLSearchParams({ $select: 'id,title,lastModifiedDateTime', $orderby: 'lastModifiedDateTime desc', $top: String(MAX_PAGES) });
    const list = await get(`${GRAPH}/me/onenote/sections/${encodeURIComponent(remoteId)}/pages?${q}`);
    const out = [];
    for (const pg of (list.value ?? []).slice(0, MAX_PAGES)) {
      if (!pg.id) continue;
      const at = Date.parse(pg.lastModifiedDateTime) || 0;
      const same = known?.get(String(pg.id)) === at;
      const html = same ? null : await get(`${GRAPH}/me/onenote/pages/${encodeURIComponent(pg.id)}/content`, { accept: 'text/html' });
      out.push({ remoteId: String(pg.id), at, text: same ? null : [String(pg.title ?? '').trim(), htmlText(html)].filter(Boolean).join('\n\n') });
    }
    return out;
  },
  // OneNote can't replace a page's body in place, so an edit makes the page again from the note's text
  // (first line the title) and then deletes the old one: if making it fails, nothing is lost.
  async write({ call }, action, remoteId, pageId, v) {
    if (action !== 'update') throw Object.assign(new Error('read_only'), { code: 'read_only' });
    const r = await call('POST', `${GRAPH}/me/onenote/sections/${encodeURIComponent(remoteId)}/pages`, pageHtml(v.text));
    if (!r.id) throw Object.assign(new Error('microsoft_unreachable'), { code: 'microsoft_unreachable' });
    await call('DELETE', `${GRAPH}/me/onenote/pages/${encodeURIComponent(pageId)}`);
    return String(r.id);
  },
};

// A note's text as a page: the first line is the title, every other line a paragraph. All of it escaped.
const escHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export function pageHtml(text) {
  const [title, ...rest] = String(text).split('\n');
  const body = rest.join('\n').replace(/^\n+/, '').split('\n').map((l) => (l ? `<p>${escHtml(l)}</p>` : '<br/>')).join('');
  return `<!DOCTYPE html><html><head><title>${escHtml(title.trim())}</title></head><body>${body}</body></html>`;
}
export const createMicrosoftNotes = (vault, opts) => createDeviceSignIn(vault, microsoftNotesProvider, opts);

// A page's HTML to plain text: blocks become lines, list items get a dot, every tag is dropped and
// entities are read. Nothing of the HTML survives, so nothing in it can run on a screen.
const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlText(html) {
  return String(html ?? '')
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<br\s*\/?>|<\/(p|div|h[1-6]|tr|table|ul|ol)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (m, e) => {
      if (e[0] !== '#') return ENTITY[e.toLowerCase()] ?? m;
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    })
    .replace(/[\0-\x09\x0b-\x1f\x7f\p{Cf}\u2028\u2029]/gu, ' ')
    .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}
