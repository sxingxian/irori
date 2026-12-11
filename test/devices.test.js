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
import { devicesFor, plan, litAreas } from '../src/devices.js';
import { auditPage } from '../src/audit.js';

const ENTITIES = [
  { id: 'light.lamp', state: 'on', attributes: { friendly_name: 'Lamp', brightness: 128 }, room: 'Living room' },
  { id: 'light.desk', state: 'off', attributes: { friendly_name: 'Desk' }, room: null },
  { id: 'lock.front', state: 'locked', attributes: { friendly_name: 'Front door' }, room: 'Hall' },
  { id: 'cover.garage', state: 'open', attributes: { friendly_name: 'Garage', device_class: 'garage' }, room: 'Hall' },
  { id: 'climate.hall', state: 'cool', attributes: { friendly_name: 'Aircon', temperature: 24, min_temp: 16, max_temp: 30 }, room: 'Hall' },
  { id: 'sensor.temp', state: '23', attributes: { friendly_name: 'Temperature' }, room: 'Hall' },
  { id: 'fan.gone', state: 'unavailable', attributes: {}, room: null },
];

test('each role sees only the kinds of device it may control', () => {
  const ha = { entities: () => ENTITIES };
  assert.deepEqual(devicesFor(ha, 'adult').map((d) => d.id), ['climate.hall', 'lock.front', 'cover.garage', 'light.lamp', 'light.desk']);
  assert.deepEqual(devicesFor(ha, 'child').map((d) => d.id), ['light.lamp', 'light.desk'], 'no locks, doors or heating, and no sensors');
  assert.deepEqual(devicesFor(ha, 'household').map((d) => d.id), ['light.lamp', 'light.desk']);
  assert.deepEqual(devicesFor(ha, 'guest'), []);
  assert.equal(devicesFor(ha, 'adult').find((d) => d.id === 'light.lamp').level, 50);
});

test('a room glows when any light in it is on; nothing else about the lights leaves the hub', () => {
  const es = [{ id: 'light.a', state: 'on', area: 'k' }, { id: 'light.b', state: 'on', area: 'k' }, { id: 'light.c', state: 'off', area: 'b' }, { id: 'switch.d', state: 'on', area: 'b' }, { id: 'light.e', state: 'on', area: null }];
  assert.deepEqual(litAreas({ entities: () => es }), ['k']);
});

test('the hub picks the service; unlocking and big doors ask for a PIN', () => {
  const [aircon, lock, garage, lamp] = devicesFor({ entities: () => ENTITIES }, 'adult');
  assert.deepEqual(plan(lamp, 'on'), { domain: 'light', service: 'turn_on', data: {}, pin: false });
  assert.equal(plan(lock, 'unlock').pin, true);
  assert.equal(plan(lock, 'lock').pin, false);
  assert.equal(plan(garage, 'open').pin, true);
  assert.equal(plan(garage, 'close').pin, false);
  assert.deepEqual(plan(aircon, 'temp', 22.5).data, { temperature: 22.5 });
  for (const v of [15, 31, '22', NaN]) assert.equal(plan(aircon, 'temp', v).error, 'bad_value');
  for (const act of ['toString', '__proto__', 'unlock', 'temp']) assert.equal(plan(lamp, act).error, 'bad_action', act);
});

test('rooms come from areas: the entity’s own, else its device’s, else the parent device’s', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  const sent = [];
  const registry = {
    area: [{ area_id: 'k', name: 'Kitchen' }, { area_id: 'b', name: 'Bedroom' }],
    device: [{ id: 'hub', area_id: 'k' }, { id: 'bulb', area_id: null, via_device_id: 'hub' }, { id: 'plug', area_id: 'k' }],
    entity: [
      { entity_id: 'light.bulb', device_id: 'bulb', area_id: null },
      { entity_id: 'switch.plug', device_id: 'plug', area_id: 'b' },
      { entity_id: 'switch.plug_led', device_id: 'plug', area_id: null, entity_category: 'config' },
    ],
  };
  const states = ['light.bulb', 'switch.plug', 'switch.plug_led', 'light.loose'].map((entity_id) => ({ entity_id, state: 'off', attributes: {} }));
  class WS {
    constructor() { this.readyState = 1; queueMicrotask(() => this.say({ type: 'auth_required' })); }
    say(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
    send(raw) {
      const m = JSON.parse(raw);
      sent.push(m);
      queueMicrotask(() => {
        if (m.type === 'auth') return this.say({ type: 'auth_ok' });
        const result = m.type === 'get_states' ? states : m.type.startsWith('config/') ? registry[m.type.split('/')[1].replace('_registry', '')] : null;
        this.say({ id: m.id, type: 'result', success: true, result });
      });
    }
    close() {}
  }
  const ha = createHomeAssistant(db, vault, { WebSocket: WS });
  await ha.save({ url: 'http://ha.local:8123', token: 'tok' });
  const rooms = Object.fromEntries(ha.entities().map((e) => [e.id, e.room]));
  assert.deepEqual(rooms, { 'light.bulb': 'Kitchen', 'switch.plug': 'Bedroom', 'light.loose': null }, 'settings-only entities are left out');
  assert.equal(ha.entities().find((e) => e.id === 'light.bulb').area, 'k', 'its device’s area, for lighting rooms on the house');
  await ha.call('light', 'turn_on', {}, ['light.bulb']);
  assert.deepEqual(sent.at(-1), { type: 'call_service', domain: 'light', service: 'turn_on', service_data: {}, target: { entity_id: ['light.bulb'] }, id: sent.at(-1).id });
  ha.stop();
});

