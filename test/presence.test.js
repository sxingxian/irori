import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createPresence, presenceView } from '../src/presence.js';

function setup() {
  const db = openDb(':memory:');
  for (const [id, name, role] of [[1, 'Alex', 'admin'], [2, 'Sam', 'adult'], [3, 'Mia', 'child'], [4, 'Jo', 'adult']]) db.prepare('INSERT INTO members (id, name, role, created_at) VALUES (?, ?, ?, 0)').run(id, name, role);
  const states = {
    'person.alex': 'home', 'sensor.alex_phone_area': 'Kitchen',
    'person.sam': 'not_home', 'sensor.sam_watch_area': 'Living room',
    'person.mia': 'home',
    'sensor.temp': '23',
  };
  const ha = {
    entities: () => Object.entries(states).map(([id, state]) => ({ id, state, attributes: { friendly_name: id }, changed: 1000 })),
    areas: () => new Map([['kitchen', 'Kitchen'], ['living_room', 'Living room']]),
  };
  let t = 10_000;
  const p = createPresence(db, ha, () => t);
  return { db, ha, p, states, clock: (ms) => { t += ms; } };
}

test('who sees what: rooms for admins and adults, home or away for the Household screen and children', () => {
  assert.deepEqual(['admin', 'adult', 'household', 'child', 'guest'].map(presenceView), ['rooms', 'rooms', 'home', 'home', null]);
  const { p } = setup();
  assert.equal(p.link(1, { person: 'person.alex', roomSensor: 'sensor.alex_phone_area' }), null);
  assert.equal(p.link(2, { person: 'person.sam', roomSensor: 'sensor.sam_watch_area' }), null);
  assert.equal(p.link(3, { person: 'person.mia', roomSensor: null }), null);
  assert.deepEqual(p.people('adult'), [
    { id: 1, name: 'Alex', home: true, room: 'Kitchen', since: 1000 },
    { id: 3, name: 'Mia', home: true, room: null, since: 1000 },
    { id: 2, name: 'Sam', home: false, room: null, since: 1000 },
  ], 'away means no room, even if a tracker still says one');
  assert.deepEqual(p.people('household'), [{ id: 1, name: 'Alex', home: true }, { id: 3, name: 'Mia', home: true }, { id: 2, name: 'Sam', home: false }]);
  assert.equal(p.people('guest'), null);
  p.share(1, false);
  assert.ok(!p.people('admin').some((x) => x.id === 1), 'someone who stopped sharing isn’t listed at all');
});

test('links must be a person and a sensor', () => {
  const { p } = setup();
  for (const bad of [{ person: 'lock.front', roomSensor: null }, { person: null, roomSensor: 'person.x' }, { person: 'person.a; drop', roomSensor: null }, { person: 7, roomSensor: null }]) assert.equal(p.link(1, bad), 'bad_entity');
  assert.equal(p.link(99, { person: 'person.x', roomSensor: null }), 'not_found');
  assert.equal(p.setKioskArea('garage'), 'bad_room');
  assert.deepEqual(p.choices().roomSensors.map((x) => x.id), ['sensor.alex_phone_area', 'sensor.sam_watch_area']);
});

test('the kiosk switches only to the one sharing person who just walked into its room', () => {
  const { p, states, clock } = setup();
  p.link(1, { person: 'person.alex', roomSensor: 'sensor.alex_phone_area' });
  p.link(4, { person: null, roomSensor: 'sensor.jo_area' });
  states['sensor.jo_area'] = 'Kitchen';
  assert.equal(p.nearby(), null, 'no room set for the kiosk: never');
  assert.equal(p.setKioskArea('living_room'), null);
  states['sensor.alex_phone_area'] = 'Living room';
  assert.equal(p.changed('sensor.alex_phone_area'), true);
  assert.equal(p.nearby().name, 'Alex');
  clock(61_000);
  assert.equal(p.nearby(), null, 'only right after walking in');
  states['sensor.alex_phone_area'] = 'Kitchen'; p.changed('sensor.alex_phone_area');
  states['sensor.alex_phone_area'] = 'Living room'; p.changed('sensor.alex_phone_area');
  states['sensor.jo_area'] = 'Living room'; p.changed('sensor.jo_area');
  assert.equal(p.nearby(), null, 'two people in the room: stay on Household');
  assert.equal(p.changed('sensor.temp'), false);
});

test('moves: kept for a day, only for those sharing, rooms only for admins and adults', () => {
  const { db, p, states, clock } = setup();
  p.link(1, { person: 'person.alex', roomSensor: 'sensor.alex_phone_area' });
  p.link(2, { person: 'person.sam', roomSensor: 'sensor.sam_watch_area' });
  p.changed('sensor.alex_phone_area'); p.changed('person.sam'); // the first look is where they are, not a move
  assert.deepEqual(p.moves('admin'), []);
  states['sensor.alex_phone_area'] = 'Living room'; p.changed('sensor.alex_phone_area');
  clock(1000); states['person.sam'] = 'home'; p.changed('person.sam');
  const m = p.moves('adult');
  assert.deepEqual(m.map((x) => [x.name, x.from, x.to, x.wasHome, x.home]), [['Sam', null, 'Living room', false, true], ['Alex', 'Kitchen', 'Living room', true, true]]);
  assert.deepEqual(p.moves('adult', m[1].id).map((x) => x.name), ['Sam'], 'only newer than a seen id');
  assert.equal(p.moves('household'), null);
  assert.equal(p.moves('child'), null);
  p.share(2, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM moves WHERE member_id = 2').get().n, 0, 'stopping sharing forgets their moves');
  states['sensor.sam_watch_area'] = 'Kitchen'; p.changed('sensor.sam_watch_area');
  assert.deepEqual(p.moves('admin').map((x) => x.name), ['Alex'], 'and nothing new is kept while off');
  clock(24 * 3600_000 + 1);
  assert.deepEqual(p.moves('admin'), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM moves').get().n, 0, 'gone from disk after a day');
});

test('no moves while Home Assistant is still loading its states', () => {
  const { ha, p, states } = setup();
  p.link(1, { person: 'person.alex', roomSensor: 'sensor.alex_phone_area' });
  let state = 'connecting';
  ha.status = () => ({ state });
  states['person.alex'] = 'not_home'; p.changed('person.alex');
  states['person.alex'] = 'home'; p.changed('person.alex');
  state = 'connected';
  p.changed('sensor.alex_phone_area');
  assert.deepEqual(p.moves('admin'), []);
  states['sensor.alex_phone_area'] = 'Living room'; p.changed('sensor.alex_phone_area');
  assert.equal(p.moves('admin').length, 1);
});
