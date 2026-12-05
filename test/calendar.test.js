import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { addMember } from '../src/members.js';
import { addEvent, calendarsFor, dayOk, eventProblem, listEvents, removeEvent, setShared, updateEvent } from '../src/calendar.js';

function home() {
  const db = openDb(':memory:');
  const add = (name, role) => ({ kind: 'member', ...addMember(db, { name, role }).member });
  return { db, alex: add('Alex', 'adult'), sam: add('Sam', 'adult'), kim: add('Kim', 'child') };
}
const HOUSE = { kind: 'household', role: 'household' }, GUEST = { kind: 'guest', role: 'guest' };
const ev = (calendarId, extra = {}) => ({ calendarId, day: '2026-12-24', time: '18:30', name: 'Dinner', place: 'Home', ...extra });
const ids = (list) => list.map((c) => c.name);

test('days must be real dates', () => {
  for (const d of ['2026-12-24', '2028-02-29']) assert.ok(dayOk(d), d);
  for (const d of ['2026-02-30', '2027-02-29', '26-12-24', '1999-01-01', '2026-1-1', '2026-12-24T00:00', 20261224, null]) assert.ok(!dayOk(d), String(d));
});

test('event fields are checked', () => {
  assert.deepEqual(eventProblem(ev(1, { time: '' })).value, { day: '2026-12-24', time: null, name: 'Dinner', place: 'Home' });
  assert.equal(eventProblem(ev(1, { name: '  ' })).error, 'bad_name');
  assert.equal(eventProblem(ev(1, { name: 'x'.repeat(81) })).error, 'bad_name');
  assert.equal(eventProblem(ev(1, { name: 'a\u202Eb' })).error, 'bad_name', 'no direction overrides');
  assert.equal(eventProblem(ev(1, { place: 'x'.repeat(61) })).error, 'bad_place');
  assert.equal(eventProblem(ev(1, { place: 5 })).error, 'bad_place');
  assert.equal(eventProblem(ev(1, { time: '24:00' })).error, 'bad_time');
  assert.equal(eventProblem(ev(1, { time: '9:00' })).error, 'bad_time');
  assert.equal(eventProblem(ev(1, { day: '2026-13-01' })).error, 'bad_day');
});

test('who sees which calendar', () => {
  const { db, alex, sam, kim } = home();
  assert.deepEqual(ids(calendarsFor(db, HOUSE)), ['Household']);
  assert.deepEqual(calendarsFor(db, GUEST), []);
  const mine = calendarsFor(db, alex);
  assert.deepEqual(ids(mine), ['Household', 'Alex']);
  assert.ok(mine.every((c) => c.canWrite));
  const kids = calendarsFor(db, kim);
  assert.deepEqual(kids.map((c) => [c.name, c.canWrite]), [['Household', false], ['Kim', true]], 'children change only their own');

  const alexCal = mine[1].id;
  assert.equal(setShared(db, sam, alexCal, true).error, 'not_found', 'Sam cannot even see it yet');
  assert.ok(setShared(db, alex, alexCal, true).calendars);
  assert.deepEqual(calendarsFor(db, sam).map((c) => [c.name, c.canWrite]), [['Household', true], ['Alex', false], ['Sam', true]]);
  assert.deepEqual(ids(calendarsFor(db, HOUSE)), ['Household', 'Alex']);
  assert.equal(setShared(db, sam, alexCal, false).error, 'not_yours');
  assert.equal(setShared(db, alex, alexCal, 'yes').error, 'bad_value');
});

test('add, list, change and remove events within what you may touch', () => {
  const { db, alex, sam, kim } = home();
  const alexCal = calendarsFor(db, alex)[1].id, kimCal = calendarsFor(db, kim)[1].id;
  const { event } = addEvent(db, HOUSE, ev(1));
  assert.equal(event.calendarId, 1);
  assert.equal(addEvent(db, kim, ev(1)).error, 'read_only');
  assert.ok(addEvent(db, kim, ev(kimCal, { name: 'Football' })).event);
  const secret = addEvent(db, alex, ev(alexCal, { name: 'Surprise', time: null })).event;
  assert.equal(secret.time, null);
  assert.equal(addEvent(db, sam, ev(alexCal)).error, 'not_found');

  const range = (p) => listEvents(db, p, '2026-12-01', '2026-12-31').events.map((e) => e.name);
  assert.deepEqual(range(sam), ['Dinner'], 'Sam sees neither Alex’s nor Kim’s private events');
  assert.deepEqual(range(alex), ['Surprise', 'Dinner'], 'all-day events first');
  assert.deepEqual(range(GUEST), []);
  assert.equal(listEvents(db, alex, '2026-12-31', '2026-12-01').error, 'bad_range');
  assert.equal(listEvents(db, alex, '2026-01-01', '2026-12-31').error, 'bad_range', 'at most about two months');

  assert.equal(updateEvent(db, sam, secret.id, ev(alexCal)).error, 'not_found');
  assert.equal(removeEvent(db, sam, secret.id).error, 'not_found');
  assert.equal(updateEvent(db, kim, event.id, ev(1)).error, 'read_only');
  assert.equal(updateEvent(db, alex, secret.id, ev(kimCal)).error, 'not_found', 'cannot move it into someone else’s calendar');
  assert.equal(updateEvent(db, alex, secret.id, ev(1, { name: 'Party' })).event.calendarId, 1, 'moved to the household');
  assert.deepEqual(range(sam), ['Dinner', 'Party']);
  assert.equal(removeEvent(db, sam, event.id).event.name, 'Dinner');
  assert.equal(removeEvent(db, sam, event.id).error, 'not_found');
});
