import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { ensureSetup } from '../src/auth.js';
import { addMember, setPin } from '../src/members.js';
import { createHub } from '../src/server.js';
import { createVault } from '../src/vault.js';
import { createHomeAssistant } from '../src/homeassistant.js';
import { cleanCandidate, createCameras } from '../src/cameras.js';
import { auditPage } from '../src/audit.js';

const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';
const CAND = { candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 };

test('only well-formed ICE candidates pass', () => {
  assert.deepEqual(cleanCandidate(CAND), CAND);
  assert.deepEqual(cleanCandidate({ candidate: '' }), { candidate: '', sdpMid: null, sdpMLineIndex: null }, 'end of candidates');
  for (const bad of [null, 'x', { candidate: 'a\r\nb' }, { candidate: 'x'.repeat(1001) }, { candidate: 'a', sdpMid: 5 }, { candidate: 'a', sdpMLineIndex: -1 }, { candidate: 'a', sdpMLineIndex: 1.5 }]) assert.equal(cleanCandidate(bad), null);
});

test('Home Assistant subscriptions: events reach the caller, stop unsubscribes, a dropped link ends them', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const sent = [];
  let sock;
  class WS {
    constructor() { sock = this; this.readyState = 1; queueMicrotask(() => this.say({ type: 'auth_required' })); }
    say(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
    send(raw) {
      const m = JSON.parse(raw);
      sent.push(m);
      queueMicrotask(() => {
        if (m.type === 'auth') return this.say({ type: 'auth_ok' });
        this.say({ id: m.id, type: 'result', success: true, result: m.type === 'get_states' ? [] : null });
        if (m.type === 'camera/webrtc/offer') this.say({ id: m.id, type: 'event', event: { type: 'session', session_id: 's1' } });
      });
    }
    close() {}
  }
  const ha = createHomeAssistant(db, vault, { WebSocket: WS });
  await ha.save({ url: 'http://ha.local:8123', token: 'tok' });
  const got = [];
  const sub = ha.subscribe({ type: 'camera/webrtc/offer', entity_id: 'camera.door', offer: OFFER }, (e) => got.push(e));
  await sub.ready;
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(got, [{ type: 'session', session_id: 's1' }]);
  const offerId = sent.find((m) => m.type === 'camera/webrtc/offer').id;
  sub.stop(); sub.stop();
  assert.deepEqual(sent.filter((m) => m.type === 'unsubscribe_events').map((m) => m.subscription), [offerId], 'once');
  const sub2 = ha.subscribe({ type: 'camera/webrtc/offer', entity_id: 'camera.door', offer: OFFER }, (e) => got.push(e));
  await sub2.ready;
  sock.onclose();
  assert.deepEqual(got.at(-1), { type: 'error', code: 'ha_down' });
  ha.stop();
});

/* ---------- views, privacy and the unlock ---------- */

function fakeHa() {
  const ha = {
    subs: [], sent: [], home: [],
    entities: () => [
      { id: 'camera.door', state: 'idle', attributes: { friendly_name: 'Front door' }, room: 'Hall' },
      { id: 'camera.living', state: 'idle', attributes: { friendly_name: 'Living room' }, room: 'Living' },
      { id: 'light.lamp', state: 'on', attributes: {} },
    ],
    send: async (m) => {
      ha.sent.push(m);
      if (m.type === 'camera/capabilities') return { frontend_stream_types: m.entity_id === 'camera.door' ? ['web_rtc'] : ['hls'] };
      if (m.type === 'camera/webrtc/get_client_config') return { configuration: { iceServers: [{ urls: ['stun:stun.home-assistant.io:3478', 'javascript:x'] }, { urls: 'http://x' }] } };
      return null;
    },
    subscribe(msg, on) {
      const s = { msg, on, stopped: false, stop() { s.stopped = true; } };
      ha.subs.push(s);
      queueMicrotask(() => { on({ type: 'session', session_id: 'abc' }); on({ type: 'answer', answer: 'v=0 answer' }); on({ type: 'candidate', candidate: CAND }); on({ type: 'candidate', candidate: { candidate: 'a\nb' } }); });
      return { ready: Promise.resolve(null), stop: s.stop };
    },
    image: async () => Buffer.from([0xff, 0xd8, 0xff]),
  };
  return ha;
}

