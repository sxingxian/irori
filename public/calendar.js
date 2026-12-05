import { $, api, esc, toast, drawPager, MESSAGES } from './ui.js';

/* Days are the home's wall clock: "2026-12-24", and "18:30" or none for all day. Weeks start on Monday. */
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const fromIso = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const today = () => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), n.getDate()); };
const weekStart = (d) => addDays(d, -((d.getDay() + 6) % 7));
const nowHm = () => { const n = new Date(); return `${String(n.getHours()).padStart(2, '0')}:${String(n.getMinutes()).padStart(2, '0')}`; };

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtTime = (t) => { if (!t) return 'All day'; const [h, m] = t.split(':').map(Number); return timeFmt.format(new Date(2000, 0, 1, h, m)); };
const fmt = (d, o) => d.toLocaleDateString(undefined, o);
const longDay = (d) => fmt(d, { weekday: 'long', day: 'numeric', month: 'long' });

const ICON = {
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
  remove: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg>',
};
const MSG = {
  ...MESSAGES,
  bad_name: 'Say what it is, in up to 80 characters.',
  bad_place: 'Keep the place to 60 characters.',
  bad_day: 'Pick a day.',
  bad_time: 'Check the time.',
  read_only: 'You can’t change that calendar.',
  not_found: 'That event is gone. It may have been removed on another screen.',
  too_many: 'That calendar is full. Remove old events first.',
  cant_move: 'Events can’t move between the hub and an outside calendar. Add it again there instead.',
  signin_expired: 'The sign-in for that calendar expired. Sign in again in Settings.',
  no_write_access: 'That account no longer lets the hub add events. Turn “Add events here” on again in Settings.',
  google_unreachable: 'Google didn’t answer, so nothing changed. Try again in a minute.',
  microsoft_unreachable: 'Microsoft didn’t answer, so nothing changed. Try again in a minute.',
  vault_locked: 'Saved keys are locked on the hub, so outside calendars can’t change.',
};
const SERVICE = { google: 'Google', microsoft: 'Outlook' };
// The sheet says where an event will go: this hub only, or also the picked outside calendar.
function evNote() {
  const c = calendars.find((x) => x.id === Number($('#evCal').value));
  $('#evNote').textContent = c?.linked ? `Also saved in ${SERVICE[c.service] ?? 'the outside calendar'}, so it shows on phones too.`
    : editing ? 'Changes show on every screen that can see this calendar.' : 'Kept on this hub. Nothing leaves the home.';
}

let profile = { kind: 'household' };
let calendars = [], events = [];
const CV = { mode: ['day', 'week', 'month'].includes(localStorage.getItem('irori.calview')) ? localStorage.getItem('irori.calview') : 'week', at: today() };
// Which calendars this screen hides. Only ids; what each person may see is decided by the hub.
let hidden = new Set((() => { try { return JSON.parse(localStorage.getItem('irori.calHidden')) ?? []; } catch { return []; } })().filter(Number.isSafeInteger));
const calOf = (id) => calendars.find((c) => c.id === id);
const shown = (list) => list.filter((e) => calOf(e.calendarId) && !hidden.has(e.calendarId));
// The household's calendar takes the lamp colour; each person's calendar keeps one of six.
const tint = (c) => (!c || c.household ? 'k0' : `k${1 + (c.id % 6)}`);

function range() {
  if (CV.mode === 'day') return [CV.at, CV.at];
  if (CV.mode === 'week') { const s = weekStart(CV.at); return [s, addDays(s, 6)]; }
  const first = new Date(CV.at.getFullYear(), CV.at.getMonth(), 1), last = new Date(CV.at.getFullYear(), CV.at.getMonth() + 1, 0);
  const s = weekStart(first), weeks = Math.ceil((Math.round((last - s) / 86_400_000) + 1) / 7);
  return [s, addDays(s, weeks * 7 - 1), first, last];
}

async function load() {
  const [from, to] = range();
  const r = await api('GET', `/api/calendar?from=${iso(from)}&to=${iso(to)}`);
  if (r.status !== 200) { calendars = []; events = []; if (r.error !== 'signed_out') toast(MSG[r.error] ?? 'The calendar did not load. Try again.'); }
  else ({ calendars, events } = r);
  render();
}

