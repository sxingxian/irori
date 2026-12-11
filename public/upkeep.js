import { $, api, esc, toast, drawPager, MESSAGES } from './ui.js';
import { showItem } from './maputil.js';

/* Upkeep: warranties, filters, services and batteries, soonest first. Everyone but guests sees them;
   admins and adults add, change and mark them done. The hub checks every change and sends the reminders. */

const MSG = {
  ...MESSAGES,
  bad_name: 'Say what it is, in up to 60 characters.',
  bad_kind: 'Pick a type.',
  bad_day: 'Pick a day.',
  bad_room: 'That room is no longer on the map. Pick another.',
  needs_day: 'Pick the new end date, after today.',
  bad_tel: 'Use a phone number with 6 to 15 digits.',
  bad_link: 'Use a link that starts with https://',
  bad_who: 'Say who to call in up to 40 characters.',
  too_many: 'That’s the most Upkeep can hold. Remove some first.',
  not_allowed: 'Only admins and adults can change Upkeep.',
  not_found: 'That’s gone. It may have been removed on another screen.',
};
const KIND = { filter: 'Filter', service: 'Service', battery: 'Battery', warranty: 'Warranty' };
const DONE = { filter: 'Mark as replaced', battery: 'Mark as replaced', service: 'Mark as serviced', warranty: 'Mark as renewed' };
const EVERY = { filter: '6', service: '3', battery: '12', warranty: '' }; // a new item's repeat, until someone picks one
const EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4l10-10-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const fmt = (day) => { const [y, m, d] = day.split('-').map(Number); return dayFmt.format(new Date(y, m - 1, d)); };
const every = (n) => (!n ? '' : n === 1 ? 'every month' : n === 12 ? 'every year' : n % 12 === 0 ? `every ${n / 12} years` : `every ${n} months`);

let data = null, page = 0, shown = false, role = 'household', open = null, everyTouched = false;

async function load() {
  if (role === 'guest') return;
  const r = await api('GET', `/api/upkeep?page=${page}`);
  if (r.status !== 200) return;
  data = r; page = r.page;
  draw();
}

function left(n) {
  return n < 0 ? `<b class="num">${-n}</b><small>${n === -1 ? 'day late' : 'days late'}</small>` : n === 0 ? '<b>Today</b><small>due</small>' : `<b class="num">${n}</b><small>${n === 1 ? 'day left' : 'days left'}</small>`;
}
function draw() {
  const { items, total, soon, canChange } = data;
  $('#upAdd').hidden = !canChange;
  $('#upSub').textContent = total ? `${total} item${total === 1 ? '' : 's'}. ${soon ? `${soon} due within 30 days.` : 'Nothing due within 30 days.'}` : 'Warranties, filters, services and batteries.';
  $('#upList').innerHTML = items.length ? items.map((x) => `<div class="up${x.left <= 7 ? ' soon' : ''}">
    <div class="txt"><h3><button class="find" type="button" data-find="${x.id}">${esc(x.name)}</button></h3><p class="meta">${[KIND[x.kind], x.roomName && esc(x.roomName), every(x.every)].filter(Boolean).join(' · ')} · <span class="go">${x.spot ? 'Show on map' : 'No spot yet'}</span></p></div>
    <div class="d">${left(x.left)}</div><div class="meta num when">${fmt(x.due)}</div>
    ${canChange ? `<div class="acts tight"><button class="pill" type="button" data-done="${x.id}">${DONE[x.kind]}</button><button class="pill ib" type="button" data-edit="${x.id}" aria-label="Edit ${esc(x.name)}" title="Edit">${EDIT}</button></div>` : ''}</div>`).join('')
    : `<p class="empty">${canChange ? 'Nothing yet. Add a filter, service, battery or warranty, and irori reminds admins and adults 30 days ahead, 7 days ahead and on the day.' : 'Nothing yet. An admin or an adult adds items here.'}</p>`;
  $('#upPager').hidden = total <= data.size;
  drawPager($('#upPager'), { page, size: data.size, total }, 'items');
}

