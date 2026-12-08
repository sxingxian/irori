// Phone notifications through Web Push, with no outside library: VAPID (RFC 8292) to say which hub is
// sending, and aes128gcm (RFC 8291) so only the person's own device can read a message. The push
// services (Apple, Google, Mozilla, Microsoft) only ever see ciphertext.
// A device is added from a person's own menu, on that device; it then gets the notices meant for that
// person, the same as their bell, except during quiet hours. Admins can turn off every device of a
// member (a lost phone) in Settings, Members.
import { createCipheriv, createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';
import { getSetting, setSetting } from './db.js';
import { addSink, outbox, quietNow, recipients } from './notify.js';

const VAPID = 'vapid_private';
const PER_MEMBER = 10;
const JWT_LIFE = 12 * 3600; // seconds; push services refuse more than a day
// Only real push services: a subscription can't make the hub post somewhere else.
const SERVICES = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)\/[\x21-\x7e]{1,900}$/;
const B64 = /^[A-Za-z0-9_-]+={0,2}$/;

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const fail = (code) => Object.assign(new Error(code), { code });

// The encrypted body for one device (RFC 8291): one record, our one-time public key as its key id.
export function encrypt(payload, p256dh, auth, salt = randomBytes(16)) {
  const ua = Buffer.from(p256dh, 'base64url'), secret = Buffer.from(auth, 'base64url');
  const ecdh = createECDH('prime256v1'); // a new key for every message
  const as = ecdh.generateKeys();
  const shared = ecdh.computeSecret(ua);
  const ikm = Buffer.from(hkdfSync('sha256', shared, secret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head.writeUInt8(as.length, 20);
  return Buffer.concat([head, as, body]);
}

export function createWebPush(db, vault, { fetch = globalThis.fetch, now = () => Date.now(), homeName = () => 'irori' } = {}) {
  const jwts = new Map(); // push service origin -> { token, until }

  // The hub's VAPID key pair, made once. The private half is sealed in the vault.
  function keys() {
    let pub = getSetting(db, 'vapid_public');
    if (!pub || !vault.peek(VAPID).saved) {
      if (vault.locked) throw fail('vault_locked');
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const jwk = publicKey.export({ format: 'jwk' });
      pub = b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
      vault.set(VAPID, privateKey.export({ format: 'pem', type: 'pkcs8' }));
      setSetting(db, 'vapid_public', pub);
      db.exec('DELETE FROM push_subs'); // old subscriptions were made for the old key
    }
    return pub;
  }
  const publicKey = () => keys();

  function vapid(endpoint) {
    const aud = new URL(endpoint).origin, t = Math.floor(now() / 1000);
    const hit = jwts.get(aud);
    if (hit && hit.until > t + 3600) return hit.token;
    const pub = keys();
    const head = b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64(JSON.stringify({ aud, exp: t + JWT_LIFE, sub: 'https://github.com/sxingxian/irori' }));
    const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: createPrivateKey(vault.get(VAPID)), dsaEncoding: 'ieee-p1363' });
    const token = `vapid t=${head}.${claims}.${b64(sig)}, k=${pub}`;
    jwts.set(aud, { token, until: t + JWT_LIFE });
    return token;
  }

  // Adding a device: the browser's subscription, checked, for the member using the screen.
  function add(memberId, sub = {}) {
    const endpoint = String(sub.endpoint ?? ''), p256dh = String(sub.keys?.p256dh ?? ''), auth = String(sub.keys?.auth ?? '');
    if (!SERVICES.test(endpoint)) return 'push_bad_service';
    if (!B64.test(p256dh) || !B64.test(auth) || Buffer.from(p256dh, 'base64url').length !== 65 || Buffer.from(auth, 'base64url').length !== 16) return 'push_bad_keys';
    try { createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(Buffer.from(p256dh, 'base64url').subarray(1, 33)), y: b64(Buffer.from(p256dh, 'base64url').subarray(33)) }, format: 'jwk' }); } catch { return 'push_bad_keys'; }
    const n = db.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE member_id = ? AND endpoint != ?').get(memberId, endpoint).n;
    if (n >= PER_MEMBER) return 'push_too_many';
    db.prepare(`INSERT INTO push_subs (member_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET member_id = excluded.member_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`).run(memberId, endpoint, p256dh, auth, now());
    return null;
  }
  // Only the device knows its endpoint, so knowing it is enough to remove it.
  const remove = (endpoint) => db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(String(endpoint ?? ''));
  const removeAll = (memberId) => db.prepare('DELETE FROM push_subs WHERE member_id = ?').run(memberId);
  const owner = (endpoint) => db.prepare('SELECT m.name FROM push_subs p JOIN members m ON m.id = p.member_id WHERE p.endpoint = ?').get(String(endpoint ?? ''))?.name ?? null;

  async function send({ sub, payload, urgent }) {
    let res;
    try {
      res = await fetch(sub.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { authorization: vapid(sub.endpoint), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: urgent ? 'high' : 'normal' },
        body: encrypt(JSON.stringify(payload), sub.p256dh, sub.auth),
      });
    } catch { throw fail('push_unreachable'); }
    if (res.status === 404 || res.status === 410) { remove(sub.endpoint); return; } // the device unsubscribed
    if (!res.ok) throw fail(res.status === 429 ? 'push_too_many_sent' : res.status === 403 ? 'push_refused' : 'push_failed');
  }

  const record = (error) => setSetting(db, 'push_status', JSON.stringify({ at: now(), error }));
  const out = outbox(send, (code) => code && record(code), { now, perHour: 60, max: 200 });
  addSink(db, (n) => {
    if (quietNow(db, n, now())) return; // the app is always on; only quiet hours hold its phone notifications back
    for (const m of recipients(db, n, 'id IN (SELECT member_id FROM push_subs)')) {
      for (const sub of db.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE member_id = ?').all(m.id)) {
        out.push({ sub, urgent: n.level === 'alert', payload: { title: `${n.level === 'alert' ? '⚠ ' : ''}${n.title}`, body: n.body, home: homeName() } });
      }
    }
    out.drain();
  });

  const devices = (memberId) => db.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE member_id = ?').get(memberId).n;
  return { publicKey, add, remove, removeAll, owner, devices, idle: out.idle };
}
