import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { addMember, setPin } from '../src/members.js';
import { createHub } from '../src/server.js';
import { createVault } from '../src/vault.js';
import { cleanJpeg } from '../src/display.js';
import { auditPage } from '../src/audit.js';

// A JPEG skeleton: SOI, APP0 (JFIF), APP1 (Exif with a "GPS" tag), a comment, a quant table, then the scan.
const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01')), seg(0xe1, Buffer.from('Exif\0\0GPS 1.29N 103.85E')),
  seg(0xfe, Buffer.from('taken at home')), seg(0xdb, Buffer.alloc(65, 1)), seg(0xda, Buffer.alloc(8, 2)), Buffer.from([7, 7, 0xff, 0xd9]),
]);

test('photos keep the picture and lose camera, location and comments', () => {
  const out = cleanJpeg(JPEG);
  assert.ok(out);
  assert.ok(!out.includes('GPS') && !out.includes('taken at home'));
  assert.ok(out.includes('JFIF') && out.subarray(-4).equals(Buffer.from([7, 7, 0xff, 0xd9])));
  assert.equal(cleanJpeg(Buffer.from('<svg onload=alert(1)>')), null, 'not a JPEG');
  assert.equal(cleanJpeg(JPEG.subarray(0, 30)), null, 'cut short');
  assert.equal(cleanJpeg(Buffer.concat([JPEG.subarray(0, 2), Buffer.from([0xff, 0xe0, 0xff, 0xff])])), null, 'a length past the end');
});

let server, base, db;
const fakeHa = { start() {}, stop() {}, status: () => ({}), health: () => 'ok', onChange: () => () => {}, entities: () => [], areas: () => new Map() };
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  assert.equal(await setPin(db, 1, '5093'), null);
  addMember(db, { name: 'Kid', role: 'child' });
  server = createHub({ db, vault: createVault(db, randomBytes(32)), ha: fakeHa, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, body, cookie) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
};

test('backgrounds: the household’s is an admin’s, each member may pick their own', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  let r = await call('GET', '/api/display', undefined, cookie);
  assert.deepEqual([r.bg, r.grad, r.mine, r.photo], ['house', 'ember', null, null], 'the live house first');
  assert.equal((await call('PUT', '/api/display', { bg: 'gradient', grad: 'sea' }, cookie)).status, 403, 'Settings closed');
  assert.equal((await call('PUT', '/api/display/mine', { bg: 'plain', grad: 'sea' }, cookie)).status, 403, 'the household has no own');

  await call('POST', '/api/admin', { pin: '5093' }, cookie);
  assert.equal((await call('PUT', '/api/display', { bg: 'photo', grad: 'sea' }, cookie)).error, 'no_photo');
  assert.equal((await call('PUT', '/api/display', { bg: 'castle', grad: 'sea' }, cookie)).error, 'bad_value');
  assert.equal((await call('PUT', '/api/display', { bg: 'still', grad: 'sea' }, cookie)).bg, 'still');
  assert.equal((await call('PUT', '/api/display', { bg: 'gradient', grad: 'url(x)' }, cookie)).error, 'bad_value');
  r = await call('PUT', '/api/display', { bg: 'gradient', grad: 'sea' }, cookie);
  assert.deepEqual([r.bg, r.grad], ['gradient', 'sea']);

  // The photo: cleaned, then served to signed-in screens only.
  assert.equal((await call('PUT', '/api/display/photo', { data: 'not base64!' }, cookie)).error, 'bad_photo');
  r = await call('PUT', '/api/display/photo', { data: JPEG.toString('base64') }, cookie);
  assert.equal(r.bg, 'photo');
  const img = await fetch(`${base}/api/display/photo?v=${r.photo}`, { headers: { cookie } });
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(!Buffer.from(await img.arrayBuffer()).includes('GPS'));
  assert.equal((await fetch(`${base}/api/display/photo`)).status, 401, 'not without a session');

  // A child picks their own; it shows only while they use the screen.
  await call('POST', '/api/profile', { to: 2 }, cookie);
  assert.equal((await call('PUT', '/api/display/mine', { bg: 'photo', grad: 'sea' }, cookie)).error, 'bad_value', 'the photo is the household’s');
  r = await call('PUT', '/api/display/mine', { bg: 'gradient', grad: 'dusk' }, cookie);
  assert.deepEqual([r.bg, r.grad, r.photo, r.household.bg], ['gradient', 'dusk', null, 'photo']);
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('GET', '/api/display', undefined, cookie)).bg, 'photo');

  await call('POST', '/api/admin', { pin: '5093' }, cookie);
  r = await call('DELETE', '/api/display/photo', undefined, cookie);
  assert.deepEqual([r.bg, r.hasPhoto], ['house', false]);
  assert.deepEqual(auditPage(db, 0, 10).entries.map((e) => e.what).filter((w) => /background|photo/.test(w)).reverse(),
    ['Changed the household background to the still house', 'Changed the household background to the sea gradient', 'Changed the household background to a photo', 'Removed the background photo']);
});
