import { $, api, esc, toast, askPin, drawPager, MESSAGES } from './ui.js';

/* The Devices screen: Home Assistant's devices by room, as tiles, and for admins and adults its Sensors
   and Health tabs. Also the Needs you card on Now. The hub sends only what this person may see and
   decides every action; this screen draws and says what was tapped. */

const MSG = {
  ...MESSAGES,
  not_found: 'That device isn’t here any more. It may have been removed in Home Assistant.',
  not_allowed: 'You can’t change that from this profile.',
  bad_value: 'That’s outside what this device allows.',
  ha_down: 'Home Assistant isn’t connected, so nothing changed.',
  ha_timeout: 'Home Assistant didn’t answer in time. Check the device, then try again.',
  ha_refused: 'Home Assistant refused that. The device may be offline.',
};
const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const ICON = {
  light: svg('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>'),
  switch: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
  fan: svg('<circle cx="12" cy="12" r="2"/><path d="M12 10c0-4 1-7 4-7s3 4-2 7M14 12c4 0 7 1 7 4s-4 3-7-2M12 14c0 4-1 7-4 7s-3-4 2-7M10 12c-4 0-7-1-7-4s4-3 7 2"/>'),
  media_player: svg('<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>'),
  cover: svg('<path d="M4 4h16M5 4v14M19 4v14M5 8h14M5 12h14M5 16h14"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  climate: svg('<path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/>'),
};
const WORD = {
  on: 'On', off: 'Off', open: 'Open', closed: 'Closed', opening: 'Opening', closing: 'Closing', locked: 'Locked', unlocked: 'Unlocked',
  locking: 'Locking', unlocking: 'Unlocking', jammed: 'Jammed', playing: 'Playing', paused: 'Paused', idle: 'Idle', standby: 'Standby',
  cool: 'Cooling', heat: 'Heating', heat_cool: 'Heat and cool', auto: 'Auto', dry: 'Drying', fan_only: 'Fan', unknown: 'Unknown',
};
const word = (s) => (Object.hasOwn(WORD, s) ? WORD[s] : s);

let devices = [], health = 'ok', shown = false, role = 'household', tab = 'devices';
let sensors = [], haInfo = null, sensPg = 0, moreFine = false, needs = [], needsPg = 0;
const SENS_PAGE = 12;
const sees = () => ['admin', 'adult'].includes(role); // Sensors and Health tabs
const hm = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const when = (t) => (Date.now() - t < 864e5 ? hm(t) : new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));

// What a tap asks for, from what the tile shows now.
function tapFor(d) {
  if (d.kind === 'lock') return d.state === 'locked' ? 'unlock' : 'lock';
  if (d.kind === 'cover') return ['opening', 'closing'].includes(d.state) ? 'stop' : d.state === 'open' ? 'close' : 'open';
  if (d.kind === 'media_player') return ['playing', 'paused'].includes(d.state) ? 'play_pause' : ['off', 'standby'].includes(d.state) ? 'on' : 'off';
  return d.state === 'off' ? 'on' : 'off';
}
const isOn = (d) => (d.kind === 'cover' ? d.state === 'open' : d.kind === 'media_player' ? d.state === 'playing' : d.kind !== 'lock' && d.state !== 'off');
const alerting = (d) => d.kind === 'lock' && d.state !== 'locked';
function status(d) {
  if (d.level !== undefined && d.state === 'on') return `On · ${d.level}%`;
  if (d.kind === 'media_player' && d.playing && d.state === 'playing') return d.playing;
  return word(d.state);
}

function tileHtml(d) {
  const temp = d.kind === 'climate' && d.state !== 'off' && d.target !== null;
  return `<div class="tile${isOn(d) ? ' on' : ''}${alerting(d) ? ' alert' : ''}" data-id="${esc(d.id)}">
    <button class="tap" type="button" aria-pressed="${isOn(d)}" aria-label="${esc(`${d.name}, ${status(d)}`)}"></button>${ICON[d.kind] ?? ''}
    <div><div class="nm">${esc(d.name)}</div>${temp
      ? `<div class="tmp"><b>${esc(d.target)}°</b><button type="button" data-step="-1" aria-label="Cooler">−</button><button type="button" data-step="1" aria-label="Warmer">+</button></div>`
      : `<div class="st">${esc(status(d))}</div>`}</div></div>`;
}

