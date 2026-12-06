import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createMicrosoft, microsoftStart } from '../src/microsoft.js';
import { createLinks } from '../src/links.js';
import { listEvents } from '../src/calendar.js';

const CLIENT = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const idToken = `x.${Buffer.from(JSON.stringify({ preferred_username: 'sam@outlook.com' })).toString('base64url')}.y`;
const json = (status, data) => ({ ok: status < 400, status, json: async () => data });

// A pretend Microsoft: sign-in, Graph, and a fresh refresh token on every use.
function fakeMicrosoft({ nextLink = 'https://graph.microsoft.com/v1.0/page2' } = {}) {
  const sent = [];
  let n = 0;
  const fetch = async (url, opts = {}) => {
    const body = opts.body ? Object.fromEntries(opts.body) : {};
    sent.push({ url: String(url), body, headers: opts.headers ?? {} });
    if (url.endsWith('/devicecode')) return json(200, { device_code: 'dev', user_code: 'MSCODE12', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 });
    if (url.endsWith('/token') && body.grant_type?.endsWith('device_code')) return json(200, { access_token: 'acc', refresh_token: 'ref0', id_token: idToken });
    if (url.endsWith('/token')) return json(200, { access_token: 'acc2', refresh_token: `ref${++n}` });
    if (url.includes('/me/calendars?')) return json(200, { value: [{ id: 'AAA=', name: 'Calendar', isDefaultCalendar: true }, { id: 'BBB=', name: 'Birthdays' }] });
    if (url.includes('/calendarView')) return json(200, { value: [
      { subject: 'Dentist', location: { displayName: 'Clinic' }, start: { dateTime: '2026-12-10T02:00:00.0000000', timeZone: 'UTC' }, isAllDay: false },
      { subject: 'Holiday', start: { dateTime: '2026-12-25T00:00:00.0000000', timeZone: 'UTC' }, isAllDay: true },
      { subject: 'Gone', start: { dateTime: '2026-12-11T02:00:00.0000000' }, isCancelled: true },
    ], '@odata.nextLink': nextLink });
    if (url.endsWith('/page2')) return json(200, { value: [{ subject: 'Swim', start: { dateTime: '2026-12-12T09:30:00.0000000' } }] });
    return json(404, {});
  };
  return { sent, fetch };
}

function setup(opts) {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  let t = Date.UTC(2026, 11, 5);
  const now = () => t;
  const m = fakeMicrosoft(opts);
  const microsoft = createMicrosoft(vault, { fetch: m.fetch, now });
  const links = createLinks(db, vault, { tz: 'Asia/Singapore', now, providers: { microsoft } });
  return { db, vault, microsoft, links, sent: m.sent, later: (ms) => { t += ms; } };
}

async function signIn(s, remoteIds = ['AAA=']) {
  s.microsoft.setApp({ clientId: CLIENT });
  const flow = await s.microsoft.start(4);
  s.later(5000);
  const done = await s.microsoft.poll(flow.flowId, 4);
  return { flow, done, added: await s.links.addAccount({ provider: 'microsoft', owner: 4, flowId: flow.flowId, remoteIds }) };
}

test('the Microsoft app key is a client ID only', () => {
  const { vault, microsoft } = setup();
  assert.equal(microsoft.setApp({ clientId: 'abc' }), 'bad_client_id');
  assert.equal(microsoft.setApp({ clientId: ` ${CLIENT.toUpperCase()} ` }), null);
  assert.deepEqual(JSON.parse(vault.get('microsoft_app')), { clientId: CLIENT });
});

test('sign in with Microsoft, read calendars, keep the newest refresh token', async () => {
  const s = setup();
  s.db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (4, 'Sam', 'adult', 0)").run();
  const { flow, done, added } = await signIn(s);
  assert.equal(flow.verificationUrl, 'https://microsoft.com/devicelogin');
  assert.match(s.sent[0].body.scope, /offline_access/);
  assert.match(s.sent[0].body.scope, /Calendars\.Read$/);
  assert.ok(!('client_secret' in s.sent[1].body), 'public client, no secret');
  assert.deepEqual([done.email, done.calendars.map((c) => c.name)], ['sam@outlook.com', ['Calendar', 'Birthdays']]);
  assert.deepEqual(added, { account: 'sam@outlook.com', added: 1 });

  const view = s.sent.find((x) => x.url.includes('/calendarView'));
  assert.equal(view.headers.prefer, 'outlook.timezone="UTC"');
  assert.match(view.url, /\/me\/calendars\/AAA%3D\/calendarView/);
  const accountId = s.db.prepare('SELECT id FROM accounts').get().id;
  assert.equal(s.vault.get(`oauth:${accountId}`), 'ref1', 'rotated token kept');

  const me = { kind: 'member', id: 4, role: 'adult' };
  assert.deepEqual(listEvents(s.db, me, '2026-12-01', '2026-12-31').events.map((e) => [e.day, e.time, e.name, e.place]),
    [['2026-12-10', '10:00', 'Dentist', 'Clinic'], ['2026-12-12', '17:30', 'Swim', ''], ['2026-12-25', null, 'Holiday', '']]);

  const [cal] = s.links.list(4);
  await s.links.sync(4, cal.id);
  assert.equal(s.vault.get(`oauth:${accountId}`), 'ref2');
  await s.links.remove(4, cal.id);
  assert.equal(s.vault.peek(`oauth:${accountId}`).saved, false, 'signed out by deleting the token');
});

test('a paging link off Graph is refused, so the token never leaves Microsoft', async () => {
  const s = setup({ nextLink: 'https://evil.example/steal' });
  s.db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (4, 'Sam', 'adult', 0)").run();
  await signIn(s);
  assert.equal(s.links.list(4)[0].error, 'microsoft_unreachable');
  assert.ok(!s.sent.some((x) => x.url.startsWith('https://evil.example')));
});

test('Outlook times move from UTC to the home clock; all-day keeps its date', () => {
  assert.deepEqual(microsoftStart({ start: { dateTime: '2026-12-31T20:00:00.0000000' } }, 'Asia/Singapore'), { day: '2027-01-01', time: '04:00' });
  assert.deepEqual(microsoftStart({ isAllDay: true, start: { dateTime: '2026-12-25T00:00:00.0000000' } }, 'Asia/Singapore'), { day: '2026-12-25', time: null });
  assert.equal(microsoftStart({ start: { dateTime: 'soon' } }, 'UTC'), null);
});
