import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { createHub, hostAllowed } from '../src/server.js';
import { createWeather } from '../src/weather.js';
import { createVault } from '../src/vault.js';
import { randomBytes } from 'node:crypto';

let server, base, db;
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  const weather = createWeather(db, async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ results: [{ name: 'Paris', country: 'France', latitude: 48.85341, longitude: 2.3488 }] }) }));
  server = createHub({ db, vault: createVault(db, randomBytes(32)), weather, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const json = (method, path, body, headers = {}) => fetch(base + path, {
  method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body),
});
const cookieOf = (res) => res.headers.get('set-cookie').split(';')[0];

function raw(path, headers) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    request({ host: '127.0.0.1', port, path, headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
}

test('host check blocks DNS rebinding names', () => {
  for (const h of ['192.168.1.20:8080', '[::1]:8080', 'localhost', 'irori.local', 'hub.tail1234.ts.net']) assert.ok(hostAllowed(h), h);
  for (const h of ['evil.example', 'local', 'irori.local.evil.example', undefined]) assert.ok(!hostAllowed(h), String(h));
  assert.ok(hostAllowed('home.example:8080', ['home.example']));
});

test('unknown Host header is refused before anything else', async () => {
  assert.equal(await raw('/', { host: 'evil.example' }), 421);
  assert.equal(await raw('/', { host: '127.0.0.1' }), 200);
});

test('app shell is served with security headers', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /script-src 'self';/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(await res.text(), /<title>irori<\/title>/);
});

test('static files cannot escape the public folder', async () => {
  for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/%00', '/%E0%A4%A']) {
    assert.ok([400, 404].includes(await raw(p, { host: '127.0.0.1' })), p);
  }
});

