import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createMicrosoft } from '../src/microsoft.js';
import { createGoogle } from '../src/google.js';
import { createLinks } from '../src/links.js';
import { calendarsFor, prepareAdd, saveAdd, prepareUpdate, prepareRemove } from '../src/calendar.js';

const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
const idToken = (email) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;

// One pretend service that answers like Microsoft Graph or Google, and records what the hub sent.
function fake({ email = () => 'sam@outlook.com' } = {}) {
  const sent = [];
  const fetch = async (url, opts = {}) => {
    url = String(url);
    const form = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : null;
    const body = form ?? (opts.body ? JSON.parse(opts.body) : null);
    sent.push({ url, method: opts.method ?? 'GET', body });
    if (/devicecode|device\/code/.test(url)) return json(200, { device_code: 'dev', user_code: 'CODE', expires_in: 900, interval: 5 });
    if (url.endsWith('/token') && form.grant_type.endsWith('device_code')) return json(200, { access_token: 'a', refresh_token: `ref-${form.device_code}-${sent.length}`, id_token: idToken(email()) });
    if (url.endsWith('/token')) return json(200, { access_token: 'a2' });
    if (url.includes('/me/calendars?')) return json(200, { value: [{ id: 'AAA', name: 'Calendar', isDefaultCalendar: true }, { id: 'BBB', name: 'Shifts' }] });
    if (url.includes('/calendarList')) return json(200, { items: [{ id: 'g1', summary: 'Family', primary: true }] });
    if (url.includes('/calendarView') || (url.includes('/events?') && url.includes('googleapis'))) return json(200, { value: [], items: [] });
    if (opts.method === 'POST' && url.includes('/events')) return json(201, { id: 'new-1' });
    if (url.includes('/me/events/ev9?')) return json(200, { isAllDay: false, start: { dateTime: '2026-12-10T02:00:00.0000000' }, end: { dateTime: '2026-12-10T04:30:00.0000000' } });
    if (opts.method === 'PATCH') return json(200, { id: 'ev9' });
    if (opts.method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
    if (url.includes('/events/g-ev')) return json(200, { start: { dateTime: '2026-12-10T10:00:00+08:00' }, end: { dateTime: '2026-12-10T10:45:00+08:00' } });
    return json(404, {});
  };
  return { sent, fetch };
}

function setup(opts) {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  let t = Date.UTC(2026, 11, 5);
  const now = () => t;
  const f = fake(opts);
  const microsoft = createMicrosoft(vault, { fetch: f.fetch, now });
  const google = createGoogle(vault, { fetch: f.fetch, now });
  microsoft.setApp({ clientId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' });
  google.setApp({ clientId: '123456789012-abcdefghij.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijk' });
  const links = createLinks(db, vault, { tz: 'Asia/Singapore', now, providers: { microsoft, google } });
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (4, 'Sam', 'adult', 0), (5, 'Kit', 'child', 0)").run();
  const signIn = async (p, owner, { write = false } = {}) => {
    const flow = await links.providers[p].start(owner, { write });
    t += 5000;
    await links.providers[p].poll(flow.flowId, owner);
    return flow.flowId;
  };
  return { db, vault, links, sent: f.sent, signIn, f };
}

test('"Add events here" needs a second sign-in that asks for edit permission, with the same account', async () => {
  const s = setup();
  await s.links.addAccount({ provider: 'microsoft', owner: 4, flowId: await s.signIn('microsoft', 4), remoteIds: ['AAA', 'BBB'] });
  const [cal, shifts] = s.links.list(4);
  assert.match(s.sent[0].body.scope, /Calendars\.Read$/, 'first sign-in reads only');
  assert.equal(s.links.setWritable(4, cal.id, true).error, 'needs_write_signin');

  const readOnlyFlow = await s.signIn('microsoft', 4);
  assert.equal((await s.links.allowWrite({ provider: 'microsoft', owner: 4, flowId: readOnlyFlow, calendarId: cal.id })).error, 'flow_expired', 'a read-only sign-in does not count');

  const flowId = await s.signIn('microsoft', 4, { write: true });
  assert.match(s.sent.findLast((x) => x.url.endsWith('/devicecode')).body.scope, /Calendars\.ReadWrite/);
  assert.equal((await s.links.allowWrite({ provider: 'microsoft', owner: 5, flowId, calendarId: cal.id })).error, 'not_found', 'another owner cannot use it');
  const ok = await s.links.allowWrite({ provider: 'microsoft', owner: 4, flowId, calendarId: cal.id });
  assert.equal(ok.account, 'sam@outlook.com');
  assert.deepEqual(s.links.list(4).map((l) => l.writable), [true, false]);

  // A second calendar of the same account can be picked without signing in again; only one is picked at a time.
  assert.ok(!s.links.setWritable(4, shifts.id, true).error);
  assert.deepEqual(s.links.list(4).map((l) => l.writable), [false, true]);
  const sam = { kind: 'member', id: 4, role: 'adult' };
  assert.deepEqual(calendarsFor(s.db, sam).filter((c) => c.linked).map((c) => c.canWrite), [false, true]);
  assert.equal(s.links.setWritable(4, shifts.id, false).error, undefined);
  assert.ok(calendarsFor(s.db, sam).filter((c) => c.linked).every((c) => !c.canWrite));
});

test('a different account cannot turn on writing', async () => {
  let who = 'sam@outlook.com';
  const s = setup({ email: () => who });
  await s.links.addAccount({ provider: 'microsoft', owner: 4, flowId: await s.signIn('microsoft', 4), remoteIds: ['AAA'] });
  const [cal] = s.links.list(4);
  who = 'someone@else.com';
  const flowId = await s.signIn('microsoft', 4, { write: true });
  assert.equal((await s.links.allowWrite({ provider: 'microsoft', owner: 4, flowId, calendarId: cal.id })).error, 'wrong_account');
  assert.equal(s.links.list(4)[0].writable, false);
});

test('events go to Outlook in UTC, keep their length when moved, and are removed there', async () => {
  const s = setup();
  await s.links.addAccount({ provider: 'microsoft', owner: 4, flowId: await s.signIn('microsoft', 4), remoteIds: ['AAA'] });
  const [cal] = s.links.list(4);
  await s.links.allowWrite({ provider: 'microsoft', owner: 4, flowId: await s.signIn('microsoft', 4, { write: true }), calendarId: cal.id });
  const sam = { kind: 'member', id: 4, role: 'adult' };

  const ready = prepareAdd(s.db, sam, { calendarId: cal.id, day: '2026-12-10', time: '10:00', name: 'Dentist', place: 'Clinic' });
  const at = await s.links.writeEvent(cal.id, 'add', null, ready.value);
  assert.equal(at.remoteId, 'new-1');
  const post = s.sent.findLast((x) => x.method === 'POST' && x.url.includes('/events'));
  assert.match(post.url, /\/me\/calendars\/AAA\/events$/);
  assert.deepEqual([post.body.subject, post.body.start, post.body.end], ['Dentist', { dateTime: '2026-12-10T02:00:00', timeZone: 'UTC' }, { dateTime: '2026-12-10T03:00:00', timeZone: 'UTC' }]);
  const { event } = saveAdd(s.db, sam, ready, at.remoteId);

  s.db.prepare("UPDATE events SET remote_id = 'ev9' WHERE id = ?").run(event.id);
  const up = prepareUpdate(s.db, sam, event.id, { day: '2026-12-11', time: '09:00', name: 'Dentist', place: '' });
  await s.links.writeEvent(cal.id, 'update', 'ev9', up.value);
  const patch = s.sent.findLast((x) => x.method === 'PATCH');
  assert.deepEqual([patch.body.start.dateTime, patch.body.end.dateTime], ['2026-12-11T01:00:00', '2026-12-11T03:30:00'], 'two and a half hours kept');

  await s.links.writeEvent(cal.id, 'add', null, { day: '2026-12-25', time: null, name: 'Holiday', place: '' });
  const allDay = s.sent.findLast((x) => x.method === 'POST' && x.url.includes('/events')).body;
  assert.deepEqual([allDay.isAllDay, allDay.start.dateTime, allDay.end.dateTime], [true, '2026-12-25T00:00:00', '2026-12-26T00:00:00']);

  assert.deepEqual(await s.links.writeEvent(cal.id, 'remove', 'ev9'), { remoteId: 'ev9' });
  assert.ok(s.sent.some((x) => x.method === 'DELETE' && x.url.endsWith('/me/events/ev9')));
  assert.ok(prepareRemove(s.db, sam, event.id).cal.linked);

  // Moving between the hub and an outside calendar is refused; a child cannot write to someone else's.
  const hub = calendarsFor(s.db, sam).find((c) => c.mine && !c.linked);
  assert.equal(prepareUpdate(s.db, sam, event.id, { calendarId: hub.id, day: '2026-12-11', time: null, name: 'x' }).error, 'cant_move');
  assert.equal(prepareAdd(s.db, { kind: 'member', id: 5, role: 'child' }, { calendarId: cal.id, day: '2026-12-10', name: 'x' }).error, 'not_found');
});

test('a calendar that is not picked is never written', async () => {
  const s = setup();
  await s.links.addAccount({ provider: 'microsoft', owner: 4, flowId: await s.signIn('microsoft', 4), remoteIds: ['AAA'] });
  const [cal] = s.links.list(4);
  assert.equal((await s.links.writeEvent(cal.id, 'add', null, { day: '2026-12-10', time: null, name: 'x', place: '' })).error, 'read_only');
  assert.ok(!s.sent.some((x) => x.method === 'POST' && x.url.includes('/events')));
});

test('Google events carry the home time zone, and keep their length', async () => {
  const s = setup();
  await s.links.addAccount({ provider: 'google', owner: 'home', flowId: await s.signIn('google', 'home'), remoteIds: ['g1'] });
  const [cal] = s.links.list('home');
  await s.links.allowWrite({ provider: 'google', owner: 'home', flowId: await s.signIn('google', 'home', { write: true }), calendarId: cal.id });
  assert.match(s.sent.findLast((x) => x.url.endsWith('/device/code')).body.scope, /auth\/calendar$/);
  await s.links.writeEvent(cal.id, 'add', null, { day: '2026-12-10', time: '23:30', name: 'Late', place: '' });
  const post = s.sent.findLast((x) => x.method === 'POST' && x.url.includes('/events')).body;
  assert.deepEqual([post.start, post.end], [{ dateTime: '2026-12-10T23:30:00', timeZone: 'Asia/Singapore' }, { dateTime: '2026-12-11T00:30:00', timeZone: 'Asia/Singapore' }]);
  await s.links.writeEvent(cal.id, 'update', 'g-ev', { day: '2026-12-12', time: '08:00', name: 'Late', place: '' });
  assert.equal(s.sent.findLast((x) => x.method === 'PATCH').body.end.dateTime, '2026-12-12T08:45:00');
  // The household calendar follows the household rule: adults write, children don't.
  assert.equal(calendarsFor(s.db, { kind: 'member', id: 5, role: 'child' }).find((c) => c.id === cal.id).canWrite, false);
  assert.equal(calendarsFor(s.db, { kind: 'member', id: 4, role: 'adult' }).find((c) => c.id === cal.id).canWrite, true);
});

test('removing one copy of an account leaves another copy signed in', async () => {
  const s = setup();
  await s.links.addAccount({ provider: 'google', owner: 'home', flowId: await s.signIn('google', 'home'), remoteIds: ['g1'] });
  await s.links.addAccount({ provider: 'google', owner: 4, flowId: await s.signIn('google', 4), remoteIds: ['g1'] });
  await s.links.remove(4, s.links.list(4)[0].id);
  assert.ok(!s.sent.some((x) => x.url.endsWith('/revoke')), 'the household copy still works');
  await s.links.remove('home', s.links.list('home')[0].id);
  assert.ok(s.sent.some((x) => x.url.endsWith('/revoke')), 'the last copy is revoked');
});