function title() {
  const t = today(), diff = Math.round((CV.at - t) / 86_400_000);
  if (CV.mode === 'day') return `${diff === 0 ? 'Today · ' : diff === 1 ? 'Tomorrow · ' : diff === -1 ? 'Yesterday · ' : ''}${longDay(CV.at)}`;
  if (CV.mode === 'week') { const s = weekStart(CV.at), o = { day: 'numeric', month: 'short' }; return `${fmt(s, o)} – ${fmt(addDays(s, 6), o)}`; }
  return fmt(CV.at, { month: 'long', year: 'numeric' });
}

const count = (l) => (l.length ? `, ${l.length} event${l.length > 1 ? 's' : ''}` : ', nothing planned');

function eventRow(e) {
  const c = calOf(e.calendarId);
  const acts = c.canWrite ? `<div class="acts">`
    + `<button class="pill ib" type="button" data-evedit="${e.id}" aria-label="Edit ${esc(e.name)}" title="Edit">${ICON.edit}</button>`
    + `<button class="pill ib" type="button" data-evdel="${e.id}" aria-label="Remove ${esc(e.name)}" title="Remove">${ICON.remove}</button></div>` : '';
  return `<div class="ev"><span class="t">${fmtTime(e.time)}</span><div>${esc(e.name)}<small>${e.place ? `<span class="wh">${esc(e.place)}</span>` : ''}<span class="src ${tint(c)}"><i></i>${esc(c.name)}</span></small>${acts}</div></div>`;
}

function body(list) {
  const on = (d) => list.filter((e) => e.day === iso(d)), t = iso(today());
  if (CV.mode === 'day') return on(CV.at).map(eventRow).join('') || '<p class="empty">Nothing planned.</p>';
  if (CV.mode === 'week') {
    const s = weekStart(CV.at);
    return `<div class="wk">${[0, 1, 2, 3, 4, 5, 6].map((i) => {
      const d = addDays(s, i), l = on(d);
      return `<div class="wd${iso(d) === t ? ' istoday' : ''}"><button class="wdh" type="button" data-cday="${iso(d)}" aria-label="${longDay(d)}${count(l)}"><small>${fmt(d, { weekday: 'short' })}</small><b>${d.getDate()}</b></button>`
        + `<div class="wde">${l.map((e) => `<button class="cev ${tint(calOf(e.calendarId))}" type="button" data-cday="${iso(d)}"><span>${fmtTime(e.time)}</span>${esc(e.name)}</button>`).join('') || '<span class="free">Free</span>'}</div></div>`;
    }).join('')}</div>`;
  }
  const [s, end, first, last] = range(), days = Math.round((end - s) / 86_400_000) + 1;
  return `<div class="mh" aria-hidden="true">${[0, 1, 2, 3, 4, 5, 6].map((i) => `<span>${fmt(addDays(s, i), { weekday: 'short' })}</span>`).join('')}</div>`
    + `<div class="mo">${Array.from({ length: days }, (_, i) => {
      const d = addDays(s, i), l = on(d), out = d < first || d > last;
      return `<button class="md${out ? ' out' : ''}${iso(d) === t ? ' istoday' : ''}" type="button" data-cday="${iso(d)}" aria-label="${longDay(d)}${count(l)}"><b>${d.getDate()}</b>`
        + l.slice(0, 3).map((e) => `<span class="me ${tint(calOf(e.calendarId))}">${esc(e.name)}</span>`).join('')
        + (l.length > 3 ? `<span class="more">${l.length - 3} more</span>` : '')
        + `<span class="dots">${l.slice(0, 4).map((e) => `<i class="${tint(calOf(e.calendarId))}"></i>`).join('')}</span></button>`;
    }).join('')}</div>`;
}

function whose(c) {
  if (c.linked) {
    const rw = c.canWrite ? 'new events can go here' : 'read-only';
    const from = c.mine ? (c.shared ? 'Yours, linked · shared with the household' : 'Yours, linked · only you see it') + (c.writable ? ' · new events can go here' : '') : c.owner === 'Household' ? `Linked for everyone · ${rw}` : `${c.owner}’s, linked · ${rw}`;
    return c.error ? `${from} · last sync failed` : from;
  }
  if (c.household) return profile.kind === 'member' && profile.role === 'child' ? 'Everyone at home · you can look' : 'Everyone at home can add events';
  if (c.mine) return c.shared ? 'Yours · shared with the household' : 'Yours · only you see it';
  return 'Shared with the household · read-only';
}