test('writes need JSON and a matching origin', async () => {
  const form = await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'pin=8888' });
  assert.equal(form.status, 415);
  assert.equal((await json('POST', '/api/session', { pin: '8888' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await json('POST', '/api/session', { pin: '8888' }, { origin: 'null' })).status, 403);
  assert.equal((await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' })).status, 400);
  assert.equal((await json('POST', '/api/session', { pin: 'x'.repeat(20_000) })).status, 413);
});

const get = (path, cookie) => fetch(base + path, { headers: { cookie } }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
const call = async (method, path, body, cookie) => { const r = await json(method, path, body ?? {}, { cookie }); return { status: r.status, ...(r.status === 204 ? {} : await r.json().catch(() => ({}))) }; };
let adminCookie;

test('full first-run flow: 8888, forced change, new PIN', async () => {
  assert.deepEqual(await (await fetch(base + '/api/me')).json(), { signedIn: false, passkeysHere: false, homeName: 'irori' });
  assert.equal((await fetch(base + '/api/anything')).status, 401);
  assert.equal((await fetch(base + '/api/weather')).status, 401, 'weather needs sign-in');

  const wrong = await json('POST', '/api/session', { pin: '1111' });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).triesLeft, 4, 'rejected requests above never reached the PIN check');

  const signIn = await json('POST', '/api/session', { pin: '8888' });
  assert.equal(signIn.status, 200);
  assert.deepEqual(await signIn.json(), { mustChangePin: true });
  assert.match(signIn.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Path=\//);
  const cookie = cookieOf(signIn);

  const me = await get('/api/me', cookie);
  assert.equal(me.mustChangePin, true);
  assert.equal(me.profile.role, 'admin', 'the screen starts as whoever signed it in');
  assert.equal((await fetch(base + '/api/anything', { headers: { cookie } })).status, 403, 'everything else waits for the change');
  assert.equal((await call('POST', '/api/profile', { to: 'guest' }, cookie)).status, 403);
  assert.equal((await call('PUT', '/api/pin', { memberId: me.setupMemberId, current: '8888', next: '1234' }, cookie)).error, 'weak_pin');
  assert.equal((await call('PUT', '/api/pin', { memberId: me.setupMemberId, current: '8888', next: '4719' }, cookie)).status, 200);
  assert.equal((await get('/api/me', cookie)).mustChangePin, false, 'this screen stays signed in');
  assert.equal((await json('POST', '/api/session', { pin: '8888' })).status, 401, 'setup PIN no longer works');
  adminCookie = cookie;
});

test('settings need an admin PIN on top of the profile', async () => {
  const cookie = adminCookie;
  assert.equal((await get('/api/weather', cookie)).status, 200, 'anyone signed in sees the weather');
  assert.equal((await get('/api/weather/places?q=Paris', cookie)).error, 'admin_required');
  assert.equal((await call('PUT', '/api/weather', { units: 'F' }, cookie)).error, 'admin_required');
  assert.equal((await call('POST', '/api/admin', { pin: '1111' }, cookie)).error, 'wrong_pin');
  assert.equal((await call('POST', '/api/admin', { pin: '4719' }, cookie)).status, 200);
  assert.equal((await get('/api/me', cookie)).admin, true);

  assert.equal((await get('/api/weather/places?q=P', cookie)).status, 422);
  assert.deepEqual((await get('/api/weather/places?q=Paris', cookie)).places, [{ name: 'Paris', region: '', country: 'France', lat: 48.85, lon: 2.35 }]);
  assert.equal((await call('PUT', '/api/weather', { units: 'K' }, cookie)).status, 422);
  assert.equal((await call('PUT', '/api/weather', { units: 'F' }, cookie)).status, 200);
  assert.equal((await get('/api/weather', cookie)).units, 'F');
});

test('members, their PINs and switching who uses the screen', async () => {
  const cookie = adminCookie;
  const sam = (await call('POST', '/api/members', { name: 'Sam', role: 'adult' }, cookie)).member;
  const mia = (await call('POST', '/api/members', { name: 'Mia', role: 'child' }, cookie)).member;
  assert.equal(sam.pin, 'unset');
  assert.equal((await call('POST', '/api/members', { name: '', role: 'adult' }, cookie)).error, 'bad_name');

  assert.equal((await call('PUT', `/api/members/${sam.id}/pin`, { next: '5820' }, cookie)).status, 200);
  assert.equal((await call('PUT', `/api/members/${sam.id}/pin`, { next: '6031' }, cookie)).error, 'pin_exists');
  assert.equal((await call('PATCH', '/api/members/999', { name: 'X' }, cookie)).status, 404);

  // A child switches with a tap and loses admin; settings close.
  assert.equal((await call('POST', '/api/profile', { to: mia.id }, cookie)).profile.name, 'Mia');
  const asMia = await get('/api/me', cookie);
  assert.equal(asMia.admin, false);
  assert.equal((await call('POST', '/api/members', { name: 'Zed', role: 'adult' }, cookie)).error, 'admin_required');

  // An adult needs their own PIN, not someone else's.
  assert.equal((await call('POST', '/api/profile', { to: sam.id, pin: '4719' }, cookie)).error, 'wrong_pin');
  assert.equal((await call('POST', '/api/profile', { to: sam.id, pin: '5820' }, cookie)).profile.name, 'Sam');
  assert.equal((await call('POST', '/api/profile', { to: 'guest' }, cookie)).profile.kind, 'guest');
  assert.equal((await call('POST', '/api/profile', { to: 'household' }, cookie)).profile.kind, 'household');

  // Sam's PIN signs in another screen; clearing it signs that screen out.
  const samScreen = cookieOf(await json('POST', '/api/session', { pin: '5820' }));
  assert.equal((await get('/api/me', samScreen)).profile.name, 'Sam');
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  assert.equal((await call('DELETE', `/api/members/${sam.id}/pin`, {}, cookie)).status, 200);
  assert.equal((await get('/api/me', samScreen)).signedIn, false);
  assert.equal((await call('POST', '/api/profile', { to: sam.id, pin: '5820' }, cookie)).error, 'no_pin');

  // Removing a member; admins can't be removed or demoted away.
  const [admin] = (await get('/api/me', cookie)).members;
  assert.equal((await call('PATCH', `/api/members/${admin.id}`, { role: 'adult' }, cookie)).error, 'last_admin');
  assert.equal((await call('DELETE', `/api/members/${admin.id}`, {}, cookie)).error, 'self');
  const left = await call('DELETE', `/api/members/${mia.id}`, {}, cookie);
  assert.deepEqual(left.members.map((m) => m.name), ['Admin', 'Sam']);
  assert.equal((await call('PATCH', `/api/members/${sam.id}`, { name: 'Samantha' }, cookie)).members[1].name, 'Samantha');
});

test('the audit log records what people did, and only admins can read it', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await get('/api/audit', cookie)).error, 'admin_required');
  for (let i = 0; i < 5; i++) await call('POST', '/api/admin', { pin: '0000' }, cookie);
  // Every keypad is paused now, so read the log straight from the hub's database, then lift the pause.
  const lines = db.prepare('SELECT who, what FROM audit ORDER BY id').all().map((r) => `${r.who}: ${r.what}`);
  assert.deepEqual(lines, [
    'Admin: Signed in a screen',
    'Admin: Changed the setup PIN 8888',
    'Admin: Opened admin settings',
    'Admin: Changed the weather settings',
    'Admin: Added Sam as an Adult',
    'Admin: Added Mia as a Child',
    'Admin: Set Sam’s PIN',
    'Sam: Signed in a screen',
    'Admin: Opened admin settings',
    'Admin: Cleared Sam’s PIN',
    'Admin: Removed Mia',
    'Admin: Renamed Sam to Samantha',
    'Someone: Wrong PIN 5 times. Every keypad paused for 30 s',
  ]);
  db.prepare("UPDATE settings SET value = '0' WHERE key = 'pin_locked_until'").run();
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  const page = await get('/api/audit', cookie);
  assert.equal(page.entries.length, 8);
  assert.ok(page.total > 8);
  assert.equal(page.entries[0].what, 'Opened admin settings');
});