test('a view needs an unlock, follows privacy, and ends when the unlock lapses', async () => {
  const db = openDb(':memory:');
  let t = 1000, home = false;
  const ha = fakeHa();
  const cams = createCameras(db, ha, { anyoneHome: () => home }, { now: () => t });
  const sam = { kind: 'member', id: 2, role: 'adult' };
  assert.equal((await cams.start('h', sam, 'camera.door', OFFER)).error, 'locked');
  assert.deepEqual(await cams.list('h', sam), { unlocked: false, cameras: [] });
  cams.unlock('h', sam, { id: 2, name: 'Sam' });
  const l = await cams.list('h', sam);
  assert.deepEqual(l.cameras.map((c) => [c.id, c.live]), [['camera.door', true], ['camera.living', false]], 'cameras only, WebRTC where Home Assistant offers it');
  assert.deepEqual((await cams.config('h', sam, 'camera.door')).iceServers, [{ urls: ['stun:stun.home-assistant.io:3478'] }], 'only stun/turn addresses');

  assert.equal((await cams.start('h', sam, 'camera.door', 'not sdp')).error, 'bad_offer');
  assert.equal((await cams.start('h', sam, 'light.lamp', OFFER)).error, 'not_found');
  const v = await cams.start('h', sam, 'camera.door', OFFER);
  assert.equal(v.answer, 'v=0 answer');
  assert.deepEqual(v.candidates, [CAND], 'bad candidates from Home Assistant are dropped too');
  assert.equal(v.by, 'Sam');
  assert.equal((await cams.candidate('other', sam, v.view, CAND)).error, 'not_found', 'another screen can’t touch the view');
  assert.deepEqual(await cams.candidate('h', sam, v.view, CAND), {});
  assert.deepEqual(ha.sent.at(-1), { type: 'camera/webrtc/candidate', entity_id: 'camera.door', session_id: 'abc', candidate: CAND });

  // Someone else on the screen: the unlock was Sam's, so it no longer counts.
  assert.equal((await cams.list('h', { kind: 'household', role: 'household' })).unlocked, false);
  assert.equal(ha.subs[0].stopped, true, 'and Sam’s view ended');

  // Privacy: paused while someone is home, and when no one can tell.
  cams.unlock('h', sam, { id: 2, name: 'Sam' });
  const v2 = await cams.start('h', sam, 'camera.living', OFFER);
  assert.ok(v2.view);
  cams.setPrivate('h', sam, 'camera.living', true);
  assert.equal(ha.subs[1].stopped, false, 'nobody home: it keeps going');
  home = true; cams.sweep();
  assert.equal(ha.subs[1].stopped, true, 'someone came home: the view ends');
  assert.equal((await cams.start('h', sam, 'camera.living', OFFER)).error, 'camera_private');
  assert.equal((await cams.still('h', sam, 'camera.living')).error, 'camera_private');
  home = null;
  assert.equal((await cams.list('h', sam)).cameras.find((c) => c.id === 'camera.living').paused, true, 'unknown counts as home');
  home = false;
  assert.ok((await cams.still('h', sam, 'camera.living')).jpeg);

  // Two minutes without a touch ends the unlock and its views; polling counts as a touch.
  const v3 = await cams.start('h', sam, 'camera.door', OFFER);
  t += 100_000; assert.equal(cams.poll('h', sam, v3.view).open, true);
  t += 100_000; cams.sweep(); assert.equal(ha.subs[2].stopped, false);
  t += 121_000; cams.sweep();
  assert.equal(ha.subs[2].stopped, true);
  assert.equal(cams.poll('h', sam, v3.view).open, false);
});

test('Home Assistant refusing or not answering ends the view', async () => {
  const db = openDb(':memory:');
  const ha = fakeHa();
  ha.subscribe = (msg, on) => { queueMicrotask(() => on({ type: 'error', code: 'webrtc_offer_failed', message: 'no' })); return { ready: Promise.resolve(), stop() {} }; };
  const cams = createCameras(db, ha, { anyoneHome: () => false });
  const sam = { kind: 'member', id: 2, role: 'adult' };
  cams.unlock('h', sam, { id: 2, name: 'Sam' });
  assert.equal((await cams.start('h', sam, 'camera.door', OFFER)).error, 'camera_failed');
  assert.equal(cams.views(), 0);
  for (let i = 0; i < 4; i++) { ha.subscribe = fakeHa().subscribe; assert.ok((await cams.start('h', sam, 'camera.door', OFFER)).view); }
  assert.equal((await cams.start('h', sam, 'camera.door', OFFER)).error, 'too_many_views', 'four per screen');
});

