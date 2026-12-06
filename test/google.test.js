import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createGoogle, googleStart } from '../src/google.js';
import { createLinks } from '../src/links.js';
import { calendarsFor, listEvents } from '../src/calendar.js';

const idToken = `x.${Buffer.from(JSON.stringify({ email: 'alex@example.com' })).toString('base64url')}.y`;
const json = (status, data) => ({ ok: status < 400, status, json: async () => data });

// A pretend Google: answers by URL, and records what the hub sent.
function fakeGoogle({ pendingTimes = 1, refreshFails = false } = {}) {
  const sent = [];
  let pending = pendingTimes;
  const fetch = async (url, opts = {}) => {
    const body = opts.body ? Object.fromEntries(opts.body) : {};
    sent.push({ url: String(url), body, auth: opts.headers?.authorization });
    if (url.endsWith('/device/code')) return json(200, { device_code: 'dev', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 });
    if (url.endsWith('/token') && body.grant_type?.endsWith('device_code')) return pending-- > 0 ? json(428, { error: 'authorization_pending' }) : json(200, { access_token: 'acc', refresh_token: 'ref', expires_in: 3600, id_token: idToken });
    if (url.endsWith('/token')) return refreshFails ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: 'acc2', expires_in: 3600 });
    if (url.includes('/calendarList')) return json(200, { items: [{ id: 'alex@example.com', summary: 'Alex', primary: true }, { id: 'fam#group', summary: 'Family' }] });
    if (url.includes('/events')) return json(200, { items: [{ status: 'confirmed', summary: 'Piano', location: 'Hall', start: { dateTime: '2026-12-10T10:00:00+08:00' } }, { status: 'cancelled', start: { date: '2026-12-11' } }, { status: 'confirmed', summary: 'Trip‮', start: { date: '2026-12-20' } }] });
    if (url.endsWith('/revoke')) return json(200, {});
    return json(404, {});
  };
  return { sent, fetch };
}

function setup(opts) {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  let t = Date.UTC(2026, 11, 5);
  const now = () => t;
  const g = fakeGoogle(opts);
  const google = createGoogle(vault, { fetch: g.fetch, now });
  const links = createLinks(db, vault, { tz: 'Asia/Singapore', now, providers: { google } });
  return { db, vault, google, links, sent: g.sent, later: (ms) => { t += ms; } };
}

test('the app key is checked and sealed', () => {
  const { vault, google } = setup();
  assert.equal(google.setApp({ clientId: 'nope', clientSecret: 'GOCSPX-abcdefghijk' }), 'bad_client_id');
  assert.equal(google.setApp({ clientId: '123456789012-abcdefghij.apps.googleusercontent.com', clientSecret: 'a b' }), 'bad_client_secret');
  assert.equal(google.setApp({ clientId: ' 123456789012-abcdefghij.apps.googleusercontent.com ', clientSecret: 'GOCSPX-abcdefghijk' }), null);
  assert.equal(google.appStatus().saved, true);
  assert.equal(JSON.parse(vault.get('google_app')).clientId, '123456789012-abcdefghij.apps.googleusercontent.com');
});

test('sign in with a code, pick calendars, sync, and sign out on the last removal', async () => {
  const { db, vault, google, links, sent, later } = setup();
  await assert.rejects(google.start('home'), { code: 'no_app_key' });
  google.setApp({ clientId: '123456789012-abcdefghij.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijk' });
  const flow = await google.start('home');
  assert.equal(flow.userCode, 'ABCD-EFGH');
  assert.match(sent[0].body.scope, /calendar\.readonly/);
  assert.ok(!sent[0].body.scope.includes('calendar.events'), 'read-only');

  assert.deepEqual(await google.poll(flow.flowId, 'home'), { pending: true }, 'too soon to ask Google');
  assert.equal(sent.length, 1);
  later(5000);
  assert.deepEqual(await google.poll(flow.flowId, 'home'), { pending: true });
  assert.equal((await google.poll(flow.flowId, 7)).error, 'flow_expired', 'another owner cannot see it');
  later(5000);
  const done = await google.poll(flow.flowId, 'home');
  assert.deepEqual([done.email, done.calendars.map((c) => c.name)], ['alex@example.com', ['Alex', 'Family']]);

  assert.equal((await links.addAccount({ provider: 'google', owner: 'home', flowId: flow.flowId, remoteIds: [] })).error, 'pick_a_calendar');
  const r = await links.addAccount({ provider: 'google', owner: 'home', flowId: flow.flowId, remoteIds: ['fam#group'] });
  assert.deepEqual(r, { account: 'alex@example.com', added: 1 });
  assert.equal((await links.addAccount({ provider: 'google', owner: 'home', flowId: flow.flowId, remoteIds: ['fam#group'] })).error, 'flow_expired', 'used once');
  assert.ok(sent.some((x) => x.url.includes('/calendars/fam%23group/events') && x.auth === 'Bearer acc2'));

  const [cal] = links.list('home');
  assert.deepEqual([cal.kind, cal.name, cal.account, cal.count], ['google', 'Family', 'alex@example.com', 2]);
  assert.equal(calendarsFor(db, { kind: 'household' }).find((c) => c.id === cal.id).canWrite, false);
  assert.deepEqual(listEvents(db, { kind: 'household' }, '2026-12-01', '2026-12-31').events.map((e) => [e.day, e.time, e.name, e.place]),
    [['2026-12-10', '10:00', 'Piano', 'Hall'], ['2026-12-20', null, 'Trip', '']], 'cancelled ones skipped, direction marks stripped');

  const accountId = db.prepare('SELECT id FROM accounts').get().id;
  assert.equal(vault.get(`oauth:${accountId}`), 'ref');
  await links.remove('home', cal.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 0);
  assert.equal(vault.peek(`oauth:${accountId}`).saved, false);
  assert.ok(sent.some((x) => x.url.endsWith('/revoke') && x.body.token === 'ref'), 'the token is revoked at Google');
});

test('an expired Google sign-in shows on the calendar, and old events stay', async () => {
  const { db, google, links, later } = setup({ pendingTimes: 0 });
  google.setApp({ clientId: '123456789012-abcdefghij.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijk' });
  const flow = await google.start('home');
  later(5000);
  await google.poll(flow.flowId, 'home');
  await links.addAccount({ provider: 'google', owner: 'home', flowId: flow.flowId, remoteIds: ['alex@example.com'] });
  const [cal] = links.list('home');
  links.providers.google.events = async () => { throw Object.assign(new Error('x'), { code: 'signin_expired' }); };
  assert.equal((await links.sync('home', cal.id)).error, 'signin_expired');
  assert.deepEqual([links.list('home')[0].error, links.list('home')[0].count], ['signin_expired', 2]);
});

test('Google start times land on the home clock', () => {
  assert.deepEqual(googleStart({ start: { dateTime: '2026-12-10T23:30:00-05:00' } }, 'Asia/Singapore'), { day: '2026-12-11', time: '12:30' });
  assert.deepEqual(googleStart({ start: { date: '2026-12-25' } }, 'Asia/Singapore'), { day: '2026-12-25', time: null });
  assert.equal(googleStart({ start: { date: '25/12' } }, 'UTC'), null);
});