test('a lockout tells the admins, on their own screens only', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  const home = await get('/api/notices', cookie);
  assert.ok(!home.notices.some((n) => n.kind === 'lockout'), 'the shared screen never shows admin notices');
  const admin = db.prepare("SELECT id FROM members WHERE role = 'admin'").get().id;
  await call('POST', '/api/profile', { to: admin, pin: '4719' }, cookie);
  const mine = await get('/api/notices', cookie);
  const n = mine.notices.find((x) => x.kind === 'lockout');
  assert.equal(n.level, 'alert');
  assert.equal(n.read, false);
  assert.equal((await call('POST', '/api/notices/read', { ids: [n.id] }, cookie)).unread, mine.unread - 1);
  const live = await fetch(`${base}/api/notices/live`, { headers: { cookie } });
  assert.equal(live.headers.get('content-type'), 'text/event-stream');
  await live.body.cancel();
  assert.equal((await fetch(`${base}/api/notices/live`)).status, 401, 'a stream needs a signed-in screen');
  await call('POST', '/api/profile', { to: 'household' }, cookie);
});

test('admins see every signed-in screen, sign one out, and pair the kiosk', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  const extra = cookieOf(await json('POST', '/api/session', { pin: '4719' }, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1' }));
  let list = await get('/api/screens', cookie);
  const phone = list.screens.find((x) => x.label === 'Safari on iPhone');
  assert.ok(phone && list.current && phone.id !== list.current);
  assert.equal((await call('DELETE', `/api/screens/${phone.id}`, {}, cookie)).status, 200);
  assert.equal((await get('/api/me', extra)).signedIn, false);
  list = await call('PUT', '/api/screens/kiosk', { on: true }, cookie);
  assert.equal(list.screens[0].kind, 'kiosk');
  assert.equal(list.screens[0].id, list.current);
  assert.equal((await call('PUT', '/api/screens/kiosk', { on: 'yes' }, cookie)).status, 422);
  await call('PUT', '/api/screens/kiosk', { on: false }, cookie);
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await get('/api/screens', cookie)).error, 'admin_required');
});