function render() {
  for (const b of document.querySelectorAll('#calModes [data-cv]')) b.setAttribute('aria-pressed', b.dataset.cv === CV.mode);
  $('#calPrev').setAttribute('aria-label', `Previous ${CV.mode}`);
  $('#calNext').setAttribute('aria-label', `Next ${CV.mode}`);
  $('#evNew').hidden = !calendars.some((c) => c.canWrite);
  $('#calTitle').textContent = title();
  $('#calBody').innerHTML = body(shown(events));
  $('#accH').textContent = profile.kind === 'member' ? `Showing for ${profile.name}` : 'Showing on the household screen';
  const mine = calendars.filter((c) => c.mine);
  $('#accts').innerHTML = calendars.map((c) => `<div class="r"><div class="txt"><span class="src ${tint(c)}"><i></i></span> ${esc(c.name)}<small>${whose(c)}</small></div>`
    + `<button class="switch" type="button" role="switch" aria-checked="${!hidden.has(c.id)}" aria-label="Show ${esc(c.name)}" data-show="${c.id}"></button></div>`).join('')
    + (mine.length ? `<h3>Share with the household</h3>` + mine.map((c) => `<div class="r"><div class="txt">${c.linked ? esc(c.name) : 'My calendar'}<small>${c.shared ? 'The household sees these events, but can’t change them.' : 'Only you see it.'}</small></div><button class="switch" type="button" role="switch" aria-checked="${c.shared}" aria-label="Share ${c.linked ? esc(c.name) : 'my calendar'} with the household" data-share="${c.id}"></button></div>`).join('') : '');
}

/* ---------- Next up on Now: what's left today, then the month ahead, three at a time */
let nextList = [], nextPg = 0;
async function loadNext() {
  if (profile.kind === 'guest') { nextList = []; return drawNext(); }
  const t = today(), r = await api('GET', `/api/calendar?from=${iso(t)}&to=${iso(addDays(t, 30))}`);
  if (r.status !== 200) return;
  calendars = r.calendars;
  nextList = r.events;
  drawNext();
}
function drawNext() {
  const t = iso(today()), tm = iso(addDays(today(), 1)), wk = iso(addDays(today(), 6)), hm = nowHm();
  const list = shown(nextList).filter((e) => e.day > t || !e.time || e.time >= hm);
  $('#nextCard').hidden = profile.kind === 'guest';
  const pages = Math.max(1, Math.ceil(list.length / 3));
  nextPg = Math.min(nextPg, pages - 1);
  $('#nextUp').innerHTML = list.slice(nextPg * 3, nextPg * 3 + 3).map((e) => {
    const c = calOf(e.calendarId), d = fromIso(e.day);
    const when = e.day === t ? fmtTime(e.time) : e.day === tm ? 'Tmrw' : e.day <= wk ? fmt(d, { weekday: 'short' }) : fmt(d, { day: 'numeric', month: 'short' });
    return `<div class="ev"><span class="t">${when}</span><div>${esc(e.name)}<small>${e.day !== t ? `${fmtTime(e.time)} · ` : ''}${e.place ? `<span class="wh">${esc(e.place)}</span>` : ''}<span class="src ${tint(c)}"><i></i>${esc(c.name)}</span></small></div></div>`;
  }).join('') || '<p class="empty">Nothing coming up.</p>';
  $('#nextPager').hidden = list.length <= 3;
  drawPager($('#nextPager'), { page: nextPg, size: 3, total: list.length }, 'events');
}

/* ---------- add and edit, in one sheet */
let editing = null;
function openEv(e) {
  let writable = calendars.filter((c) => c.canWrite);
  if (!writable.length) return;
  editing = e ?? null;
  // An event stays where it is kept: on the hub, or at its outside calendar.
  if (e) { const home = calendars.find((c) => c.id === e.calendarId); writable = writable.filter((c) => !!c.linked === !!home?.linked && (!c.linked || c.id === e.calendarId)); }
  const t = today(), day = e ? e.day : iso(CV.at < t ? t : CV.at);
  $('#evT').textContent = e ? 'Edit event' : 'Add event';
  $('#evSave').textContent = e ? 'Save' : 'Add';
  $('#evName').value = e?.name ?? '';
  $('#evDate').value = day;
  $('#evTime').value = e ? e.time ?? '' : '18:00';
  $('#evPlace').value = e?.place ?? '';
  const pick = e?.calendarId ?? (writable.find((c) => c.household) ?? writable[0]).id;
  $('#evCal').innerHTML = writable.map((c) => `<option value="${c.id}"${c.id === pick ? ' selected' : ''}>${esc(c.name)}${c.linked ? ` · ${esc(SERVICE[c.service] ?? '')}` : ''}</option>`).join('');
  evNote();
  $('#app').inert = true;
  $('#evSheet').hidden = false;
  $('#evName').focus();
}
function closeEv() {
  if ($('#evSheet').hidden) return;
  $('#evSheet').hidden = true;
  $('#app').inert = false;
  const back = editing && document.querySelector(`[data-evedit="${editing.id}"]`);
  editing = null;
  (back ?? $('#evNew')).focus();
}
async function saveEv(ev) {
  ev.preventDefault();
  const body = { calendarId: Number($('#evCal').value), day: $('#evDate').value, time: $('#evTime').value || null, name: $('#evName').value.trim(), place: $('#evPlace').value.trim() };
  const r = editing ? await api('PATCH', `/api/events/${editing.id}`, body) : await api('POST', '/api/events', body);
  if (r.status !== 200 && r.status !== 201) return toast(MSG[r.error] ?? 'That did not save. Try again.');
  const added = !editing;
  closeEv();
  CV.at = fromIso(r.event.day);
  hidden.delete(r.event.calendarId);
  saveHidden();
  await refresh();
  toast(`${added ? 'Added' : 'Saved'} “${r.event.name}”${added && r.event.day !== iso(today()) ? ` for ${fmt(CV.at, { weekday: 'short', day: 'numeric', month: 'short' })}` : ''}`);
}