function render() {
  if (!shown) return;
  if (!sees()) tab = 'devices';
  $('#dtabs').hidden = !sees();
  $('#addDev').hidden = role !== 'admin';
  for (const b of $('#dtabs').querySelectorAll('[data-dt]')) b.setAttribute('aria-pressed', b.dataset.dt === tab);
  $('#rooms').hidden = tab !== 'devices'; $('#sensList').hidden = tab !== 'sensors'; $('#healthList').hidden = tab !== 'health';
  if (tab === 'sensors') return drawSensors();
  if (tab === 'health') return drawHealth();
  const lights = devices.filter((d) => d.kind === 'light');
  $('#allOff').hidden = !lights.some((d) => d.state === 'on');
  if (health === 'off' || (!devices.length && health !== 'ok')) {
    $('#devSub').textContent = '';
    $('#rooms').innerHTML = `<p class="mute">${health === 'off'
      ? (role === 'admin' ? 'Link Home Assistant in Settings, Integrations, and its devices appear here.' : 'An admin can link Home Assistant in Settings, Integrations. Its devices then appear here.')
      : 'Home Assistant isn’t connected right now. Devices come back when it is.'}</p>`;
    return;
  }
  const on = lights.filter((d) => d.state === 'on').length;
  $('#devSub').textContent = `${on ? `${on} light${on === 1 ? '' : 's'} on` : 'All lights off'}. Tap a tile to switch it.`;
  const rooms = new Map();
  for (const d of devices) { const k = d.room ?? 'Other'; if (!rooms.has(k)) rooms.set(k, []); rooms.get(k).push(d); }
  $('#rooms').innerHTML = devices.length
    ? [...rooms].map(([name, ds]) => `<div class="room"><h2>${esc(name)}</h2><div class="tiles">${ds.map(tileHtml).join('')}</div></div>`).join('')
    : '<p class="mute">No devices here yet.</p>';
}

const byRoom = (rows, draw) => {
  const rooms = new Map();
  for (const x of rows) { const k = x.room ?? 'Other'; if (!rooms.has(k)) rooms.set(k, []); rooms.get(k).push(x); }
  return [...rooms].map(([name, xs]) => `<div class="room"><h2>${esc(name)}</h2><div class="srows">${xs.map(draw).join('')}</div></div>`).join('');
};
const battery = (x) => (x.battery === null ? '' : x.battery === 'low' ? '<span class="tag bad">Battery low</span>'
  : `<span class="tag num${x.battery < 20 ? ' bad' : ''}">${x.battery < 20 ? 'Battery ' : ''}${esc(x.battery)}%</span>`);
const sensorRow = (x) => `<div class="r${x.off ? ' bad' : ''}"><div class="txt">${esc(x.name)}<small>${esc(x.off ? 'Offline' : x.reading)}${x.moved ? ` · changed ${esc(when(x.moved))}` : ''}</small></div>${battery(x)}</div>`;

function drawSensors() {
  $('#devSub').textContent = sensors.length ? `${sensors.length} sensor${sensors.length === 1 ? '' : 's'} from Home Assistant.` : '';
  const pages = Math.max(1, Math.ceil(sensors.length / SENS_PAGE));
  sensPg = Math.min(sensPg, pages - 1);
  $('#sensList').innerHTML = sensors.length
    ? `${byRoom(sensors.slice(sensPg * SENS_PAGE, (sensPg + 1) * SENS_PAGE), sensorRow)}<nav class="pager" id="sensPager" aria-label="Sensor pages"${sensors.length <= SENS_PAGE ? ' hidden' : ''}></nav>`
    : `<p class="mute">${health === 'off' ? 'Link Home Assistant in Settings, Integrations, and its sensors appear here.' : 'No sensors here yet.'}</p>`;
  if (sensors.length) drawPager($('#sensPager'), { page: sensPg, size: SENS_PAGE, total: sensors.length }, 'sensors');
}

