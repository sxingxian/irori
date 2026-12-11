import { startWeather } from './weather.js';
import { startPeople, reloadMe } from './people.js';
import { startCalendar, calendarFor, showCalendar } from './calendar.js';
import { startTodos, todosFor, showTodos } from './todos.js';
import { startNotes, notesFor, showNotes } from './notes.js';
import { startNotices, noticesFor } from './notices.js';
import { startPush } from './push.js';
import { startAddDevice } from './adddevice.js';
import { startPresence, presenceFor } from './presence.js';
import { startDisplay, displayFor } from './display.js';
import { startLayout, layoutFor, showLayout } from './layout.js';
import { startHouse } from './house.js';
import { startUpkeep, upkeepFor, showUpkeep } from './upkeep.js';
import { startCameras, camerasFor, showCameras, hideCameras } from './cameras.js';
import { startAsk, askFor } from './ask.js';
import { startDevices, devicesFor, showDevices, openHealth, loadNeeds } from './devices.js';
import { $, api, pad, toast, wrongPin, MESSAGES, askNewPin, PASSKEY, getPasskey, passkeysWork, setPasskeysHere, showHomeName } from './ui.js';

const SETUP_PIN = '8888';

// Display choices live on this screen only.
const root = document.documentElement;
function applyDisplay() {
  const theme = localStorage.getItem('irori.theme') ?? 'auto';
  if (theme === 'auto') delete root.dataset.theme; else root.dataset.theme = theme;
  if (localStorage.getItem('irori.lite') === '1') root.dataset.lite = ''; else delete root.dataset.lite;
  for (const b of document.querySelectorAll('#theme [data-theme]')) b.setAttribute('aria-pressed', b.dataset.theme === theme);
  $('#lite').setAttribute('aria-checked', 'lite' in root.dataset);
}
applyDisplay();

async function signIn(passkey) {
  pad.open({ cancellable: false, passkey });
  for (;;) {
    const pin = await pad.ask('Enter PIN', 'Any admin’s or adult’s PIN signs this screen in.');
    let r;
    if (pin === PASSKEY) {
      const credential = await getPasskey();
      if (!credential) { pad.say('The passkey was not used. Try again, or use a PIN.', true); continue; }
      r = await api('POST', '/api/passkeys/signin', { credential });
      if (r.status === 401) { pad.say('That passkey is not known here. Use a PIN.', true); continue; }
    } else r = await api('POST', '/api/session', { pin });
    if (r.status === 200) return r.mustChangePin;
    if (r.error === 'locked') await pad.lock(r.retryAfter);
    else if (r.error === 'wrong_pin') pad.say(wrongPin(r), true);
    else pad.say('The hub did not answer. Check it is on, then try again.', true);
  }
}

// First run: the setup PIN is known, so only the new PIN is asked for and there is no way out.
async function setupPin(memberId) {
  pad.open({ cancellable: false });
  for (;;) {
    const next = await askNewPin('The setup PIN 8888 cannot stay. Use 4 to 8 digits that are hard to guess.');
    const r = await api('PUT', '/api/pin', { memberId, current: SETUP_PIN, next });
    if (r.status === 200) { pad.close(); return toast('PIN changed. Add your family in Settings, Members.'); }
    if (r.error === 'signed_out') return location.reload();
    if (r.error === 'locked') await pad.lock(r.retryAfter);
    else pad.say(MESSAGES[r.error] ?? 'That did not work. Try again.', true);
  }
}

// Children and guests never see Settings or cameras, and guests no calendar, lists or notes; the hub refuses them anyway.
const HIDE = { child: ['settings', 'cameras'], guest: ['settings', 'map', 'devices', 'cameras', 'calendar', 'todo', 'notes', 'upkeep'] };
const VIEWS = ['now', 'map', 'devices', 'cameras', 'calendar', 'todo', 'notes', 'upkeep', 'settings'];
let role = 'household';
function route() {
  let view = VIEWS.find((v) => location.hash === `#${v}`) ?? 'now';
  const hide = HIDE[role] ?? [];
  root.dataset.who = role;
  if (hide.includes(view)) { view = 'now'; history.replaceState(null, '', '#now'); }
  for (const a of document.querySelectorAll('.rail a')) {
    a.hidden = hide.includes(a.dataset.view);
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('on', v.id === `v-${view}`);
  if (view === 'map' && view !== shownView) showLayout();
  if (view === 'devices' && view !== shownView) showDevices();
  if (view === 'now' && shownView && view !== shownView) loadNeeds();
  if (view === 'calendar' && view !== shownView) showCalendar();
  if (view === 'todo' && view !== shownView) showTodos();
  if (view === 'notes' && view !== shownView) showNotes();
  if (view === 'upkeep' && view !== shownView) showUpkeep();
  if (view === 'cameras' && view !== shownView) showCameras();
  if (shownView === 'cameras' && view !== 'cameras') hideCameras();
  shownView = view;
}
let shownView = null;

let person = null;
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
function tick() {
  const now = new Date();
  $('#clock').textContent = timeFmt.format(now);
  $('#when').textContent = dateFmt.format(now);
  const h = now.getHours();
  $('#hello').textContent = role === 'guest' ? 'Welcome' : `Good ${h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'}${person ? `, ${person}` : ''}`;
  clearTimeout(tickTimer);
  tickTimer = setTimeout(tick, 60_000 - (now % 60_000));
}
let tickTimer;

$('#signOut').addEventListener('click', async () => { await api('DELETE', '/api/session'); location.reload(); });
$('#theme').addEventListener('click', (e) => { const t = e.target.closest('[data-theme]')?.dataset.theme; if (t) { localStorage.setItem('irori.theme', t); applyDisplay(); } });
$('#lite').addEventListener('click', () => { localStorage.setItem('irori.lite', 'lite' in root.dataset ? '0' : '1'); applyDisplay(); });
addEventListener('hashchange', route);
$('#hchip').addEventListener('click', openHealth);

let me = await api('GET', '/api/me');
if (me.homeName) showHomeName(me.homeName);
if (!me.signedIn) {
  await signIn(me.passkeysHere && passkeysWork());
  me = await api('GET', '/api/me');
}
$('#app').hidden = false;
if (me.mustChangePin) { await setupPin(me.setupMemberId); me = await api('GET', '/api/me'); }
else pad.close();

startCalendar();
startTodos();
startNotes();
const live = startNotices();
startDevices(live);
startPresence(live, reloadMe);
startDisplay(live);
startLayout(live);
startHouse(live);
startUpkeep(live);
startCameras(live);
startAsk();
startAddDevice();
startPush();
// Whenever the person using the screen changes, the greeting and the menu follow.
startPeople(me, (profile, members) => {
  role = profile.role;
  person = profile.kind === 'member' ? profile.name : null;
  route();
  calendarFor(profile);
  todosFor(profile, members);
  notesFor(profile);
  noticesFor(profile);
  devicesFor(profile);
  presenceFor(profile);
  displayFor();
  layoutFor(profile);
  upkeepFor(profile);
  camerasFor(profile);
  askFor(profile);
  tick();
});
startWeather({ api, toast });
