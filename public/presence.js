import { $, api, esc, toast, drawPager, MESSAGES } from './ui.js';

/* Presence: the People card on Now, sharing where you are from your own menu, the kiosk switching to
   whoever just walked into its room, and the admin's links in Settings. The hub decides who sees rooms. */

let role = 'household', people = [], pg = 0, moves = [], mpg = 0, choices = null, onSwitched = () => {};
const initial = (name) => esc([...name.trim()][0]?.toUpperCase() ?? '?');
const hm = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

async function loadPeople() {
  const card = $('#peopleCard');
  const r = role === 'guest' ? null : await api('GET', '/api/people');
  if (!r || r.status !== 200 || !r.people.length) { card.hidden = true; return; }
  people = r.people;
  card.hidden = false;
  const home = people.filter((p) => p.home).length;
  $('#peopleN').textContent = `${home} home`;
  pg = Math.min(pg, Math.max(0, Math.ceil(people.length / 3) - 1));
  $('#peopleList').innerHTML = people.slice(pg * 3, pg * 3 + 3).map((p) => `<div class="ppl${p.home ? '' : ' away'}"><span class="av" aria-hidden="true">${initial(p.name)}</span><div>${esc(p.name)}<small>${p.home
    ? (r.rooms ? `${p.room ? esc(p.room) : 'Home'}${p.since ? ` · since ${esc(hm(p.since))}` : ''}` : 'Home') : 'Not home'}</small></div></div>`).join('');
  $('#peoplePager').hidden = people.length <= 3;
  drawPager($('#peoplePager'), { page: pg, size: 3, total: people.length }, 'people');
  if (r.rooms) loadMoves(); else $('#movesBox').hidden = true;
}

// Movement today, for admins and adults: the last 24 hours of room changes, kept on the hub for that long only.
const place = (room, home) => (room ? esc(room) : home ? 'home' : 'away');
const moveText = (m) => (!m.wasHome ? `Arrived home${m.to && m.to !== 'Home' ? `, ${esc(m.to)}` : ''}` : !m.home ? 'Left home'
  : `${m.from && m.from !== 'Home' ? esc(m.from) : 'Home'} to ${place(m.to, true)}`);
async function loadMoves() {
  const r = await api('GET', '/api/presence/moves');
  moves = r.status === 200 ? r.moves : [];
  $('#movesBox').hidden = !moves.length;
  mpg = Math.min(mpg, Math.max(0, Math.ceil(moves.length / 3) - 1));
  $('#movesList').innerHTML = moves.slice(mpg * 3, mpg * 3 + 3).map((m) => `<div class="ti"><span class="num">${esc(hm(m.at))}</span><div>${esc(m.name)} · ${moveText(m)}</div></div>`).join('');
  $('#movesPager').hidden = moves.length <= 3;
  drawPager($('#movesPager'), { page: mpg, size: 3, total: moves.length }, 'moves');
}

// The kiosk on Household asks the hub; only the hub can switch it, and only to someone who just walked in.
async function nearby() {
  if (role !== 'household') return;
  const r = await api('POST', '/api/profile/nearby', {});
  if (r.status === 200 && r.profile) { toast(`Hello, ${r.profile.name}`); onSwitched(); }
}

export function presenceFor(profile) { role = profile.role; loadPeople(); }

export function startPresence(live, switched) {
  onSwitched = switched;
  live.addEventListener('people', () => { if (document.hidden) return; loadPeople(); nearby(); });
  $('#movesPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg); if (d) { mpg += d; loadMoves(); } });
  $('#peoplePager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg); if (d) { pg += d; loadPeople(); } });
  $('#prWhere').addEventListener('click', async (e) => {
    const b = e.target.closest('#shareWhere');
    if (!b) return;
    const r = await api('PUT', '/api/presence/mine', { share: b.getAttribute('aria-checked') !== 'true' });
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
    toast(r.share ? 'Sharing where you are with the household.' : 'Stopped sharing where you are.');
    drawShare(r);
    loadPeople();
  });
}

/* Your own menu: share where you are, once an admin has linked you. */
function drawShare(r) {
  $('#prWhere').innerHTML = r?.linked ? `<h3>Where you are</h3><div class="r"><div class="txt">Share where I am<small>${r.share ? 'Adults see which room you’re in; others see only that you’re home.' : 'Off. You aren’t on the People card, and screens don’t switch to you.'}</small></div><button class="switch" type="button" role="switch" id="shareWhere" aria-checked="${r.share}" aria-label="Share where I am"></button></div>` : '';
}
export async function renderShare(profile) {
  if (profile.kind !== 'member') { $('#prWhere').innerHTML = ''; return; }
  const r = await api('GET', '/api/presence/mine');
  drawShare(r.status === 200 ? r : null);
}

/* Settings (admins): each member's links, and the kiosk's room. */
export async function loadPresenceChoices() {
  const r = await api('GET', '/api/presence/choices');
  if (r.status !== 200) return;
  choices = r;
  fillMember();
  fillKiosk();
}
const opts = (list, cur, none) => `<option value="">${none}</option>${list.map((x) => `<option value="${esc(x.id)}" ${x.id === cur ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}`;
let shownFor = null;
export function presenceHtml(id) { shownFor = id; queueMicrotask(fillMember); return '<div id="mWhere"></div>'; }
function fillMember() {
  const box = $('#mWhere');
  if (!box || !choices) return;
  const l = choices.links.find((x) => x.id === shownFor) ?? {};
  box.innerHTML = choices.persons.length || choices.roomSensors.length ? `<h3>Presence</h3>
   <p class="meta">From Home Assistant. They can switch sharing off from their own menu.</p>
   <label class="lbl" for="mPerson">Home Assistant person</label><select class="f" id="mPerson">${opts(choices.persons, l.person, 'Not linked')}</select>
   <label class="lbl" for="mRoomS">Room tracker (optional)</label><select class="f" id="mRoomS">${opts(choices.roomSensors, l.roomSensor, 'None')}</select>` : '';
}
export async function savePresence(id) {
  if (!$('#mPerson')) return true;
  const l = choices.links.find((x) => x.id === id) ?? {};
  const person = $('#mPerson').value || null, roomSensor = $('#mRoomS').value || null;
  if ((l.person ?? null) === person && (l.roomSensor ?? null) === roomSensor) return true;
  const r = await api('PUT', `/api/members/${id}/presence`, { person, roomSensor });
  if (r.status !== 200) { toast(MESSAGES[r.error] ?? 'That did not work. Try again.'); return false; }
  Object.assign(l, { person, roomSensor });
  if (!choices.links.includes(l)) choices.links.push({ id, person, roomSensor });
  return true;
}
function fillKiosk() {
  const box = $('#kioskRoom');
  if (!box || !choices) return;
  box.innerHTML = choices.areas.length ? `<h3>The kiosk</h3><label class="lbl" for="kArea">Room it’s in</label><select class="f" id="kArea">${opts(choices.areas, choices.kioskArea, 'Don’t switch by itself')}</select>
   <p class="meta">When one person who shares where they are walks into this room, the kiosk switches to them. It goes back to Household after two minutes without a touch, and never opens Settings.</p>` : '';
}
export function startPresenceSettings() {
  document.addEventListener('change', async (e) => {
    if (e.target.id !== 'kArea') return;
    const r = await api('PUT', '/api/presence/kiosk', { area: e.target.value || null });
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
    choices = { ...choices, ...r };
    toast(r.kioskArea ? 'The kiosk switches to whoever walks in.' : 'The kiosk stays on Household.');
  });
}
