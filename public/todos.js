import { $, api, esc, toast, drawPager, MESSAGES } from './ui.js';

/* To-do lists and the Today card on Now. They follow whoever uses the screen; the hub decides what they
   see and change, and this screen only draws what it's sent. */

const MSG = {
  ...MESSAGES,
  bad_name: 'Name the list, in up to 24 characters.',
  name_taken: 'There’s already a list with that name.',
  bad_text: 'Say what it is, in up to 80 characters.',
  bad_day: 'Pick a day.',
  too_many: 'That’s the most this can hold. Remove some first.',
  read_only: 'You can look at this list, but not change it.',
  not_found: 'That’s gone. It may have been removed on another screen.',
  linked: 'This list comes from another app. Unlink it in Settings, Integrations.',
  no_write_access: 'The other app refused the change. Unlink the list and link it again in Settings.',
  signin_expired: 'The sign-in for this list expired. Link it again in Settings, Integrations.',
  microsoft_unreachable: 'Microsoft To Do didn’t answer, so nothing changed. Try again in a minute.',
  notion_unreachable: 'Notion didn’t answer, so nothing changed. Try again in a minute.',
  notion_not_shared: 'Notion no longer shares this list with irori. Share it again in Notion, or unlink it in Settings.',
  notion_refused: 'Notion refused the change. The list may have changed there; it refreshes within 5 minutes.',
  notion_no_date: 'This Notion database has no date column, so it can’t hold a due day.',
  notion_not_a_list: 'This Notion database no longer has a done checkbox or status. Unlink it in Settings.',
  vault_locked: 'Saved keys are locked on the hub, so linked lists can’t change. An admin can fix it in Settings, Security.',
};
const SERVICE = { microsoft_todo: 'To Do', notion_todo: 'Notion' };
const FULL = { microsoft_todo: 'Microsoft To Do', notion_todo: 'Notion' };
const ICON = {
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>',
};

let profile = { kind: 'household' }, members = [], today = null;
let lists = [], cur = null, view = null, pages = { open: 0, done: 0 }, mine = false;
let due = [], duePg = 0;

const day = (d) => new Date(`${d}T12:00:00Z`);
const fmt = (d, o) => day(d).toLocaleDateString(undefined, { timeZone: 'UTC', ...o });
const addDays = (d, n) => new Date(day(d).getTime() + n * 864e5).toISOString().slice(0, 10);
function dueLabel(d) {
  if (!d || !today) return '';
  if (d < today) return `<span class="late">Overdue, ${esc(fmt(d, { day: 'numeric', month: 'short' }))}</span>`;
  if (d === today) return 'Today';
  if (d === addDays(today, 1)) return 'Tomorrow';
  return esc(`Due ${fmt(d, { weekday: 'short', day: 'numeric', month: 'short' })}`);
}
const nameOf = (id) => members.find((m) => m.id === id)?.name;

function row(t, { canWrite, canTick, list }) {
  const meta = [list ? esc(list) : '', dueLabel(t.due), t.forId && nameOf(t.forId) ? `For ${esc(nameOf(t.forId))}` : ''].filter(Boolean).join(' · ');
  return `<div class="r${t.done ? ' done' : ''}"><button class="ck" type="button" role="checkbox" aria-checked="${t.done}" aria-label="Done: ${esc(t.text)}" data-tick="${t.id}"${canTick ? '' : ' disabled'}></button>`
    + `<div class="txt">${esc(t.text)}${meta ? `<small>${meta}</small>` : ''}</div>`
    + (canWrite && !t.done ? `<div class="acts tight">${t.due === today ? '' : `<button class="pill ib" type="button" data-today="${t.id}" aria-label="Do “${esc(t.text)}” today" title="Today">${ICON.sun}</button>`}`
      + `<button class="pill ib" type="button" data-tdedit="${t.id}" aria-label="Edit “${esc(t.text)}”" title="Edit">${ICON.edit}</button></div>` : '')
    + '</div>';
}