/* ---------- the sheet: add, edit, or renew one that doesn't repeat */
function openSheet(mode, x = null) {
  open = { mode, x };
  everyTouched = mode !== 'add';
  const renew = mode === 'renew';
  for (const el of document.querySelectorAll('#upForm [data-up]')) el.hidden = renew;
  for (const id of ['upName', 'upKind', 'upEvery', 'upRoom', 'upWho', 'upTel', 'upLink']) $(`#${id}`).disabled = renew; // hidden fields aren't sent or checked
  $('#upSheetT').textContent = renew ? `Renew ${x.name}` : mode === 'edit' ? 'Edit item' : 'Add item';
  $('#upDueL').textContent = renew ? 'New end date' : 'Due';
  $('#upSave').textContent = mode === 'add' ? 'Add' : 'Save';
  $('#upRemove').hidden = mode !== 'edit';
  $('#upRemove').setAttribute('aria-label', x ? `Remove ${x.name}` : 'Remove this item');
  const rooms = data.rooms;
  $('#upRoom').innerHTML = `<option value="">No room</option>${rooms.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('')}`;
  $('#upNote').textContent = renew ? 'It doesn’t repeat, so say when the new warranty or plan ends.' : rooms.length ? '' : 'Draw rooms in Map, Edit layout, to say which room it’s in.';
  const t = new Date(), plus = (d) => { const n = new Date(t.getFullYear(), t.getMonth(), t.getDate() + d); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
  $('#upName').value = x?.name ?? '';
  $('#upKind').value = x?.kind ?? 'filter';
  $('#upEvery').value = x ? String(x.every ?? '') : EVERY.filter;
  $('#upRoom').value = x?.room ?? '';
  $('#upWho').value = x?.who ?? ''; $('#upTel').value = x?.tel ?? ''; $('#upLink').value = x?.link ?? '';
  $('#upDue').value = renew ? '' : x?.due ?? plus(90);
  $('#upDue').min = renew ? plus(1) : '2000-01-01';
  $('#app').inert = true;
  $('#upSheet').hidden = false;
  (renew ? $('#upDue') : $('#upName')).focus();
}
function closeSheet() {
  if ($('#upSheet').hidden) return;
  $('#upSheet').hidden = true;
  $('#app').inert = false;
  open = null;
}
async function save(e) {
  e.preventDefault();
  if (!open) return closeSheet();
  const { mode, x } = open;
  const body = mode === 'renew' ? { due: $('#upDue').value }
    : { name: $('#upName').value.trim(), kind: $('#upKind').value, due: $('#upDue').value, every: $('#upEvery').value ? Number($('#upEvery').value) : null, room: $('#upRoom').value || null, who: $('#upWho').value.trim(), tel: $('#upTel').value.trim(), link: $('#upLink').value.trim() };
  const r = mode === 'add' ? await api('POST', '/api/upkeep', body) : mode === 'edit' ? await api('PATCH', `/api/upkeep/${x.id}`, body) : await api('PUT', `/api/upkeep/${x.id}/done`, body);
  if (r.status !== 200 && r.status !== 201) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  closeSheet();
  toast(mode === 'add' ? `Added “${r.name}”.` : mode === 'renew' ? `${r.name}: next due ${fmt(r.due)}.` : 'Saved.');
  load();
}
async function remove() {
  if (open?.mode !== 'edit') return;
  const r = await api('DELETE', `/api/upkeep/${open.x.id}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  closeSheet();
  toast(`Removed “${r.name}”.`);
  load();
}
// Done straight from a list: a repeating item moves on; one that doesn't repeat asks for its new day.
export async function markDone(x, button) {
  if (!x.every) return openSheet('renew', x);
  if (button) button.disabled = true;
  const r = await api('PUT', `/api/upkeep/${x.id}/done`, {});
  if (button) button.disabled = false;
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  toast(`${r.name}: next due ${fmt(r.due)}.`);
  load();
}

export function upkeepFor(profile) {
  role = profile.role;
  page = 0;
  if (shown) load();
}
export function showUpkeep() { shown = true; load(); }

export function startUpkeep(live) {
  live.addEventListener('upkeep', () => { if (shown && !document.hidden) load(); });
  addEventListener('hashchange', () => { if (location.hash !== '#upkeep') shown = false; });
  $('#upAdd').addEventListener('click', () => data && openSheet('add'));
  $('#upKind').addEventListener('change', () => { if (!everyTouched) $('#upEvery').value = EVERY[$('#upKind').value]; });
  $('#upEvery').addEventListener('change', () => { everyTouched = true; });
  $('#upForm').addEventListener('submit', save);
  $('#upCancel').addEventListener('click', closeSheet);
  $('#upRemove').addEventListener('click', remove);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
  $('#upPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg); if (d) { page += d; load(); } });
  $('#upList').addEventListener('click', (e) => {
    const f = e.target.closest('[data-find]');
    if (f) return showItem(f.dataset.find);
    const b = e.target.closest('[data-done],[data-edit]');
    const x = b && data.items.find((i) => i.id === Number(b.dataset.done ?? b.dataset.edit));
    if (!x) return;
    if (b.dataset.edit) openSheet('edit', x); else markDone(x, b);
  });
}