/* ---------- the routes ---------- */

let server, base, db, ha;
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare('UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1').run();
  assert.equal(await setPin(db, 1, '5093'), null);
  addMember(db, { name: 'Sam', role: 'adult' });
  assert.equal(await setPin(db, 2, '7316'), null);
  addMember(db, { name: 'Kid', role: 'child' });
  ha = { ...fakeHa(), start() {}, stop() {}, status: () => ({}), health: () => 'ok', onChange: () => () => {}, areas: () => new Map() };
  server = createHub({ db, vault: createVault(db, randomBytes(32)), ha, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, body, cookie) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], ...(await r.json().catch(() => ({}))) };
};

test('Cameras routes: who may open them, the PIN each time, and the log', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  assert.equal((await call('GET', '/api/cameras', undefined, cookie)).unlocked, false);
  assert.equal((await call('POST', '/api/cameras/camera.door/live', { offer: OFFER }, cookie)).status, 403, 'locked');
  assert.equal((await call('POST', '/api/cameras/unlock', { pin: '1111' }, cookie)).status, 401);
  // A Household screen takes any adult's PIN; the views are logged as that adult's.
  assert.equal((await call('POST', '/api/cameras/unlock', { pin: '7316' }, cookie)).status, 200);
  let r = await call('GET', '/api/cameras', undefined, cookie);
  assert.equal(r.by, 'Sam');
  r = await call('POST', '/api/cameras/camera.door/live', { offer: OFFER }, cookie);
  assert.equal(r.status, 200);
  assert.match(r.view, /^[0-9a-f]{32}$/);
  assert.equal(auditPage(db, 0).entries[0].what, 'Viewed the Front door camera');
  assert.equal(auditPage(db, 0).entries[0].who, 'Sam');
  assert.equal((await call('POST', `/api/cameras/views/${r.view}/candidate`, { candidate: CAND }, cookie)).status, 200);
  assert.equal((await call('POST', `/api/cameras/views/${r.view}/poll`, {}, cookie)).open, true);
  assert.equal((await call('DELETE', `/api/cameras/views/${r.view}`, undefined, cookie)).status, 200);
  assert.equal((await call('POST', `/api/cameras/views/${r.view}/poll`, {}, cookie)).open, false);
  assert.equal((await call('PUT', '/api/cameras/camera.living/private', { on: true }, cookie)).status, 200);
  assert.equal(auditPage(db, 0).entries[0].what, 'Turned on privacy for the Living room camera');
  const still = await fetch(base + '/api/cameras/camera.door/still', { headers: { cookie } });
  assert.equal(still.headers.get('content-type'), 'image/jpeg');
  assert.equal(still.headers.get('cache-control'), 'private, no-store');
  assert.equal((await call('GET', '/api/cameras/light.lamp/still', undefined, cookie)).status, 404);
  await call('DELETE', '/api/cameras/unlock', undefined, cookie);
  assert.equal((await call('GET', '/api/cameras', undefined, cookie)).unlocked, false, 'leaving the screen locks it');

  // A member's own profile takes only their own PIN.
  await call('POST', '/api/profile', { to: 1, pin: '5093' }, cookie);
  assert.equal((await call('POST', '/api/cameras/unlock', { pin: '7316' }, cookie)).status, 401, 'not Sam’s PIN on the admin’s screen');
  assert.equal((await call('POST', '/api/cameras/unlock', { pin: '5093' }, cookie)).status, 200);

  // Children and guests: nothing at all.
  await call('POST', '/api/profile', { to: 3 }, cookie);
  assert.equal((await call('GET', '/api/cameras', undefined, cookie)).status, 403);
  assert.equal((await call('POST', '/api/cameras/unlock', { pin: '5093' }, cookie)).status, 403);
  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.equal((await call('GET', '/api/cameras', undefined, cookie)).status, 403);
});