test('the recovery key is for admins only, and viewing it is logged', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  assert.equal((await get('/api/vault', cookie)).locked, false);
  const { recoveryKey } = await call('POST', '/api/vault/recovery', {}, cookie);
  assert.match(recoveryKey, /^([0-9A-HJKMNP-TV-Z]{4}-){12}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(db.prepare('SELECT what FROM audit ORDER BY id DESC LIMIT 1').get().what, 'Viewed the recovery key');
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('POST', '/api/vault/recovery', {}, cookie)).error, 'admin_required');
});

test('admins name the home, 1 to 6 characters', async () => {
  const cookie = adminCookie;
  assert.equal((await get('/api/me', cookie)).homeName, 'irori');
  assert.equal((await call('PUT', '/api/home', { name: 'Tan' }, cookie)).error, 'admin_required');
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  for (const name of ['', '   ', 'Sevenxx', 'a‮b', 42]) assert.equal((await call('PUT', '/api/home', { name }, cookie)).error, 'bad_home_name', String(name));
  assert.equal((await call('PUT', '/api/home', { name: ' Café🏠 ' }, cookie)).homeName, 'Café🏠', 'an emoji counts as one');
  assert.equal((await (await fetch(base + '/api/me')).json()).homeName, 'Café🏠', 'the sign-in sheet shows it too');
  await call('PUT', '/api/home', { name: 'irori' }, cookie);
});

test('the calendar follows the profile on the screen', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  const cal = await get('/api/calendar?from=2026-12-01&to=2026-12-31', cookie);
  assert.deepEqual(cal.calendars.map((c) => c.name), ['Household']);
  assert.equal((await get('/api/calendar?from=2026-12-01', cookie)).error, 'bad_range');
  const added = await call('POST', '/api/events', { calendarId: 1, day: '2026-12-24', time: '18:30', name: 'Dinner', place: '' }, cookie);
  assert.equal(added.status, 201);
  assert.equal((await call('POST', '/api/events', { calendarId: 1, day: '2026-12-24', name: '' }, cookie)).error, 'bad_name');
  assert.equal((await call('POST', '/api/events', { calendarId: 999, day: '2026-12-24', name: 'X' }, cookie)).status, 404);
  assert.equal((await call('PATCH', `/api/events/${added.event.id}`, { day: '2026-12-25', time: '', name: 'Lunch' }, cookie)).event.time, null);

  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.deepEqual((await get('/api/calendar?from=2026-12-01&to=2026-12-31', cookie)).events, [], 'guests see no calendar');
  assert.equal((await call('DELETE', `/api/events/${added.event.id}`, {}, cookie)).status, 404);
  assert.equal((await call('PUT', '/api/calendars/1', { shared: true }, cookie)).status, 404);

  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('PUT', '/api/calendars/1', { shared: true }, cookie)).error, 'not_yours', 'nobody owns the household calendar');
  assert.equal((await call('DELETE', `/api/events/${added.event.id}`, {}, cookie)).status, 200);
});

