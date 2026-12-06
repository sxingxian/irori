import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { addNote, cleanStrokes, listNotes, pinNote, pinnedFor, removeNote, updateNote } from '../src/notes.js';

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0), (3, 'Kit', 'child', 0)").run();
  return { db, alex: { kind: 'member', id: 1, role: 'admin' }, sam: { kind: 'member', id: 2, role: 'adult' }, kit: { kind: 'member', id: 3, role: 'child' }, home: { kind: 'household' }, guest: { kind: 'guest' } };
}
const ink = (extra = {}) => [{ c: 'ink', w: 1, p: [10, 10, 500, 500, 900, 120] }, { ...extra }].filter((s) => s.p);

test('handwriting is kept only as checked strokes', () => {
  assert.deepEqual(cleanStrokes([{ c: 'lamp', w: 2, p: [0, 0, 1000, 1000], extra: '<script>' }]), [{ c: 'lamp', w: 2, p: [0, 0, 1000, 1000] }], 'unknown fields dropped');
  assert.deepEqual(cleanStrokes([{ c: 'ink', w: 1, p: [1, 1] }, { e: 1, c: 'red', w: 2, p: [1, 1] }]), [{ c: 'ink', w: 1, p: [1, 1] }, { e: 1, w: 2, p: [1, 1] }]);
  for (const bad of [[], [{ c: 'url(x)', w: 1, p: [1, 1] }], [{ c: 'ink', w: 3, p: [1, 1] }], [{ c: 'ink', w: 1, p: [1] }], [{ c: 'ink', w: 1, p: [1, 1001] }],
    [{ c: 'ink', w: 1, p: [1.5, 2] }], [{ c: 'ink', w: 1, p: ['1', 2] }], [{ e: 1, w: 1, p: [1, 1] }], 'strokes', [{ c: 'ink', w: 1, p: new Array(60_002).fill(1) }]]) {
    assert.equal(cleanStrokes(bad), null, JSON.stringify(bad).slice(0, 60));
  }
});

test('household notes are everyone’s; own notes are private, even from admins', () => {
  const { db, alex, sam, kit, home, guest } = setup();
  const shared = addNote(db, sam, { kind: 'text', text: 'Plumber Thu 10am\nspare key: blue drawer' }).note;
  assert.deepEqual([shared.kind, shared.mine, shared.by, shared.text], ['text', false, 'Sam', 'Plumber Thu 10am\nspare key: blue drawer']);
  const secret = addNote(db, sam, { kind: 'ink', strokes: ink(), mine: true }).note;
  assert.equal(secret.strokes.length, 1);
  assert.equal(addNote(db, sam, { kind: 'text', text: 'a‮b' }).error, 'bad_text');
  assert.equal(addNote(db, sam, { kind: 'text', text: 'x'.repeat(2001) }).error, 'bad_text');
  assert.equal(addNote(db, home, { kind: 'text', text: 'x', mine: true }).error, 'bad_value');
  assert.equal(addNote(db, guest, { kind: 'text', text: 'x' }).error, 'not_found');

  assert.deepEqual(listNotes(db, alex).notes.map((n) => n.id), [shared.id], 'admin can’t see Sam’s own note');
  assert.deepEqual(listNotes(db, sam).notes.map((n) => n.id).sort(), [shared.id, secret.id].sort());
  assert.equal(listNotes(db, guest).total, 0);
  assert.equal(updateNote(db, alex, secret.id, { strokes: ink() }).error, 'not_found');
  assert.equal(removeNote(db, alex, secret.id).error, 'not_found');

  // Children read the household's notes and keep their own.
  assert.equal(listNotes(db, kit).notes[0].canWrite, false);
  assert.equal(updateNote(db, kit, shared.id, { text: 'hi' }).error, 'read_only');
  assert.equal(addNote(db, kit, { kind: 'text', text: 'hi' }).error, 'read_only');
  assert.ok(addNote(db, kit, { kind: 'text', text: 'my note', mine: true }).note);
});

test('a note keeps its kind, pages eight at a time, and can be removed', () => {
  const { db, sam } = setup();
  const n = addNote(db, sam, { kind: 'ink', strokes: ink() }, 1).note;
  assert.equal(updateNote(db, sam, n.id, { text: 'now typed?' }).error, 'bad_strokes');
  assert.equal(updateNote(db, sam, n.id, { strokes: ink({ c: 'alert', w: 2, p: [5, 5, 6, 6] }) }, 2).note.strokes.length, 2);
  for (let i = 0; i < 9; i++) addNote(db, sam, { kind: 'text', text: `note ${i}` }, 10 + i);
  const p0 = listNotes(db, sam);
  assert.deepEqual([p0.total, p0.notes.length, p0.notes[0].text], [10, 8, 'note 8']);
  assert.equal(listNotes(db, sam, 5).page, 1);
  assert.equal(removeNote(db, sam, n.id).note.kind, 'ink');
  assert.equal(listNotes(db, sam).total, 9);
});

test('one pinned note per owner; Now shows yours, or else the household’s', () => {
  const { db, alex, sam, kit, home, guest } = setup();
  const a = addNote(db, home, { kind: 'text', text: 'Bins Tuesday' }).note;
  const b = addNote(db, home, { kind: 'text', text: 'Wifi on the fridge' }).note;
  const mine = addNote(db, sam, { kind: 'text', text: 'Omakase on the 18th', mine: true }).note;
  assert.equal(pinnedFor(db, home).note, null);
  pinNote(db, home, a.id, true);
  pinNote(db, alex, b.id, true);
  assert.deepEqual(listNotes(db, home).notes.filter((n) => n.pinned).map((n) => n.id), [b.id], 'pinning one unpins the other');
  pinNote(db, sam, mine.id, true);
  assert.equal(pinnedFor(db, sam).note.text, 'Omakase on the 18th');
  assert.equal(pinnedFor(db, alex).note.text, 'Wifi on the fridge');
  assert.equal(pinnedFor(db, home).note.text, 'Wifi on the fridge', 'a private pin never reaches the household screen');
  assert.equal(pinnedFor(db, kit).note.text, 'Wifi on the fridge');
  assert.equal(pinnedFor(db, guest).note, null);
  assert.equal(pinNote(db, kit, b.id, false).error, 'read_only');
  assert.equal(pinNote(db, sam, b.id, 'no').error, 'bad_value');
});