function drawHealth() {
  $('#devSub').textContent = 'How Home Assistant and the sensors are doing right now.';
  const bad = sensors.filter((x) => x.needs), fine = sensors.filter((x) => !x.needs);
  const ha = !haInfo || haInfo.health === 'off' ? ['Not linked', 'An admin can link it in Settings, Integrations.', false]
    : haInfo.health === 'down' ? ['Not connected', 'The hub keeps trying. Admins are told when it stays down.', true]
    : ['Connected', haInfo.version ? `Version ${haInfo.version}` : '', false];
  const why = (x) => (x.off ? 'Offline. Check its power, batteries and that it’s in range.' : 'Battery low. Replace it soon.');
  $('#healthList').innerHTML = `<h2>Home Assistant</h2><div class="r${ha[2] ? ' bad' : ''}"><div class="txt">${ha[0]}<small>${esc(ha[1])}</small></div>${ha[2] ? '<span class="tag bad">Needs you</span>' : ''}</div>`
    + (sensors.length ? `<h2 class="hsub">Sensors</h2><p class="meta">${fine.length} of ${sensors.length} fine${bad.length ? `, ${bad.length} need${bad.length === 1 ? 's' : ''} you` : ''}.</p>
    <div class="srows">${bad.map((x) => `<div class="r bad"><div class="txt">${esc(x.name)}${x.room ? ` · ${esc(x.room)}` : ''}<small>${why(x)}</small></div><span class="tag bad">Needs you</span></div>`).join('')}
    ${fine.slice(0, moreFine ? fine.length : 3).map(sensorRow).join('')}</div>
    ${fine.length > 3 ? `<div class="acts"><button class="pill" type="button" id="moreFine" aria-expanded="${moreFine}">${moreFine ? 'Show fewer' : `Show ${fine.length - 3} more`}</button></div>` : ''}` : '');
}

async function load() {
  if (!sees()) tab = 'devices';
  if (shown && tab !== 'devices') {
    const r = await api('GET', '/api/sensors');
    if (r.status === 200) { sensors = r.sensors; haInfo = r.ha; health = r.ha.health; }
    return render();
  }
  const r = await api('GET', '/api/devices');
  if (r.status !== 200) { devices = []; health = 'off'; return render(); }
  devices = r.devices; health = r.ha;
  render();
}

async function act(d, what, value) {
  const send = (pin) => api('POST', `/api/devices/${encodeURIComponent(d.id)}`, { do: what, value, pin });
  const needsPin = what === 'unlock' || (what === 'open' && d.bigDoor);
  const r = needsPin
    ? await askPin(what === 'unlock' ? `Unlock ${d.name}` : `Open ${d.name}`, 'Your PIN, to be sure it’s you.', send)
    : await send();
  if (!r) return;
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
  if (needsPin) toast(`${d.name}: ${what === 'unlock' ? 'unlocking' : 'opening'}`);
  load(); // Home Assistant's own change also arrives on the live stream
}

/* Needs you, on Now: for admins, adults and the Household screen. Lock and Close show only where the
   person may use them; the hub checks again. */