test('linked calendars: the household’s need an admin, your own need your own PIN', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  const sam = (await get('/api/me', cookie)).members.find((m) => m.name === 'Samantha');
  await call('PUT', `/api/members/${sam.id}/pin`, { next: '5820' }, cookie);
  assert.deepEqual((await get('/api/links?owner=home', cookie)).links, []);
  assert.equal((await call('POST', '/api/links', { owner: 'home', name: 'School', url: 'http://example.com/a.ics' }, cookie)).error, 'link_refused');
  assert.equal((await call('POST', '/api/links', { owner: 'home', name: 'School', url: 'https://192.168.1.1/a.ics' }, cookie)).error, 'link_refused');
  assert.equal((await get('/api/links?owner=999', cookie)).status, 404);

  await call('POST', '/api/profile', { to: sam.id, pin: '5820' }, cookie);
  assert.equal((await get('/api/links?owner=home', cookie)).error, 'admin_required');
  assert.equal((await get(`/api/links?owner=${sam.id}`, cookie)).error, 'not_yours', 'being on the screen is not enough');
  assert.equal((await call('POST', '/api/self', { pin: '4719' }, cookie)).error, 'wrong_pin', 'only their own PIN');
  assert.equal((await call('POST', '/api/self', { pin: '5820' }, cookie)).self, true);
  assert.equal((await get('/api/me', cookie)).self, true);
  assert.deepEqual((await get(`/api/links?owner=${sam.id}`, cookie)).links, []);
  assert.equal((await get('/api/links?owner=home', cookie)).error, 'admin_required');
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await get('/api/me', cookie)).self, false, 'switching away ends it');
});

test('only an admin saves the Google and Microsoft app keys, and it never comes back', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('PUT', '/api/apps/google', { clientId: 'x', clientSecret: 'y' }, cookie)).error, 'admin_required');
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  assert.deepEqual((await get('/api/links?owner=home', cookie)).ready, { google: false, microsoft: false });
  assert.equal((await call('POST', '/api/links/google/start', { owner: 'home' }, cookie)).error, 'no_app_key');
  assert.equal((await call('PUT', '/api/apps/google', { clientId: 'x', clientSecret: 'y' }, cookie)).error, 'bad_client_id');
  const saved = await call('PUT', '/api/apps/google', { clientId: '123456789012-abcdefghij.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijk' }, cookie);
  assert.equal(saved.saved, true);
  assert.ok(!JSON.stringify(await get('/api/apps/google', cookie)).includes('GOCSPX'));
  assert.deepEqual((await get('/api/links?owner=home', cookie)).ready, { google: true, microsoft: false });
  assert.equal((await call('POST', '/api/links/google/poll', { owner: 'home', flowId: 'nope' }, cookie)).status, 410);
  assert.equal((await call('POST', '/api/links/google/finish', { owner: 'home', flowId: 'nope', remoteIds: ['a'] }, cookie)).status, 410);
  assert.equal((await call('DELETE', '/api/apps/google', {}, cookie)).saved, false);
  assert.equal((await call('PUT', '/api/apps/microsoft', { clientId: 'not-a-guid' }, cookie)).error, 'bad_client_id');
  assert.equal((await call('PUT', '/api/apps/microsoft', { clientId: '3F2504E0-4F89-11D3-9A0C-0305E82C3301' }, cookie)).saved, true);
  assert.deepEqual((await get('/api/links?owner=home', cookie)).ready, { google: false, microsoft: true });
  assert.equal((await call('POST', '/api/links/microsoft/poll', { owner: 'home', flowId: 'nope' }, cookie)).status, 410);
  assert.equal((await call('POST', '/api/links/yahoo/start', { owner: 'home' }, cookie)).status, 404);
  assert.equal((await call('DELETE', '/api/apps/microsoft', {}, cookie)).saved, false);
});

test('the picked outside calendar is written there first; if that fails nothing is kept', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  const acc = Number(db.prepare("INSERT INTO accounts (owner_id, provider, label, created_at) VALUES (NULL, 'google', 'x@example.com', 0)").run().lastInsertRowid);
  const id = Number(db.prepare("INSERT INTO calendars (owner_id, kind, name, account_id, remote_id) VALUES (NULL, 'google', 'Family', ?, 'g1')").run(acc).lastInsertRowid);
  assert.equal((await call('POST', `/api/links/${id}/write`, { owner: 'home', on: true }, cookie)).status, 409, 'needs a sign-in with edit permission');
  assert.equal((await call('POST', '/api/links/google/allow', { owner: 'home', flowId: 'nope', calendarId: id }, cookie)).status, 410);
  db.prepare('UPDATE accounts SET can_write = 1 WHERE id = ?').run(acc);
  assert.equal((await call('POST', `/api/links/${id}/write`, { owner: 'home', on: true }, cookie)).links.find((l) => l.id === id).writable, true);
  assert.equal((await get('/api/calendar?from=2026-12-01&to=2026-12-31', cookie)).calendars.find((c) => c.id === id).canWrite, true);
  const r = await call('POST', '/api/events', { calendarId: id, day: '2026-12-24', time: '18:00', name: 'Party', place: '' }, cookie);
  assert.equal(r.error, 'signin_expired', 'no token, so Google was never reached');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events WHERE calendar_id = ?').get(id).n, 0);
  assert.ok((await get('/api/audit', cookie)).entries.some((e) => /Picked Family for new events for the household/.test(e.what)));
  await call('DELETE', `/api/links/${id}`, { owner: 'home' }, cookie);
});

