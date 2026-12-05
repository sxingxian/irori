import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { createHub } from '../src/server.js';
import { createWeather } from '../src/weather.js';
import { createVault } from '../src/vault.js';
import { randomBytes } from 'node:crypto';
import { createAuthenticator } from './authenticator.js';

const HOST = 'hub.tail1.ts.net';
const rp = { rpId: HOST, origin: `https://${HOST}` };
let server, db;
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  server = createHub({ db, vault: createVault(db, randomBytes(32)), weather: createWeather(db, async () => { throw new Error('offline'); }), publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});
after(() => server.close());

// Speaks to the hub as a browser on its Tailscale HTTPS name would.
function call(method, path, body, { cookie, host = HOST, https = true } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const headers = { host, 'content-type': 'application/json', ...(https ? { 'x-forwarded-proto': 'https', origin: `https://${host}` } : {}), ...(cookie ? { cookie } : {}) };
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0]?.split(';')[0], ...(text ? JSON.parse(text) : {}) }));
    });
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : data);
  });
}

test('passkeys: add one as yourself, sign in with it, open Settings with it, lose it', async () => {
  // First run over the Tailscale name, with the setup PIN.
  const first = await call('POST', '/api/session', { pin: '8888' });
  const cookie = first.cookie;
  const me0 = await call('GET', '/api/me', undefined, { cookie });
  const admin0 = { id: me0.setupMemberId };
  await call('PUT', '/api/pin', { memberId: me0.setupMemberId, current: '8888', next: '4719' }, { cookie });
  assert.equal((await call('GET', '/api/me', undefined, { cookie })).passkeysHere, true);
  assert.equal((await call('GET', '/api/me', undefined, { cookie, host: '192.168.1.20', https: false })).passkeysHere, false, 'never on an IP address');

  // The screen starts as Admin, who adds a passkey.
  const phone = createAuthenticator(rp);
  const regOpts = await call('POST', '/api/passkeys/mine/options', {}, { cookie });
  assert.equal(regOpts.rp.id, HOST);
  assert.equal(regOpts.authenticatorSelection.userVerification, 'required');
  assert.notEqual(regOpts.user.id, String(me0.setupMemberId), 'a random handle, not the row id');
  const added = await call('POST', '/api/passkeys/mine', { credential: phone.create(regOpts) }, { cookie });
  assert.equal(added.myPasskeys.length, 1);
  assert.equal((await call('POST', '/api/passkeys/mine', { credential: phone.create(regOpts) }, { cookie })).error, 'expired', 'a challenge works once');

  // Another device signs in with it, no PIN.
  const loginOpts = await call('POST', '/api/passkeys/options', {});
  const signed = await call('POST', '/api/passkeys/signin', { credential: phone.get(loginOpts) });
  assert.equal(signed.status, 200);
  const other = signed.cookie;
  assert.equal((await call('GET', '/api/me', undefined, { cookie: other })).profile.name, 'Admin');

  // A phishing page on another name can't use the challenge.
  const opts2 = await call('POST', '/api/passkeys/options', {});
  assert.equal((await call('POST', '/api/passkeys/signin', { credential: phone.get(opts2, { origin: 'https://evil.example' }) })).error, 'passkey_refused');

  // From outside (the Tailscale name), a PIN no longer opens Settings; the passkey does.
  await call('POST', '/api/profile', { to: 'household' }, { cookie: other });
  assert.equal((await call('GET', '/api/me', undefined, { cookie: other })).outside, true);
  assert.equal((await call('POST', '/api/admin', { pin: '4719' }, { cookie: other })).error, 'passkey_required');
  assert.equal((await call('POST', '/api/profile', { to: admin0.id, pin: '4719' }, { cookie: other })).status, 200, 'PINs still switch people over Tailscale');
  await call('POST', '/api/profile', { to: 'household' }, { cookie: other });
  const opts3 = await call('POST', '/api/passkeys/options', {});
  assert.equal((await call('POST', '/api/passkeys/use', { credential: phone.get(opts3), purpose: 'admin' }, { cookie: other })).admin, true);
  assert.equal((await call('GET', '/api/audit', undefined, { cookie: other })).entries[0].what, 'Opened admin settings with a passkey');

  // Lost phone: an admin removes all of Admin's passkeys (here, their own), and the passkey stops working.
  const [admin] = (await call('GET', '/api/me', undefined, { cookie: other })).members;
  assert.equal(admin.passkeys, 1);
  assert.equal((await call('DELETE', `/api/members/${admin.id}/passkeys`, {}, { cookie: other })).status, 200);
  const opts4 = await call('POST', '/api/passkeys/options', {});
  assert.equal((await call('POST', '/api/passkeys/signin', { credential: phone.get(opts4) })).error, 'unknown_passkey');
  assert.equal((await call('GET', '/api/me', undefined, { cookie })).signedIn, false, 'screens it signed in are signed out');
});

test('at home (an IP or .local name) an admin PIN still opens Settings', async () => {
  const s = (await call('POST', '/api/session', { pin: '4719' }, { host: 'irori.local', https: false })).cookie;
  assert.equal((await call('GET', '/api/me', undefined, { cookie: s, host: 'irori.local', https: false })).outside, false);
  assert.equal((await call('POST', '/api/admin', { pin: '4719' }, { cookie: s, host: 'irori.local', https: false })).status, 200);
});

test('children and Household can not add passkeys; plain http can not use them', async () => {
  const s = (await call('POST', '/api/session', { pin: '4719' })).cookie;
  await call('POST', '/api/profile', { to: 'household' }, { cookie: s });
  assert.equal((await call('POST', '/api/passkeys/mine/options', {}, { cookie: s })).error, 'not_yours');
  assert.equal((await call('POST', '/api/passkeys/options', {}, { host: 'irori.local', https: false })).error, 'passkeys_unavailable');
});
