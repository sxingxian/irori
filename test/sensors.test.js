import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createVault } from '../src/vault.js';
import { createHomeAssistant } from '../src/homeassistant.js';
import { createHub } from '../src/server.js';
import { needsFor, sensorsFor } from '../src/sensors.js';
import { noticesFor } from '../src/notify.js';

const E = (id, state, attributes = {}, more = {}) => ({ id, state, attributes, changed: 1000, device: null, room: null, ...more });
const ENTITIES = [
  E('binary_sensor.hall_motion', 'on', { friendly_name: 'Hall motion', device_class: 'motion' }, { device: 'd1', room: 'Hall', changed: 5000 }),
  E('sensor.hall_motion_battery', '12', { friendly_name: 'Hall motion battery', device_class: 'battery', unit_of_measurement: '%' }, { device: 'd1', room: 'Hall' }),
  E('sensor.living_temp', '24.5', { friendly_name: 'Living temperature', unit_of_measurement: '°C' }, { room: 'Living room' }),
  E('sensor.air', 'unavailable', { friendly_name: 'Air quality' }, { room: 'Bedroom' }),
  E('binary_sensor.leak', 'on', { friendly_name: 'Under the sink', device_class: 'moisture' }, { room: 'Kitchen', changed: 3000 }),
  E('lock.front', 'unlocked', { friendly_name: 'Front door' }, { room: 'Hall', changed: 4000 }),
  E('lock.back', 'locked', { friendly_name: 'Back door' }),
  E('cover.garage', 'open', { friendly_name: 'Garage', device_class: 'garage' }),
  E('cover.blind', 'open', { friendly_name: 'Blind' }),
  E('light.lamp', 'on', {}),
];
const ha = { entities: () => ENTITIES };

test('sensors by room, with their device’s battery, and which need someone', () => {
  const rows = sensorsFor(ha);
  assert.deepEqual(rows.map((r) => r.id), ['sensor.air', 'binary_sensor.hall_motion', 'binary_sensor.leak', 'sensor.living_temp'], 'the battery shows on its device’s motion sensor, not as a row');
  const motion = rows[1];
  assert.deepEqual([motion.reading, motion.battery, motion.moved, motion.needs], ['Someone here', 12, 5000, true]);
  assert.equal(rows[3].reading, '24.5 °C');
  assert.equal(rows[2].reading, 'Wet');
  assert.ok(rows[0].off && rows[0].needs);
  assert.ok(!rows[3].needs);
});

test('Needs you: water first, then open doors; Lock and Close only for those allowed', () => {
  const n = needsFor(ha, true);
  assert.deepEqual(n.map((x) => [x.id, x.act ?? null]), [['binary_sensor.leak', null], ['lock.front', 'lock'], ['cover.garage', 'close']], 'blinds aren’t a door; a locked door isn’t news');
  assert.equal(n[0].title, 'Wet: Under the sink');
  assert.ok(needsFor(ha, false).every((x) => !x.act));
});

test('smoke, gas or water turning on tells everyone, but not the first reading after connecting', async () => {
  const db = openDb(':memory:');
  const vault = createVault(db, randomBytes(32));
  let sock;
  class WS {
    constructor() { sock = this; this.readyState = 1; queueMicrotask(() => this.say({ type: 'auth_required' })); }
    say(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
    send(raw) {
      const m = JSON.parse(raw);
      queueMicrotask(() => {
        if (m.type === 'auth') return this.say({ type: 'auth_ok' });
        const result = m.type === 'get_states' ? [{ entity_id: 'binary_sensor.smoke', state: 'on', attributes: { friendly_name: 'Kitchen smoke', device_class: 'smoke' } }]
          : m.type.startsWith('config/') ? [] : null;
        this.say({ id: m.id, type: 'result', success: true, result });
      });
    }
    close() {}
  }
  const link = createHomeAssistant(db, vault, { WebSocket: WS });
  const hub = createHub({ db, vault, ha: link, weather: { get: () => ({}) }, publicDir: '.' });
  await link.save({ url: 'http://ha.local:8123', token: 'tok' });
  const household = { kind: 'household', role: 'household' };
  assert.equal(noticesFor(db, household).notices.length, 0, 'already on when the hub connected: Needs you shows it, no alarm');
  const change = (state) => sock.say({ type: 'event', event: { event_type: 'state_changed', data: { entity_id: 'binary_sensor.smoke', new_state: { state, attributes: { friendly_name: 'Kitchen smoke', device_class: 'smoke' } } } } });
  change('off'); change('on');
  const [n] = noticesFor(db, household).notices;
  assert.equal(n.title, 'Kitchen smoke: smoke found');
  assert.equal(n.level, 'alert');
  hub.close(); link.stop();
});