test('linked lists: managed like linked calendars, and a to-do is changed at its service first', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await get('/api/listlinks?owner=home', cookie)).error, 'admin_required');
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  assert.deepEqual((await get('/api/listlinks?owner=home', cookie)).ready, { microsoft: false, google: false, notion: true }, 'Notion needs no app key: each link brings its own');
  assert.equal((await call('POST', '/api/listlinks/microsoft/start', { owner: 'home' }, cookie)).error, 'no_app_key');
  assert.equal((await call('POST', '/api/listlinks/google/start', { owner: 'home' }, cookie)).error, 'no_app_key', 'Google Tasks needs the home’s web app key');
  assert.equal((await call('PUT', '/api/apps/google_web', { clientId: '1234567890-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijkl' }, cookie)).saved, true);
  const g = await call('POST', '/api/listlinks/google/start', { owner: 'home' }, cookie);
  assert.equal(new URL(g.authUrl).searchParams.get('redirect_uri'), 'http://localhost/oauth/google', 'no Tailscale address here, so the way back is pasted');
  assert.equal(g.paste, true);
  assert.equal((await call('POST', '/api/listlinks/google/paste', { owner: 'home', flowId: g.flowId, address: 'http://localhost/oauth/google?state=wrong&code=c' }, cookie)).error, 'bad_address');
  assert.equal((await call('POST', '/api/listlinks/microsoft/paste', { owner: 'home', flowId: 'x' }, cookie)).status, 404, 'only browser sign-ins take a pasted address');
  const back = await fetch(`${base}/oauth/google?state=${'x'.repeat(43)}&code=c`);
  assert.equal(back.status, 400, 'an unknown sign-in finishes nothing');
  assert.match(await back.text(), /didn’t finish/);
  await call('DELETE', '/api/apps/google_web', {}, cookie);
  assert.equal((await call('POST', '/api/listlinks', { owner: 'home', name: 'x', url: 'https://example.com/a.ics' }, cookie)).status, 404, 'no ICS for lists');
  assert.equal((await call('POST', '/api/listlinks/notion/start', { owner: 'home', token: 'not-a-key' }, cookie)).error, 'bad_notion_key', 'checked before anything is sent to Notion');
  assert.deepEqual((await get('/api/notelinks?owner=home', cookie)).ready, { microsoft: false, notion: true });
  assert.equal((await call('POST', '/api/notelinks/microsoft/start', { owner: 'home' }, cookie)).error, 'no_app_key');
  assert.equal((await call('POST', '/api/notelinks/microsoft/allow', { owner: 'home', flowId: 'x' }, cookie)).status, 404, 'nothing to allow: linked notes are two-way from the first sign-in');
  assert.equal((await call('POST', '/api/notelinks/1/write', { owner: 'home', on: true }, cookie)).status, 404);
  const acc = Number(db.prepare("INSERT INTO accounts (owner_id, provider, label, created_at) VALUES (NULL, 'microsoft_todo', 'x@outlook.com', 0)").run().lastInsertRowid);
  const id = Number(db.prepare("INSERT INTO lists (owner_id, name, created_at, account_id, remote_id) VALUES (NULL, 'Chores', 0, ?, 'L1')").run(acc).lastInsertRowid);
  assert.equal((await call('POST', `/api/listlinks/${id}/write`, { owner: 'home', on: true }, cookie)).status, 404, 'lists are always two-way');
  assert.equal((await call('POST', '/api/listlinks/microsoft/allow', { owner: 'home', flowId: 'x', listId: id }, cookie)).status, 404);
  assert.equal((await call('DELETE', `/api/lists/${id}`, {}, cookie)).error, 'linked', 'unlinked in Settings, not from the list');
  const r = await call('POST', `/api/lists/${id}/todos`, { text: 'Bins' }, cookie);
  assert.equal(r.error, 'signin_expired', 'no token, so Microsoft was never reached');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM todos WHERE list_id = ?').get(id).n, 0);
  await call('DELETE', `/api/listlinks/${id}`, { owner: 'home' }, cookie);
  assert.ok((await get('/api/audit', cookie)).entries.some((e) => /Removed the linked list Chores from the household/.test(e.what)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE id = ?').get(acc).n, 0);
});

