import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { notify, saveRules } from '../src/notify.js';
import { createWebPush, encrypt } from '../src/webpush.js';

// A phone: its own key pair and auth secret, and the receiving half of RFC 8291.
function phone() {
  const ecdh = createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = randomBytes(16);
  const read = (body) => {
    const salt = body.subarray(0, 16), idlen = body[20], as = body.subarray(21, 21 + idlen), data = body.subarray(21 + idlen);
    const shared = ecdh.computeSecret(as);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), pub, as]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(data.subarray(-16));
    const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
    assert.equal(plain.at(-1), 2, 'one last record');
    return JSON.parse(plain.subarray(0, -1));
  };
  return { keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') }, read };
}

test('only the device can read a message', () => {
  const p = phone();
  const body = encrypt(JSON.stringify({ title: 'Bins out' }), p.keys.p256dh, p.keys.auth);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.deepEqual(p.read(body), { title: 'Bins out' });
  assert.ok(!body.includes(Buffer.from('Bins')), 'the push service sees ciphertext only');
  assert.throws(() => phone().read(body), 'another device can’t open it');
});

test('devices are checked, get their member’s notices signed by the hub, and gone devices are dropped', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0)").run();
  const got = [];
  let gone = new Set();
  const fetch = async (url, opts) => { got.push({ url, opts }); return { ok: !gone.has(url), status: gone.has(url) ? 410 : 201 }; };
  let clock = Date.parse('2026-12-08T12:00:00Z');
  const push = createWebPush(db, vault, { fetch, now: () => clock, homeName: () => 'Tan home' });
  const key = push.publicKey();
  assert.equal(Buffer.from(key, 'base64url').length, 65);
  assert.equal(push.publicKey(), key, 'made once');
  assert.ok(!JSON.stringify(db.prepare('SELECT value FROM settings').all()).includes('PRIVATE'), 'the private key is only in the vault');

  const alex = phone(), sam = phone();
  const apple = 'https://web.push.apple.com/QGuQyavXutnMH7';
  const google = 'https://fcm.googleapis.com/fcm/send/abc:123';
  assert.equal(push.add(1, { endpoint: 'https://evil.example.com/x', keys: alex.keys }), 'push_bad_service');
  assert.equal(push.add(1, { endpoint: 'http://web.push.apple.com/x', keys: alex.keys }), 'push_bad_service');
  assert.equal(push.add(1, { endpoint: 'https://web.push.apple.com.evil.com/x', keys: alex.keys }), 'push_bad_service');
  assert.equal(push.add(1, { endpoint: apple, keys: { p256dh: 'AAAA', auth: alex.keys.auth } }), 'push_bad_keys');
  assert.equal(push.add(1, { endpoint: apple, keys: { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: alex.keys.auth } }), 'push_bad_keys', 'not a point on the curve');
  assert.equal(push.add(1, { endpoint: apple, keys: alex.keys }), null);
  assert.equal(push.add(2, { endpoint: google, keys: sam.keys }), null);
  assert.equal(push.devices(1), 1);

  notify(db, { kind: 'lockout', title: 'Wrong PIN 5 times', body: 'Keypads paused.', to: 'admins', level: 'alert' });
  notify(db, { kind: 't', title: 'Bins out', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got.map((g) => g.url), [apple, apple, google]);
  assert.deepEqual(alex.read(got[0].opts.body), { title: '⚠ Wrong PIN 5 times', body: 'Keypads paused.', home: 'Tan home' });
  assert.equal(got[0].opts.headers.urgency, 'high');
  assert.equal(got[0].opts.redirect, 'error');

  // The VAPID header: signed by the hub's key, for that push service, for less than a day.
  const [, jwt, k] = got[0].opts.headers.authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, key);
  const [h, c, sig] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.ok(claims.exp - clock / 1000 <= 24 * 3600);
  assert.match(claims.sub, /^(https:|mailto:)/);
  const raw = Buffer.from(key, 'base64url');
  const pubKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));

  gone = new Set([google]);
  notify(db, { kind: 't', title: 'Bins in', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(push.devices(2), 0, 'a device that unsubscribed is forgotten');

  saveRules(db, { quiet: { on: true, from: '22:00', to: '07:00' } });
  clock = Date.parse('2026-12-08T23:00:00Z');
  const before = got.length;
  notify(db, { kind: 't', title: 'Late', to: 'everyone' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.length, before, 'quiet hours hold phones back too');
  push.removeAll(1);
  assert.equal(push.devices(1), 0);
});