function saveHidden() { localStorage.setItem('irori.calHidden', JSON.stringify([...hidden])); }
async function refresh() { await Promise.all([load(), loadNext()]); }
// Opening the calendar reloads it, so calendars linked or picked in Settings show straight away.
export function showCalendar() { if (profile.kind !== 'guest') refresh(); }

function onAgenda(e) {
  const mode = e.target.closest('[data-cv]')?.dataset.cv;
  if (mode) { CV.mode = mode; localStorage.setItem('irori.calview', mode); return load(); }
  const nav = e.target.closest('[data-cnav]');
  if (nav) {
    const k = Number(nav.dataset.cnav), a = CV.at;
    CV.at = !k ? today() : CV.mode === 'day' ? addDays(a, k) : CV.mode === 'week' ? addDays(a, 7 * k) : new Date(a.getFullYear(), a.getMonth() + k, 1);
    return load();
  }
  const day = e.target.closest('[data-cday]')?.dataset.cday;
  if (day && /^\d{4}-\d\d-\d\d$/.test(day)) { CV.mode = 'day'; CV.at = fromIso(day); load().then(() => $('#calTitle').focus({ preventScroll: true })); return; }
  const ed = e.target.closest('[data-evedit]');
  if (ed) return openEv(events.find((x) => x.id === Number(ed.dataset.evedit)));
  const del = e.target.closest('[data-evdel]');
  if (del) removeEv(Number(del.dataset.evdel));
}
async function removeEv(id) {
  const r = await api('DELETE', `/api/events/${id}`);
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  await refresh();
  toast(`Removed “${r.event.name}”`);
  $('#calTitle').focus({ preventScroll: true });
}

async function onAccts(e) {
  const show = e.target.closest('[data-show]');
  if (show) { const id = Number(show.dataset.show); if (hidden.has(id)) hidden.delete(id); else hidden.add(id); saveHidden(); render(); drawNext(); return; }
  const share = e.target.closest('[data-share]');
  if (!share) return;
  const on = share.getAttribute('aria-checked') !== 'true';
  const r = await api('PUT', `/api/calendars/${share.dataset.share}`, { shared: on });
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That did not work. Try again.');
  calendars = r.calendars;
  render();
  toast(on ? 'Shared with the household' : 'Private again');
}

export function startCalendar() {
  $('#agenda').addEventListener('click', onAgenda);
  $('#accts').addEventListener('click', onAccts);
  $('#evNew').addEventListener('click', () => openEv());
  $('#evCancel').addEventListener('click', closeEv);
  $('#evForm').addEventListener('submit', saveEv);
  $('#evCal').addEventListener('change', evNote);
  $('#nextPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]')?.dataset.pg); if (d) { nextPg += d; drawNext(); } });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeEv(); });
  // shortcut: Next up refetches every 5 minutes; edits on another screen show up within that.
  setInterval(loadNext, 5 * 60_000);
  setInterval(drawNext, 60_000);
}

// Whoever uses the screen decides which calendars it shows, so a profile change starts over.
export function calendarFor(next) {
  if (next.kind === profile.kind && next.id === profile.id && next.role === profile.role) return;
  profile = next;
  closeEv();
  nextPg = 0;
  if (profile.kind === 'guest') { calendars = []; events = []; nextList = []; drawNext(); render(); return; }
  refresh();
}