export async function loadNeeds() {
  const card = $('#needsCard');
  if (!['admin', 'adult', 'household'].includes(role)) { card.hidden = true; return; }
  const r = await api('GET', '/api/needs');
  if (r.status !== 200 || !r.watching) { card.hidden = true; return; }
  needs = r.needs;
  card.hidden = false;
  const pages = Math.max(1, Math.ceil(needs.length / 3));
  needsPg = Math.min(needsPg, pages - 1);
  $('#needsN').textContent = needs.length ? `${needs.length} thing${needs.length === 1 ? '' : 's'}` : 'All clear';
  $('#needsList').innerHTML = needs.slice(needsPg * 3, needsPg * 3 + 3).map((n) => (n.what === 'upkeep' ? upkeepNeed(n) : `<div class="ev${n.what === 'safety' ? ' bad' : ''}"><span class="t">${esc(when(n.since))}</span><div>${esc(n.title)}${n.room ? `<small>${esc(n.room)}</small>` : ''}${n.act
    ? `<div class="acts"><button class="pill" type="button" data-need="${esc(n.id)}" data-act="${n.act}">${n.act === 'lock' ? 'Lock' : 'Close'}</button></div>` : ''}</div></div>`)).join('');
  $('#needsPager').hidden = needs.length <= 3;
  drawPager($('#needsPager'), { page: needsPg, size: 3, total: needs.length }, 'items');
}
// Upkeep due within a week, or late. Done shows only where the person may use it, on items that repeat.
function upkeepNeed(n) {
  const due = n.left < 0 ? `${-n.left} day${n.left === -1 ? '' : 's'} late` : n.left === 0 ? 'Due today' : `Due in ${n.left} day${n.left === 1 ? '' : 's'}`;
  return `<div class="ev${n.left < 0 ? ' bad' : ''}"><span class="t">Upkeep</span><div><a href="#upkeep">${esc(n.title)}</a><small>${[due, n.room && esc(n.room)].filter(Boolean).join(' · ')}</small>${n.act
    ? `<div class="acts"><button class="pill" type="button" data-updone="${esc(n.id.slice(7))}">Mark as done</button></div>` : ''}</div></div>`;
}

export function devicesFor(profile) {
  role = profile.role;
  if (shown) load();
  loadNeeds();
}
// The health chip opens Health for those who can see it.
export function openHealth() {
  if (!sees()) return;
  tab = 'health';
  if (location.hash === '#devices') load(); else location.hash = '#devices';
}
export function showDevices() { shown = true; load(); }

export function startDevices(live) {
  live.addEventListener('upkeep', () => { if (!document.hidden && $('#v-now').classList.contains('on')) loadNeeds(); });
  live.addEventListener('devices', () => { if (document.hidden) return; if (shown) load(); if (!$('#v-now').classList.contains('on')) return; loadNeeds(); });
  $('#dtabs').addEventListener('click', (e) => { const t = e.target.closest('[data-dt]')?.dataset.dt; if (t && t !== tab) { tab = t; sensPg = 0; load(); } });
  $('#sensList').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg); if (d) { sensPg += d; drawSensors(); } });
  $('#healthList').addEventListener('click', (e) => { if (e.target.closest('#moreFine')) { moreFine = !moreFine; drawHealth(); } });
  $('#needsPager').addEventListener('click', (e) => { const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg); if (d) { needsPg += d; loadNeeds(); } });
  $('#needsList').addEventListener('click', async (e) => {
    const u = e.target.closest('[data-updone]');
    if (u) {
      u.disabled = true;
      const r = await api('PUT', `/api/upkeep/${Number(u.dataset.updone)}/done`, {});
      if (r.status !== 200) { u.disabled = false; return toast(MSG[r.error] ?? 'That didn’t work. Try again.'); }
      return toast(`${r.name}: done. Next due ${new Date(`${r.due}T00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}.`);
    }
    const b = e.target.closest('[data-need]');
    if (!b) return;
    b.disabled = true;
    const r = await api('POST', `/api/devices/${encodeURIComponent(b.dataset.need)}`, { do: b.dataset.act });
    if (r.status !== 200) { b.disabled = false; return toast(MSG[r.error] ?? 'That didn’t work. Try again.'); }
    toast(b.dataset.act === 'lock' ? 'Locking' : 'Closing');
  });
  addEventListener('hashchange', () => { if (location.hash !== '#devices') shown = false; });
  $('#allOff').addEventListener('click', async () => {
    const r = await api('POST', '/api/devices/lights-off', {});
    if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
    toast('All lights off');
    load();
  });
  $('#rooms').addEventListener('click', (e) => {
    const d = devices.find((x) => x.id === e.target.closest('.tile')?.dataset.id);
    if (!d) return;
    const step = Number(e.target.closest('[data-step]')?.dataset.step);
    if (step) return act(d, 'temp', Math.min(d.max, Math.max(d.min, d.target + step * d.step)));
    if (e.target.closest('.tap')) act(d, tapFor(d));
  });
}
