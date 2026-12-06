// Notion, linked with the home's own internal integration key: someone makes an integration in their
// Notion workspace, pastes its key here, and shares with it only the databases irori should see. There is
// no sign-in code; the key works until it's removed here or the integration is deleted in Notion.
// The key is kept in the vault like a refresh token and is never sent back to a screen.
import { homeClock } from './oauthdevice.js';

const API = 'https://api.notion.com';
const VERSION = '2026-03-11';
const KEY = /^(ntn_|secret_)[A-Za-z0-9]{20,80}$/;
const MAX_FLOWS = 20;
const FLOW_MS = 10 * 60_000;
const fail = (code) => Object.assign(new Error(code), { code });
const plain = (rich) => (Array.isArray(rich) ? rich.map((r) => r?.plain_text ?? '').join('') : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// To-do lists from Notion databases: the title column is the to-do, a checkbox or status column says
// whether it's done, and the first date column is its due day. Databases without a way to mark done aren't offered.
export function schemaOf(properties = {}) {
  const props = Object.entries(properties).map(([name, p]) => ({ name, ...p }));
  const title = props.find((p) => p.type === 'title')?.name;
  const checkbox = props.find((p) => p.type === 'checkbox')?.name;
  const status = checkbox ? null : props.find((p) => p.type === 'status');
  const date = props.find((p) => p.type === 'date')?.name ?? null;
  if (!title || (!checkbox && !status)) return null;
  if (checkbox) return { title, checkbox, date };
  const groups = status.status?.groups ?? [];
  const done = new Set(groups.find((g) => /complete/i.test(g.name))?.option_ids ?? []);
  const names = new Map((status.status?.options ?? []).map((o) => [o.id, o.name]));
  const firstOf = (g) => names.get(g?.option_ids?.[0]) ?? null;
  return { title, status: status.name, date, doneIds: done, doneName: firstOf(groups.find((g) => /complete/i.test(g.name))), openName: firstOf(groups[0]) };
}

export function createNotion({ fetch = globalThis.fetch, now = () => Date.now(), wait = sleep } = {}) {
  const flows = new Map(); // id -> { owner, token, email, calendars, expires }

  // Only api.notion.com. A busy Notion (429 or 529) is waited out a few times, as long as it asks for.
  async function call(token, method, path, body) {
    const url = new URL(path, API);
    if (url.origin !== API) throw fail('notion_unreachable');
    for (let tries = 0; ; tries++) {
      const res = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, 'notion-version': VERSION, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000) });
      if ((res.status === 429 || res.status === 529) && tries < 3) {
        const after = Number(res.headers?.get?.('retry-after'));
        await wait(Math.min(Number.isFinite(after) && after > 0 ? after * 1000 : 1000, 10_000));
        continue;
      }
      if (res.status === 401) throw fail('signin_expired');
      if (res.status === 403) throw fail('no_write_access');
      if (method === 'PATCH' && body?.in_trash && res.status === 404) return {}; // already gone there
      if (res.status === 404) throw fail('notion_not_shared');
      if (!res.ok) throw fail('notion_unreachable');
      return res.json();
    }
  }

  async function lists(token) {
    const out = [];
    let cursor;
    for (let i = 0; i < 5; i++) {
      const r = await call(token, 'POST', '/v1/search', { filter: { property: 'object', value: 'data_source' }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      for (const d of r.results ?? []) if (d.id && schemaOf(d.properties)) out.push({ remoteId: String(d.id), name: plain(d.title).trim().slice(0, 40) || 'Untitled', primary: false });
      if (!r.has_more || !r.next_cursor) break;
      cursor = r.next_cursor;
    }
    return out.slice(0, 100);
  }

  // "Signing in" is checking the pasted key and listing what was shared with it, in one step.
  async function start(owner, { token } = {}) {
    for (const [id, f] of flows) if (f.expires < now()) flows.delete(id);
    if (flows.size >= MAX_FLOWS) throw fail('too_many_flows');
    const key = typeof token === 'string' ? token.trim() : '';
    if (!KEY.test(key)) throw fail('bad_notion_key');
    const me = await call(key, 'GET', '/v1/users/me').catch((err) => { throw err.code === 'signin_expired' ? fail('notion_key_refused') : err; });
    const email = String(me.bot?.workspace_name || me.name || 'Notion').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80) || 'Notion';
    const calendars = await lists(key);
    const id = crypto.randomUUID();
    flows.set(id, { owner, token: key, email, calendars, expires: now() + FLOW_MS });
    return { flowId: id, done: true, email, calendars };
  }
  function poll(id, owner) {
    const f = flows.get(id);
    return f && f.owner === owner && f.expires >= now() ? { done: true, email: f.email, calendars: f.calendars } : { error: 'flow_expired' };
  }
  function take(id, owner) {
    const f = flows.get(id);
    if (!f || f.owner !== owner) return null;
    flows.delete(id);
    return f.expires >= now() ? { refresh: f.token, email: f.email, calendars: f.calendars, write: true } : null;
  }

  const schema = async (token, dsId) => {
    const s = schemaOf((await call(token, 'GET', `/v1/data_sources/${encodeURIComponent(dsId)}`)).properties);
    if (!s) throw fail('notion_not_a_list');
    return s;
  };

  // Every row of the database, up to 1,000.
  async function events(token, dsId, _known, tz) {
    const s = await schema(token, dsId);
    const out = [];
    let cursor;
    for (let i = 0; i < 10; i++) {
      const r = await call(token, 'POST', `/v1/data_sources/${encodeURIComponent(dsId)}/query`, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      for (const pg of r.results ?? []) {
        if (!pg.id || pg.object !== 'page' || pg.in_trash) continue;
        const p = pg.properties ?? {};
        const done = s.checkbox ? p[s.checkbox]?.checkbox === true : s.doneIds.has(p[s.status]?.status?.id);
        const start = s.date ? p[s.date]?.date?.start : null;
        out.push({ remoteId: String(pg.id), text: plain(p[s.title]?.title), due: dayOf(start, tz), doneAt: done ? (Date.parse(pg.last_edited_time) || 0) : null });
      }
      if (!r.has_more || !r.next_cursor) break;
      cursor = r.next_cursor;
    }
    return { events: out, refresh: null };
  }

  // add, update (text, due, done) or remove one row. Only what changed is sent.
  async function write(token, action, dsId, pageId, v) {
    if (action === 'remove') { await call(token, 'PATCH', `/v1/pages/${encodeURIComponent(pageId)}`, { in_trash: true }); return { remoteId: pageId, refresh: null }; }
    const s = await schema(token, dsId);
    const properties = {};
    if ('text' in v) properties[s.title] = { title: [{ text: { content: v.text } }] };
    if ('due' in v) {
      if (!s.date) { if (v.due) throw fail('notion_no_date'); } else properties[s.date] = { date: v.due ? { start: v.due } : null };
    }
    if ('done' in v) {
      if (s.checkbox) properties[s.checkbox] = { checkbox: v.done };
      else { const name = v.done ? s.doneName : s.openName; if (!name) throw fail('notion_not_a_list'); properties[s.status] = { status: { name } }; }
    }
    const r = action === 'add'
      ? await call(token, 'POST', '/v1/pages', { parent: { type: 'data_source_id', data_source_id: dsId }, properties })
      : await call(token, 'PATCH', `/v1/pages/${encodeURIComponent(pageId)}`, { properties });
    return { remoteId: r.id ? String(r.id) : pageId ?? null, refresh: null };
  }

  return {
    name: 'notion', start, poll, take, events, write,
    appStatus: () => ({ saved: true }), // each link brings its own key
    revoke: async () => {}, // the key stops working when the integration is deleted in Notion
  };
}

// A Notion date is a day ("2026-12-10") or a moment with its offset; a moment becomes the home's day.
function dayOf(start, tz) {
  if (typeof start !== 'string' || !/^\d{4}-\d\d-\d\d/.test(start)) return null;
  if (start.length === 10) return start;
  const ms = Date.parse(start);
  return Number.isNaN(ms) ? start.slice(0, 10) : homeClock(ms, tz).day;
}