/* ---------- the routes ---------- */

let server, base, db, calls;
const fakeHa = {
  start() {}, stop() {}, status: () => ({}), health: () => 'ok', onChange: () => () => {},
  entities: () => ENTITIES, areas: () => new Map(),
  call: async (...args) => { calls.push(args); },
};
before(async () => {
  db = openDb(':memory:');
  await ensureSetup(db);
  db.prepare("UPDATE members SET pin_is_default = 0, pin_hash = NULL WHERE id = 1").run();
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

test('Devices routes: rights, PIN for unlocking, and the log', async () => {
  const { cookie } = await call('POST', '/api/session', { pin: '5093' });
  calls = [];
  // Household screen: lights only.
  await call('POST', '/api/profile', { to: 'household' }, cookie);
  let r = await call('GET', '/api/devices', undefined, cookie);
  assert.deepEqual(r.devices.map((d) => d.id), ['light.lamp', 'light.desk']);
  assert.equal((await call('POST', '/api/devices/lock.front', { do: 'unlock' }, cookie)).status, 404, 'not on this screen’s list');
  assert.equal((await call('POST', '/api/devices/light.lamp', { do: 'off' }, cookie)).status, 200);
  assert.deepEqual(calls.pop(), ['light', 'turn_off', {}, ['light.lamp']]);
  assert.equal((await call('POST', '/api/devices/lights-off', {}, cookie)).off, 1, 'only lights that are on');

  assert.equal((await call('GET', '/api/sensors', undefined, cookie)).status, 403, 'motion says where people are');
  assert.deepEqual((await call('GET', '/api/needs', undefined, cookie)).needs.map((n) => n.act), [null], 'the household screen sees the open garage, but can’t close it');
  assert.equal((await call('GET', '/api/health', undefined, cookie)).issues, 0);

  assert.deepEqual((await call('GET', '/api/people', undefined, cookie)).people, []);
  assert.equal((await call('POST', '/api/profile/nearby', {}, cookie)).profile, null, 'not the kiosk: never switches by itself');

  // Guest: nothing.
  await call('POST', '/api/profile', { to: 'guest' }, cookie);
  assert.equal((await call('GET', '/api/devices', undefined, cookie)).status, 403);
  assert.equal((await call('GET', '/api/people', undefined, cookie)).status, 403);

  // The admin's own profile: everything, and unlocking asks the PIN again.
  await call('POST', '/api/profile', { to: 1, pin: '5093' }, cookie);
  r = await call('GET', '/api/devices', undefined, cookie);
  assert.equal(r.devices.length, 5);
  assert.deepEqual((await call('GET', '/api/sensors', undefined, cookie)).sensors.map((x) => x.id), ['sensor.temp']);
  assert.deepEqual((await call('GET', '/api/needs', undefined, cookie)).needs.map((n) => n.act), ['close']);
  calls = [];
  assert.equal((await call('POST', '/api/devices/lock.front', { do: 'unlock' }, cookie)).status, 401);
  assert.equal((await call('POST', '/api/devices/lock.front', { do: 'unlock', pin: '1111' }, cookie)).triesLeft, 3, 'a wrong PIN counts towards the hub-wide pause');
  assert.equal(calls.length, 0);
  assert.equal((await call('POST', '/api/devices/lock.front', { do: 'unlock', pin: '5093' }, cookie)).status, 200);
  assert.deepEqual(calls.pop(), ['lock', 'unlock', {}, ['lock.front']]);
  assert.equal((await call('POST', '/api/devices/climate.hall', { do: 'temp', value: 40 }, cookie)).error, 'bad_value');
  assert.equal((await call('POST', '/api/devices/light.lamp', { do: 'call_service' }, cookie)).error, 'bad_action');
  const log = auditPage(db, 0).entries.map((e) => e.what);
  assert.ok(log.includes('Unlocked Front door'));
  assert.ok(!log.some((w) => /Lamp/.test(w)), 'lights are not logged');

  // A child: lights only, even by naming a lock.
  await call('POST', '/api/profile', { to: 2 }, cookie);
  assert.equal((await call('POST', '/api/devices/lock.front', { do: 'lock' }, cookie)).status, 404);
});
