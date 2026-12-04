import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensurePin } from '../src/auth.js';
import { createHub, hostAllowed } from '../src/server.js';
import { createWeather } from '../src/weather.js';

let server, base;
before(async () => {
  const db = openDb(':memory:');
  await ensurePin(db);
  const weather = createWeather(db, async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ results: [{ name: 'Paris', country: 'France', latitude: 48.85341, longitude: 2.3488 }] }) }));
  server = createHub({ db, weather, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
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

test('full first-run flow: 8888, forced change, new PIN, sign out', async () => {
  assert.deepEqual(await (await fetch(base + '/api/me')).json(), { signedIn: false, mustChangePin: false });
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

  assert.deepEqual(await (await fetch(base + '/api/me', { headers: { cookie } })).json(), { signedIn: true, mustChangePin: true });
  assert.equal((await fetch(base + '/api/anything', { headers: { cookie } })).status, 403, 'everything else waits for the change');
  assert.deepEqual(await (await json('PUT', '/api/pin', { current: '8888', next: '1234' }, { cookie })).json(), { error: 'weak_pin' });

  const changed = await json('PUT', '/api/pin', { current: '8888', next: '4719' }, { cookie });
  assert.equal(changed.status, 200);
  assert.equal((await fetch(base + '/api/me', { headers: { cookie } }).then((r) => r.json())).signedIn, false, 'old cookie is dropped');
  const fresh = cookieOf(changed);
  assert.deepEqual(await (await fetch(base + '/api/me', { headers: { cookie: fresh } })).json(), { signedIn: true, mustChangePin: false });
  assert.equal((await fetch(base + '/api/anything', { headers: { cookie: fresh } })).status, 404);

  assert.equal((await json('POST', '/api/session', { pin: '8888' })).status, 401, 'setup PIN no longer works');

  assert.equal((await fetch(base + '/api/weather/places?q=P', { headers: { cookie: fresh } })).status, 422);
  const found = await (await fetch(base + '/api/weather/places?q=Paris', { headers: { cookie: fresh } })).json();
  assert.deepEqual(found.places, [{ name: 'Paris', region: '', country: 'France', lat: 48.85, lon: 2.35 }]);
  assert.equal((await json('PUT', '/api/weather', { units: 'K' }, { cookie: fresh })).status, 422);
  assert.equal((await json('PUT', '/api/weather', { units: 'F' }, { cookie: fresh })).status, 200);
  assert.equal((await fetch(base + '/api/weather', { headers: { cookie: fresh } }).then((r) => r.json())).units, 'F');
  const out = await json('DELETE', '/api/session', {}, { cookie: fresh });
  assert.equal(out.status, 204);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await fetch(base + '/api/me', { headers: { cookie: fresh } }).then((r) => r.json())).signedIn, false);
});