/* ---------- the To-do screen */
async function loadLists() {
  if (profile.kind === 'guest') { lists = []; return; }
  const r = await api('GET', '/api/lists');
  lists = r.status === 200 ? r.lists : [];
  if (!lists.some((l) => l.id === cur)) { cur = lists[0]?.id ?? null; pages = { open: 0, done: 0 }; }
}
async function loadList() {
  if (!cur) { view = null; return; }
  const r = await api('GET', `/api/lists/${cur}/todos?open=${pages.open}&done=${pages.done}`);
  view = r.status === 200 ? r : null;
}
function drawLists() {
  $('#lists').innerHTML = lists.map((l) => `<button type="button" data-list="${l.id}" aria-current="${l.id === cur}"><span>${esc(l.name)}${l.mine ? ' <span class="mine">· only you</span>' : ''}${l.linked ? ` <span class="mine">· ${SERVICE[l.service] ?? 'linked'}</span>` : ''}</span><small class="num">${l.open}</small></button>`).join('')
    || '<p class="empty">No lists yet. Add one below, like “Shopping”.</p>';
  // A child's new lists are always their own, so there's no choice to show.
  $('#listMineRow').hidden = profile.kind !== 'member' || profile.role === 'child';
  $('#listMine').setAttribute('aria-pressed', mine);
}
function drawList() {
  const l = view?.list;
  $('#listName').textContent = l ? l.name : 'To-do';
  $('#listEdit').hidden = !l?.canWrite || l.linked; // a linked list is renamed or unlinked in Settings
  $('#listNote').textContent = !l ? '' : l.linked ? `From ${FULL[l.service] ?? 'another app'}. ${l.canWrite ? 'Changes here go there too.' : 'You can look, but not change it.'}`
    : l.mine ? 'Only you see this list.' : l.canWrite ? 'Everyone at home sees this list, except guests.' : 'You can look, and tick off what’s for you.';
  $('#todoAdd').hidden = !l?.canWrite;
  const opts = (t) => ({ canWrite: l.canWrite, canTick: l.canWrite || (t.forId != null && t.forId === profile.id) });
  $('#todoOpen').innerHTML = !l ? '' : view.open.items.map((t) => row(t, opts(t))).join('') || '<p class="empty">Nothing left to do.</p>';
  $('#todoDone').innerHTML = !l ? '' : view.done.items.map((t) => row(t, opts(t))).join('');
  $('#doneH').hidden = !l || !view.done.total;
  if (l) $('#doneH').textContent = `Done (${view.done.total})`;
  for (const [key, nav] of [['open', $('#openPager')], ['done', $('#donePager')]]) {
    nav.hidden = !l || view[key].total <= view[key].size;
    if (!nav.hidden) drawPager(nav, view[key], 'to-dos');
  }
}
async function refresh() {
  await loadLists();
  await loadList();
  drawLists();
  drawList();
}

/* ---------- Today on Now: what's due today or overdue, three at a time */
async function loadToday() {
  if (profile.kind === 'guest') { due = []; return drawToday(); }
  const r = await api('GET', '/api/today');
  if (r.status !== 200) return;
  today = r.today;
  due = r.todos;
  drawToday();
}
function drawToday() {
  $('#todayCard').hidden = profile.kind === 'guest';
  const pagesN = Math.max(1, Math.ceil(due.length / 3));
  duePg = Math.min(duePg, pagesN - 1);
  $('#todayList').innerHTML = due.length ? `<div class="tds">${due.slice(duePg * 3, duePg * 3 + 3).map((t) => row(t, { canWrite: false, canTick: t.canTick, list: t.list })).join('')}</div>`
    : '<p class="empty">Nothing due today.</p>';
  $('#todayPager').hidden = due.length <= 3;
  drawPager($('#todayPager'), { page: duePg, size: 3, total: due.length }, 'to-dos');
}

async function after() { await Promise.all([refresh(), loadToday()]); }

async function onClick(e) {
  const tick = e.target.closest('[data-tick]');
  if (tick) {
    tick.disabled = true;
    const done = tick.getAttribute('aria-checked') !== 'true';
    const r = await api('PUT', `/api/todos/${tick.dataset.tick}/done`, { done });
    if (r.status !== 200) { tick.disabled = false; return toast(MSG[r.error] ?? 'That did not work. Try again.'); }
    return after();
  }
  const soon = e.target.closest('[data-today]');
  if (soon) {
    const r = await api('PATCH', `/api/todos/${soon.dataset.today}`, { due: today });
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    toast('It’s on Today now.');
    return after();
  }
  const edit = e.target.closest('[data-tdedit]');
  if (edit) return openTd(view?.open.items.find((t) => t.id === Number(edit.dataset.tdedit)));
  const pick = e.target.closest('[data-list]');
  if (pick) { cur = Number(pick.dataset.list); pages = { open: 0, done: 0 }; await loadList(); drawLists(); return drawList(); }
}