test('to-do lists follow the profile on the screen, and Today shows what’s due', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  const list = await call('POST', '/api/lists', { name: 'Chores' }, cookie);
  assert.equal(list.status, 201);
  const { today } = await get('/api/today', cookie);
  assert.match(today, /^\d{4}-\d\d-\d\d$/);
  const t = await call('POST', `/api/lists/${list.list.id}/todos`, { text: 'Bins out', due: today }, cookie);
  assert.equal(t.status, 201);
  assert.deepEqual((await get('/api/today', cookie)).todos.map((x) => x.text), ['Bins out']);
  assert.equal((await call('PUT', `/api/todos/${t.todo.id}/done`, { done: true }, cookie)).todo.done, true);
  assert.deepEqual((await get('/api/today', cookie)).todos, []);
  assert.equal((await get(`/api/lists/${list.list.id}/todos`, cookie)).done.total, 1);
  assert.equal((await call('POST', '/api/lists', { name: 'chores' }, cookie)).status, 409);

  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.deepEqual((await get('/api/lists', cookie)).lists, []);
  assert.equal((await get(`/api/lists/${list.list.id}/todos`, cookie)).status, 404);
  assert.equal((await call('DELETE', `/api/todos/${t.todo.id}`, {}, cookie)).status, 404);

  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('DELETE', `/api/lists/${list.list.id}`, {}, cookie)).status, 200);
});

test('notes take handwriting bigger than other requests, up to a limit', async () => {
  const cookie = adminCookie;
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  const p = Array.from({ length: 6000 }, (_, i) => i % 1000);
  const big = await call('POST', '/api/notes', { kind: 'ink', strokes: [{ c: 'ink', w: 1, p }] }, cookie);
  assert.equal(big.status, 201, 'about 25 KB of strokes');
  assert.equal((await call('PUT', `/api/notes/${big.note.id}/pin`, { pinned: true }, cookie)).note.pinned, true);
  assert.equal((await get('/api/notes/pinned', cookie)).note.id, big.note.id);
  const huge = Array.from({ length: 70 }, () => ({ c: 'ink', w: 1, p: Array.from({ length: 1200 }, () => 999) }));
  assert.equal((await call('POST', '/api/notes', { kind: 'ink', strokes: huge }, cookie)).status, 413);
  assert.equal((await call('POST', '/api/lists', { name: 'x'.repeat(20_000) }, cookie)).status, 413, 'other requests keep the small limit');
  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.equal((await get('/api/notes/pinned', cookie)).note, null);
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('DELETE', `/api/notes/${big.note.id}`, {}, cookie)).status, 200);
});

