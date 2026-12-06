import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { addList, addTodo, dueToday, listsFor, listTodos, removeList, removeTodo, renameList, setDone, updateTodo } from '../src/todos.js';

function setup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO members (id, name, role, created_at) VALUES (1, 'Alex', 'admin', 0), (2, 'Sam', 'adult', 0), (3, 'Kit', 'child', 0)").run();
  return {
    db,
    alex: { kind: 'member', id: 1, role: 'admin' }, sam: { kind: 'member', id: 2, role: 'adult' }, kit: { kind: 'member', id: 3, role: 'child' },
    home: { kind: 'household' }, guest: { kind: 'guest' },
  };
}

test('household lists are everyone’s; own lists are private, even from admins', () => {
  const { db, alex, sam, kit, home, guest } = setup();
  const shop = addList(db, home, { name: 'Shopping' }).list;
  assert.deepEqual([shop.name, shop.mine, shop.canWrite], ['Shopping', false, true]);
  const gifts = addList(db, sam, { name: 'Gift ideas', mine: true }).list;
  assert.equal(addList(db, home, { name: 'x', mine: true }).error, 'bad_value', 'the household screen has no own lists');
  assert.equal(addList(db, sam, { name: 'shopping' }).error, 'name_taken');
  assert.equal(addList(db, sam, { name: 'Shopping', mine: true }).list.name, 'Shopping', 'own names are separate');
  assert.equal(addList(db, home, { name: 'a‮b' }).error, 'bad_name');
  assert.equal(addList(db, home, { name: 'x'.repeat(25) }).error, 'bad_name');

  assert.deepEqual(listsFor(db, alex).map((l) => l.name), ['Shopping'], 'admin can’t see Sam’s lists');
  assert.deepEqual(listsFor(db, sam).map((l) => l.name), ['Shopping', 'Gift ideas', 'Shopping']);
  assert.deepEqual(listsFor(db, guest), []);
  assert.equal(listTodos(db, alex, gifts.id).error, 'not_found');
  assert.equal(addTodo(db, alex, gifts.id, { text: 'peek' }).error, 'not_found');
  assert.equal(removeList(db, alex, gifts.id).error, 'not_found');

  // Children see the household's lists, change only their own, and tick what's for them.
  assert.equal(listsFor(db, kit).find((l) => l.id === shop.id).canWrite, false);
  assert.equal(addList(db, kit, { name: 'Chores' }).error, 'read_only');
  assert.ok(addList(db, kit, { name: 'My stuff', mine: true }).list.canWrite);
  const plants = addTodo(db, home, shop.id, { text: 'Water the plants', forId: 3 }).todo;
  const eggs = addTodo(db, home, shop.id, { text: 'Eggs' }).todo;
  assert.equal(addTodo(db, kit, shop.id, { text: 'Sweets' }).error, 'read_only');
  assert.equal(setDone(db, kit, eggs.id, true).error, 'read_only');
  assert.equal(setDone(db, kit, plants.id, true).todo.done, true);
  assert.equal(removeTodo(db, kit, plants.id).error, 'read_only');
});

test('to-dos: add, change, tick, page and remove', () => {
  const { db, sam, home } = setup();
  const shop = addList(db, home, { name: 'Shopping' }).list;
  assert.equal(addTodo(db, sam, shop.id, { text: '  ' }).error, 'bad_text');
  assert.equal(addTodo(db, sam, shop.id, { text: 'x', due: '2026-02-30' }).error, 'bad_day');
  assert.equal(addTodo(db, sam, shop.id, { text: 'x', forId: 99 }).error, 'bad_value');
  const own = addList(db, sam, { name: 'Mine', mine: true }).list;
  assert.equal(addTodo(db, sam, own.id, { text: 'x', forId: 1 }).error, 'bad_value', 'own lists aren’t for anyone else');

  for (let i = 1; i <= 10; i++) addTodo(db, sam, shop.id, { text: `Item ${i}` });
  const milk = addTodo(db, sam, shop.id, { text: 'Milk', due: '2026-12-06', forId: 2 }).todo;
  let page = listTodos(db, sam, shop.id);
  assert.deepEqual([page.open.total, page.open.items.length, page.open.items[0].text], [11, 8, 'Milk'], 'due ones first, then newest');
  assert.equal(listTodos(db, sam, shop.id, { openPage: 9 }).open.page, 1, 'a page past the end shows the last');

  assert.deepEqual(updateTodo(db, sam, milk.id, { due: null }).todo.due, null);
  assert.equal(updateTodo(db, sam, milk.id, { text: 'Oat milk' }).todo.forId, 2, 'unsent fields stay');
  setDone(db, sam, milk.id, true, 1000);
  page = listTodos(db, sam, shop.id);
  assert.deepEqual([page.open.total, page.done.total, page.done.items[0].text], [10, 1, 'Oat milk']);
  assert.equal(listsFor(db, sam)[0].open, 10);
  assert.equal(setDone(db, sam, milk.id, 'yes').error, 'bad_value');
  assert.equal(removeTodo(db, sam, milk.id).todo.text, 'Oat milk');
  assert.equal(renameList(db, sam, shop.id, { name: 'Groceries' }).list.name, 'Groceries');
  assert.equal(removeList(db, sam, shop.id).list.name, 'Groceries');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM todos').get().n, 0, 'its to-dos go with it');
});

test('Today shows what’s due or overdue: for you or anyone, or all of it on the household screen', () => {
  const { db, alex, sam, kit, home, guest } = setup();
  const shop = addList(db, home, { name: 'Home' }).list;
  const mine = addList(db, sam, { name: 'Mine', mine: true }).list;
  addTodo(db, home, shop.id, { text: 'Bins out', due: '2026-12-05' });
  addTodo(db, home, shop.id, { text: 'Call plumber', due: '2026-12-06', forId: 1 });
  addTodo(db, home, shop.id, { text: 'Tidy room', due: '2026-12-06', forId: 3 });
  addTodo(db, home, shop.id, { text: 'Next week', due: '2026-12-13' });
  addTodo(db, sam, mine.id, { text: 'Sam only', due: '2026-12-06' });
  const done = addTodo(db, home, shop.id, { text: 'Done already', due: '2026-12-06' }).todo;
  setDone(db, home, done.id, true);

  const texts = (p) => dueToday(db, p, '2026-12-06').todos.map((t) => t.text);
  assert.deepEqual(texts(home), ['Bins out', 'Call plumber', 'Tidy room']);
  assert.deepEqual(texts(alex), ['Bins out', 'Call plumber']);
  assert.deepEqual(texts(sam), ['Bins out', 'Sam only']);
  assert.deepEqual(dueToday(db, kit, '2026-12-06').todos.map((t) => [t.text, t.canTick]), [['Bins out', false], ['Tidy room', true]]);
  assert.deepEqual(texts(guest), []);
  assert.equal(dueToday(db, home, 'today').error, 'bad_day');
});

test('removing a member removes their own lists, and to-dos for them become for anyone', () => {
  const { db, sam, home } = setup();
  const shop = addList(db, home, { name: 'Home' }).list;
  addList(db, sam, { name: 'Mine', mine: true });
  const t = addTodo(db, home, shop.id, { text: 'Fix tap', forId: 2 }).todo;
  db.prepare('DELETE FROM members WHERE id = 2').run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lists').get().n, 1);
  assert.equal(db.prepare('SELECT for_id FROM todos WHERE id = ?').get(t.id).for_id, null);
});