/* ---------- edit a to-do */
let editing = null;
function openTd(t) {
  if (!t || !view) return;
  editing = t;
  $('#tdText').value = t.text;
  $('#tdDue').value = t.due ?? '';
  $('#tdForBox').hidden = view.list.mine || view.list.linked;
  $('#tdFor').innerHTML = '<option value="">Anyone</option>' + members.map((m) => `<option value="${m.id}"${m.id === t.forId ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
  $('#app').inert = true;
  $('#tdSheet').hidden = false;
  $('#tdText').focus();
}
function closeTd() {
  if ($('#tdSheet').hidden) return;
  $('#tdSheet').hidden = true;
  $('#app').inert = false;
  editing = null;
}
async function saveTd(e) {
  e.preventDefault();
  if (!editing) return closeTd();
  // Only what changed is sent, so a linked list's service gets nothing it doesn't need.
  const next = { text: $('#tdText').value.trim(), due: $('#tdDue').value || null, ...(view.list.mine || view.list.linked ? {} : { forId: $('#tdFor').value ? Number($('#tdFor').value) : null }) };
  const body = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== editing[k]));
  if (!Object.keys(body).length) return closeTd();
  const r = await api('PATCH', `/api/todos/${editing.id}`, body);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  closeTd();
  after();
}
async function removeTd() {
  if (!editing) return;
  const r = await api('DELETE', `/api/todos/${editing.id}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  closeTd();
  toast(`Removed “${r.todo.text}”.`);
  after();
}

/* ---------- rename or remove a list, in a sheet so a stray tap can't wipe one out */
function openLs() {
  const l = view?.list;
  if (!l?.canWrite) return;
  $('#lsName').value = l.name;
  const n = view.open.total + view.done.total;
  $('#lsWarn').textContent = n ? `Removing it also removes its ${n} to-do${n === 1 ? '' : 's'}.` : 'It’s empty.';
  $('#app').inert = true;
  $('#lsSheet').hidden = false;
  $('#lsName').focus();
}
function closeLs() {
  if ($('#lsSheet').hidden) return;
  $('#lsSheet').hidden = true;
  $('#app').inert = false;
  $('#listEdit').focus();
}
async function saveLs(e) {
  e.preventDefault();
  const r = await api('PATCH', `/api/lists/${cur}`, { name: $('#lsName').value.trim() });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  closeLs();
  after();
}
async function removeLs() {
  const r = await api('DELETE', `/api/lists/${cur}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  closeLs();
  cur = null;
  toast(`Removed the list “${r.list.name}”.`);
  after();
}

export function startTodos() {
  $('#v-todo').addEventListener('click', onClick);
  $('#todayList').addEventListener('click', onClick);
  $('#listMine').addEventListener('click', () => { mine = !mine; $('#listMine').setAttribute('aria-pressed', mine); });
  $('#listAdd').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await api('POST', '/api/lists', { name: $('#listIn').value.trim(), mine: mine || profile.role === 'child' });
    if (r.status !== 201) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    $('#listIn').value = '';
    mine = false;
    cur = r.list.id;
    pages = { open: 0, done: 0 };
    await refresh();
    $('#todoIn').focus();
  });
  $('#todoAdd').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#todoIn').value.trim();
    if (!text || !cur) return;
    const r = await api('POST', `/api/lists/${cur}/todos`, { text });
    if (r.status !== 201) return toast(MSG[r.error] ?? 'That did not work. Try again.');
    $('#todoIn').value = '';
    pages.open = 0;
    after();
  });
  for (const [nav, key] of [[$('#openPager'), 'open'], [$('#donePager'), 'done']]) {
    nav.addEventListener('click', async (e) => { const d = Number(e.target.closest('[data-pg]')?.dataset.pg); if (d) { pages[key] += d; await loadList(); drawList(); } });
  }
  $('#todayPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]')?.dataset.pg); if (d) { duePg += d; drawToday(); } });
  $('#listEdit').addEventListener('click', openLs);
  $('#tdForm').addEventListener('submit', saveTd);
  $('#tdCancel').addEventListener('click', closeTd);
  $('#tdRemove').addEventListener('click', removeTd);
  $('#lsForm').addEventListener('submit', saveLs);
  $('#lsCancel').addEventListener('click', closeLs);
  $('#lsRemove').addEventListener('click', removeLs);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeTd(); closeLs(); } });
  setInterval(loadToday, 5 * 60_000);
}

// Whoever uses the screen decides which lists it shows, so a profile change starts over.
export async function todosFor(next, people) {
  members = people ?? members;
  if (next.kind === profile.kind && next.id === profile.id && next.role === profile.role) return;
  profile = next;
  closeTd();
  closeLs();
  cur = null;
  mine = false;
  duePg = 0;
  await after();
}
// Opening the screen reloads it, so changes made on another screen show.
export function showTodos() { if (profile.kind !== 'guest') refresh(); }