test('email settings are for admins, and the password never comes back', async () => {
  const cookie = adminCookie;
  db.prepare("UPDATE settings SET value = '0' WHERE key = 'pin_locked_until'").run();
  await call('POST', '/api/admin', { pin: '4719' }, cookie);
  const saved = await call('PUT', '/api/notify/email', { on: true, host: 'smtp.example.com', port: 587, user: 'me', password: 'app-password-9876', from: 'home@example.com' }, cookie);
  assert.equal(saved.status, 200);
  assert.equal(saved.email.passwordEnd, '9876');
  const got = await get('/api/notify', cookie);
  assert.ok(!JSON.stringify(got).includes('app-password'));
  assert.equal((await call('PUT', '/api/notify/email', { host: 'bad host', port: 587, from: 'home@example.com' }, cookie)).error, 'smtp_bad_server');
  const sam = got.contacts[1];
  assert.equal((await call('PUT', `/api/members/${sam.id}/contact`, { email: 'nope', notifyEmail: true }, cookie)).error, 'bad_email');
  const c = await call('PUT', `/api/members/${sam.id}/contact`, { email: 'sam@example.com', notifyEmail: true }, cookie);
  assert.deepEqual(c.contacts.find((x) => x.id === sam.id), { id: sam.id, email: 'sam@example.com', notifyEmail: true, telegram: null, phones: 0 });
  assert.equal((await call('POST', `/api/members/${sam.id}/telegram`, {}, cookie)).error, 'telegram_not_set_up');
  assert.equal((await call('PUT', '/api/notify/telegram', { token: 'nope', on: true }, cookie)).error, 'telegram_bad_token');
  assert.equal((await call('PUT', '/api/notify/rules', { quiet: { on: true, from: '9pm', to: '07:00' } }, cookie)).error, 'bad_quiet_hours');
  assert.equal((await get('/api/health', cookie)).ha, 'off', 'no chip until Home Assistant is linked');
  assert.equal((await call('PUT', '/api/ha', { url: 'http://ha.local/x', token: 't' }, cookie)).error, 'ha_bad_url');
  assert.equal((await get('/api/ha', cookie)).ha.state, 'off');
  const ruled = await call('PUT', '/api/notify/rules', { kinds: { lockout: { telegram: false } }, quiet: { on: true, from: '22:00', to: '07:00' } }, cookie);
  assert.deepEqual([ruled.rules.kinds[0].email, ruled.rules.kinds[0].telegram, ruled.rules.quiet.on], [true, false, true]);
  assert.ok(!(await get('/api/me', cookie)).members.some((m) => 'email' in m), 'addresses stay off the member list');
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await get('/api/notify', cookie)).error, 'admin_required');
  assert.equal((await get('/api/ha', cookie)).error, 'admin_required');
  assert.equal((await get('/api/health', cookie)).ha, 'off');
  assert.equal((await call('PUT', '/api/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: {} }, cookie)).error, 'member_only', 'the shared screen can’t take phone notifications');
  assert.equal((await call('POST', '/api/push/check', {}, cookie)).for, null);
  await call('POST', '/api/profile', { to: got.contacts[0].id, pin: '4719' }, cookie);
  assert.equal((await call('PUT', '/api/push', { endpoint: 'https://192.168.1.10/steal', keys: {} }, cookie)).error, 'push_bad_service');
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('POST', `/api/members/${sam.id}/telegram`, {}, cookie)).error, 'admin_required');
});

test('changing your own PIN needs the current one and signs out its other screens', async () => {
  const [admin] = (await get('/api/me', adminCookie)).members;
  const other = cookieOf(await json('POST', '/api/session', { pin: '4719' }));
  assert.equal((await call('PUT', '/api/pin', { memberId: admin.id, current: '0000', next: '6031' }, adminCookie)).error, 'wrong_pin');
  assert.equal((await call('PUT', '/api/pin', { memberId: admin.id, current: '4719', next: '6031' }, adminCookie)).status, 200);
  assert.equal((await get('/api/me', other)).signedIn, false);
  assert.equal((await get('/api/me', adminCookie)).signedIn, true);

  const out = await json('DELETE', '/api/session', {}, { cookie: adminCookie });
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await get('/api/me', adminCookie)).signedIn, false);
});
