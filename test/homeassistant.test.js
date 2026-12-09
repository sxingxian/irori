import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { noticesFor } from '../src/notify.js';
import { cleanUrl, createHomeAssistant } from '../src/homeassistant.js';

// A stand-in Home Assistant, speaking its WebSocket API from the server side.
function fakeHA({ token = 'good-token', up = true } = {}) {
  const ha = { sockets: [], urls: [], states: [{ entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen' }, last_changed: '2026-12-08T10:00:00Z' }, { entity_id: 'lock.front', state: 'locked', attributes: {} }] };
  ha.WebSocket = class {
    constructor(url) {
      ha.urls.push(url);
      ha.sockets.push(this);
      this.readyState = 0;
      this.sent = [];
      queueMicrotask(() => {
        if (!up) { this.readyState = 3; this.onclose?.(); return; }
        this.readyState = 1;
        this.say({ type: 'auth_required', ha_version: '2026.12.0' });
      });
    }
    say(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
    send(raw) {
      const m = JSON.parse(raw);
      this.sent.push(m);
      queueMicrotask(() => {
        if (m.type === 'auth') this.say(m.access_token === token ? { type: 'auth_ok', ha_version: '2026.12.0' } : { type: 'auth_invalid', message: 'Invalid access token' });
        else if (m.type === 'get_states') this.say({ id: m.id, type: 'result', success: true, result: ha.states });
        else if (m.type.startsWith('config/')) {
          const r = ha.registry?.[m.type.split('/')[1].replace('_registry', '')];
          this.say(r ? { id: m.id, type: 'result', success: true, result: r } : { id: m.id, type: 'result', success: false, error: { code: 'unauthorized' } });
        } else if (m.type !== 'ping') this.say({ id: m.id, type: 'result', success: !ha.refuse, result: null });
      });
    }
    close() { this.readyState = 3; }
    drop() { this.readyState = 3; this.onclose?.(); }
  };
  return ha;
}
// Timers the test runs by hand, so retries and the down notice happen on cue.
function handTimers() {
  const t = { queue: [] };
  t.setTimeout = (fn, ms) => { t.queue.push({ fn, ms }); return t.queue.length; };
  t.clearTimeout = () => {};
  t.setInterval = () => 0;
  t.clearInterval = () => {};
  t.runRetry = () => { const i = t.queue.findIndex((x) => x.ms <= 60_000 && x.ms >= 1000 && x.ms !== 10_000 && x.ms !== 15_000); const [job] = t.queue.splice(i, 1); job.fn(); };
  return t;
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('the address is an origin only', () => {
  assert.equal(cleanUrl('http://homeassistant.local:8123'), 'http://homeassistant.local:8123');
  assert.equal(cleanUrl('https://ha.example.com/'), 'https://ha.example.com');
  for (const bad of ['ftp://ha.local', 'http://user:pw@ha.local', 'http://ha.local/api', 'http://ha.local?x=1', 'not a url', '']) assert.equal(cleanUrl(bad), null, bad);
});

test('links with the token, keeps states live, and tells admins when the token is refused', async () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0)").run();
  const vault = createVault(db, randomBytes(32));
  const ha = fakeHA();
  const timers = handTimers();
  let clock = 1_000_000;
  const link = createHomeAssistant(db, vault, { WebSocket: ha.WebSocket, now: () => clock, timers });

  assert.equal(link.health(), 'off');
  assert.deepEqual(await link.save({ url: 'http://homeassistant.local:8123' }), { error: 'ha_no_token' });
  assert.deepEqual(await link.save({ url: 'http://ha.local/lovelace', token: 'good-token' }), { error: 'ha_bad_url' });
  assert.deepEqual(await link.save({ url: 'http://homeassistant.local:8123', token: 'good-token' }), {});
  assert.equal(ha.urls[0], 'ws://homeassistant.local:8123/api/websocket');
  const st = link.status();
  assert.equal(st.state, 'connected');
  assert.equal(st.entities, 2);
  assert.equal(st.version, '2026.12.0');
  assert.ok(!JSON.stringify(st).includes('good-token'), 'the token never goes back to a screen');
  assert.equal(link.health(), 'ok');
  assert.deepEqual(ha.sockets[0].sent.slice(0, 3).map((m) => m.type), ['auth', 'subscribe_events', 'get_states'], 'subscribed before reading, so nothing is missed');

  ha.sockets[0].say({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: 'switch.fan', new_state: { state: 'off', attributes: {} } } } });
  assert.equal(link.status().entities, 3);
  ha.sockets[0].say({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: 'switch.fan', new_state: null } } });
  assert.equal(link.status().entities, 2);

  // The link drops; Home Assistant stays away; after 5 minutes admins hear once.
  const down = fakeHA({ up: false });
  ha.sockets[0].drop();
  assert.equal(link.status().state, 'unreachable');
  assert.equal(link.health(), 'ok', 'a minute’s grace for restarts');
  clock += 6 * 60_000;
  assert.equal(link.health(), 'down');
  const alex = { kind: 'member', id: 1, role: 'admin' };
  link.stop();
  const link2 = createHomeAssistant(db, vault, { WebSocket: down.WebSocket, now: () => clock, timers });
  link2.start();
  await tick();
  clock += 6 * 60_000;
  timers.runRetry();
  await tick();
  timers.runRetry();
  await tick();
  assert.equal(noticesFor(db, alex).notices.filter((n) => n.kind === 'ha').length, 1, 'told once, not every retry');
  link2.stop();

  // A refused token stops the retries and tells admins.
  const bad = createHomeAssistant(db, vault, { WebSocket: fakeHA({ token: 'other' }).WebSocket, now: () => clock, timers: handTimers() });
  await bad.save({ url: 'http://homeassistant.local:8123', token: 'stale-token' });
  assert.equal(bad.status().state, 'bad_token');
  assert.equal(bad.health(), 'down');
  assert.ok(noticesFor(db, alex).notices.some((n) => n.title === 'Home Assistant refused the hub’s token'));
  bad.remove();
  assert.equal(bad.health(), 'off');
  assert.equal(vault.peek('ha_token').saved, false);
});
