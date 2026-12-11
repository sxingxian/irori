// Who is using this screen, the admin gate on Settings, and Settings, Members.
// The hub decides every permission; this page only shows what the hub allows.
import { showLinks, closeLinkSheet, showAppKeys } from './links.js';
import { renderShare, presenceHtml, loadPresenceChoices, savePresence, startPresenceSettings } from './presence.js';
import { contactHtml, loadNotify, saveContact, startNotifySettings } from './notifyset.js';
import { loadAi, startAiSettings } from './aiset.js';
import { pushOff, pushOn, pushState } from './push.js';
import { showHa, startHaSettings } from './hasettings.js';
import { $, api, esc, pad, toast, wrongPin, MESSAGES, askPin, askNewPin, makePasskey, getPasskey, passkeysWork, setPasskeysHere, passkeysHere, drawPager, showHomeName } from './ui.js';

const ROLE = { admin: 'Admin', adult: 'Adult', child: 'Child' };
const ROLE_NOTE = {
  admin: 'Can change settings and manage members.',
  adult: 'Everything except settings.',
  child: 'No settings. Switches with a tap, no PIN.',
};
const IDLE_MS = 2 * 60_000;
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

let me, onChange, stab = 'members', selected = null;

const initial = (name) => esc([...name.trim()][0]?.toUpperCase() ?? '?');
const elevated = () => me.profile.kind !== 'household' || me.admin;

export const reloadMe = () => refresh();

async function refresh() {
  const r = await api('GET', '/api/me');
  if (!r.signedIn) return location.reload();
  me = r;
  setPasskeysHere(me.passkeysHere);
  render();
}

function render() {
  const p = me.profile;
  showHomeName(me.homeName);
  if (document.activeElement !== $('#homeName')) $('#homeName').value = me.homeName;
  $('#profAv').innerHTML = p.kind === 'member' ? initial(p.name) : p.kind === 'guest' ? 'G' : 'H';
  $('#profName').textContent = p.kind === 'member' ? p.name : p.kind === 'guest' ? 'Guest' : 'Household';
  onChange(p, me.members);
  renderSettings();
  if (!$('#profiles').hidden) renderProfiles();
}

/* ---------- Who's using this screen? */

function pinWord(m) {
  if (m.role === 'child') return 'Switches with a tap';
  return m.pin === 'set' ? (m.passkeys ? 'Asks for their PIN or passkey' : 'Asks for their PIN') : 'No PIN yet. An admin sets one in Settings';
}

function renderProfiles() {
  const cur = me.profile;
  const row = (key, face, name, note, current, disabled = false) =>
    `<button class="r pick" type="button" data-to="${key}" aria-current="${current}"${disabled ? ' disabled' : ''}><span class="av" aria-hidden="true">${face}</span><span class="txt">${esc(name)}<small>${esc(note)}</small></span></button>`;
  $('#prList').innerHTML = [
    row('household', 'H', 'Household', 'The shared view', cur.kind === 'household'),
    ...me.members.map((m) => row(m.id, initial(m.name), m.name, `${ROLE[m.role]} · ${pinWord(m)}`, cur.kind === 'member' && cur.id === m.id, m.role !== 'child' && m.pin !== 'set')),
    row('guest', 'G', 'Guest', 'The clock only', cur.kind === 'guest'),
  ].join('');
  // Only someone who could sign the screen back in may sign it out.
  const own = cur.kind === 'member' && cur.role !== 'child';
  $('#prPin').hidden = $('#signOut').hidden = !own;
  $('#prKey').hidden = !(own && passkeysHere && passkeysWork());
  const keys = own ? me.myPasskeys ?? [] : [];
  $('#prKeys').innerHTML = keys.length ? `<h3>Your passkeys</h3><div class="pps">${keys.map((k) =>
    `<div class="r"><div class="txt">Passkey added ${esc(dayFmt.format(k.createdAt))}<small>${k.lastUsed ? `Last used ${esc(dayFmt.format(k.lastUsed))}` : 'Not used yet'}</small></div><button class="pill" type="button" data-rmkey="${esc(k.id)}" aria-label="Remove this passkey">Remove</button></div>`).join('')}</div>` : '';
  renderPush();
  renderShare(me.profile);
}

/* ---------- Phone notifications on this device, from the person's own menu */

const PUSH_NOTE = {
  insecure: 'Phone notifications work on the hub’s Tailscale name (https), not on an IP address.',
  install: 'On iPhone and iPad, add irori to your Home Screen first (Share, Add to Home Screen), then turn this on from there.',
  unsupported: 'This browser can’t show phone notifications.',
  denied: 'Notifications are blocked for this site. Allow them in the browser’s settings, then come back.',
  error: 'The hub couldn’t answer. Try again.',
  off: 'Get your notices on this device, even when the app is closed.',
};
async function renderPush() {
  const box = $('#prPush');
  if (me.profile.kind !== 'member') { box.innerHTML = ''; return; }
  const s = await pushState();
  const act = s.state === 'on' ? '<button class="pill" type="button" data-push="off">Turn off</button>' : s.state === 'off' ? '<button class="pill" type="button" data-push="on">Turn on</button>' : '';
  box.innerHTML = `<h3>Phone notifications</h3><div class="r"><div class="txt">This device<small>${esc(s.state === 'on' ? `On, for ${s.for}. Quiet hours apply.` : PUSH_NOTE[s.state])}</small></div>${act}</div>`;
}
async function pushAction(act) {
  if (act === 'on') {
    const r = await pushOn().catch(() => ({ error: 'push_failed' }));
    if (r.error) toast(r.error === 'push_denied' ? 'Notifications weren’t allowed on this device.' : 'That did not work. Try again.');
    else toast('Phone notifications are on for this device.');
  } else {
    await pushOff().catch(() => {});
    toast('Phone notifications are off for this device.');
  }
  renderPush();
}

function openProfiles() {
  renderProfiles();
  $('#profiles').hidden = false;
  $('#profiles .sheet').focus();
}
const closeProfiles = () => { $('#profiles').hidden = true; $('#prof').focus(); };

async function switchTo(key) {
  const to = key === 'household' || key === 'guest' ? key : Number(key);
  const m = me.members.find((x) => x.id === to);
  closeProfiles();
  if (m && m.role !== 'child') {
    const r = await askPin(`${m.name}’s PIN`, '', (pin) => api('POST', '/api/profile', { to, pin }),
      (credential) => api('POST', '/api/passkeys/use', { credential, purpose: 'profile' }));
    if (!r) return;
    if (r.profile && r.profile.id !== m.id) toast(`That was ${r.profile.name}’s passkey, so the screen is theirs now.`);
  } else {
    const r = await api('POST', '/api/profile', { to });
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
  }
  if (location.hash === '#settings' && to === 'household') location.hash = '#now';
  await refresh();
}

async function changeOwnPin() {
  const p = me.profile;
  closeProfiles();
  pad.open({ cancellable: true });
  let current = await pad.ask(`${p.name}’s current PIN`);
  for (;;) {
    if (current === null) return pad.close();
    const next = await askNewPin('Use 4 to 8 digits that are hard to guess.');
    if (next === null) return pad.close();
    const r = await api('PUT', '/api/pin', { memberId: p.id, current, next });
    if (r.status === 200) { pad.close(); toast('PIN changed. Screens it signed in will ask again.'); return refresh(); }
    if (r.error === 'signed_out') return location.reload();
    if (r.error === 'wrong_pin') { pad.say(wrongPin(r), true); current = await pad.ask(`${p.name}’s current PIN`); }
    else if (r.error === 'locked') { await pad.lock(r.retryAfter); current = await pad.ask(`${p.name}’s current PIN`); }
    else pad.say(MESSAGES[r.error] ?? 'That did not work. Try again.', true);
  }
}

async function addPasskey() {
  const credential = await makePasskey();
  if (!credential) return;
  const r = await api('POST', '/api/passkeys/mine', { credential });
  if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
  me.myPasskeys = r.myPasskeys;
  renderProfiles();
  toast('Passkey added. Next time, use it instead of your PIN.');
}

/* ---------- back to Household after two minutes without a touch */

let lastTouch = Date.now(), lastPing = 0;
function touched() {
  lastTouch = Date.now();
  // Tell the hub now and then, so its own two-minute clock matches the screen's.
  if (elevated() && lastTouch - lastPing > 30_000) { lastPing = lastTouch; api('POST', '/api/touch'); }
}
async function idleCheck() {
  if (!elevated() || Date.now() - lastTouch < IDLE_MS || !$('#pin').hidden) return;
  await api('POST', '/api/profile', { to: 'household' });
  for (const id of ['#profiles', '#addSheet']) $(id).hidden = true;
  if (location.hash === '#settings') location.hash = '#now';
  await refresh();
}

/* ---------- Settings: the admin gate and the tabs */

function renderSettings() {
  $('#setLock').hidden = me.admin;
  $('#lockNote').textContent = me.outside
    ? 'You’re reaching the hub from outside the home, so Settings open with an admin’s passkey only. Add one from your name in the menu.'
    : 'Confirm it’s you with an admin’s PIN or passkey. Settings close again when the screen goes back to Household.';
  $('#setUnlock').textContent = me.outside ? 'Use a passkey' : 'Continue as admin';
  $('#setOpen').hidden = !me.admin;
  const adult = me.profile.kind === 'member' && me.profile.role === 'adult';
  $('#selfUnlock').hidden = !adult || me.admin;
  const selfMode = me.self && !me.admin;
  $('#setSelf').hidden = !selfMode;
  if (selfMode) {
    $('#setLock').hidden = true;
    $('#selfT').textContent = `${me.profile.name}’s accounts`;
    showLinks({ box: $('#selfLinks'), owner: me.profile.id, fixed: true, onRefused: refresh });
    showLinks({ box: $('#selfLists'), kind: 'lists', owner: me.profile.id, fixed: true, onRefused: refresh });
    showLinks({ box: $('#selfNotes'), kind: 'notes', owner: me.profile.id, fixed: true, onRefused: refresh });
  }
  if (!me.admin && !selfMode) closeLinkSheet();
  if (!me.admin) {
    // Nothing secret stays on the page once Settings close.
    $('#vaultTxt').innerHTML = 'Hidden<small>Showing it is written to the audit log.</small>';
    $('#vaultShow').hidden = false;
    return;
  }
  for (const b of document.querySelectorAll('#stabs [data-st]')) b.setAttribute('aria-pressed', b.dataset.st === stab);
  for (const p of document.querySelectorAll('#setOpen [data-panel]')) p.hidden = p.dataset.panel !== stab;
  renderMembers();
  if (stab === 'members' || stab === 'notif') loadNotify(refresh);
  if (stab === 'security') { loadAudit(); loadScreens(); }
  if (stab === 'ai') loadAi(refresh);
  if (stab === 'members' || stab === 'ints') loadPresenceChoices();
  if (stab === 'ints') { showAppKeys(); showHa(refresh); }
  if (stab === 'ints') showLinks({ box: $('#adminLinks'), owner: 'home', members: me.members, onRefused: (r) => r.error === 'admin_required' && refresh() });
  if (stab === 'ints') showLinks({ box: $('#adminLists'), kind: 'lists', owner: 'home', members: me.members, onRefused: (r) => r.error === 'admin_required' && refresh() });
  if (stab === 'ints') showLinks({ box: $('#adminNotes'), kind: 'notes', owner: 'home', members: me.members, onRefused: (r) => r.error === 'admin_required' && refresh() });
}

/* ---------- Settings, Security: signed-in screens and the kiosk */

const seenFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
function seen(t) {
  const min = Math.round((Date.now() - t) / 60_000);
  return min < 2 ? 'active now' : min < 60 ? `${min} min ago` : seenFmt.format(t);
}

const SCREENS_PAGE = 4;
let screenPg = 0, lastScreens = null;
function drawScreens(r) {
  if (r.status !== 200) return;
  lastScreens = r;
  const pages = Math.max(1, Math.ceil(r.screens.length / SCREENS_PAGE));
  screenPg = Math.min(screenPg, pages - 1);
  $('#screenList').innerHTML = r.screens.slice(screenPg * SCREENS_PAGE, (screenPg + 1) * SCREENS_PAGE).map((x) => {
    const here = x.id === r.current;
    const how = x.kind === 'kiosk' ? 'Paired as the kiosk' : x.how === 'passkey' ? `Passkey · ${x.signedBy}` : `PIN · ${x.signedBy}`;
    return `<div class="r"><div class="txt">${esc(x.label)}${here ? ' · this screen' : ''}<small>${esc(how)} · ${esc(seen(x.lastSeen))}</small></div>${here ? '' : `<button class="pill" type="button" data-so="${x.id}">Sign out</button>`}</div>`;
  }).join('');
  drawPager($('#screenPager'), { page: screenPg, size: SCREENS_PAGE, total: r.screens.length }, 'screens');
  $('#kioskSw').setAttribute('aria-checked', r.screens.some((x) => x.id === r.current && x.kind === 'kiosk'));
}
const loadScreens = async () => drawScreens(await adminCall('GET', '/api/screens'));

/* ---------- Settings, Security: the audit log, eight entries a page */

const whenFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
let auditPg = 0;

async function loadAudit() {
  const r = await adminCall('GET', `/api/audit?page=${auditPg}`);
  if (r.status !== 200) return;
  auditPg = r.page;
  $('#auditList').innerHTML = r.entries.length
    ? r.entries.map((e) => `<div class="r"><span class="tag num">${esc(whenFmt.format(e.at))}</span><div class="txt">${esc(e.who)}<small>${esc(e.what)}</small></div></div>`).join('')
    : '<p class="empty">Nothing yet.</p>';
  drawPager($('#auditPager'), r);
}

async function unlock() {
  if (me.outside) {
    if (!passkeysWork() || !me.passkeysHere) return toast(MESSAGES.passkey_required);
    const credential = await getPasskey();
    if (!credential) return toast('The passkey was not used. Try again.');
    const r = await api('POST', '/api/passkeys/use', { credential, purpose: 'admin' });
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That passkey is not known here.');
    return refresh();
  }
  const r = await askPin('An admin’s PIN', 'To open Settings.', (pin) => api('POST', '/api/admin', { pin }),
    (credential) => api('POST', '/api/passkeys/use', { credential, purpose: 'admin' }));
  if (r) await refresh();
}

// An adult opens their own linked accounts with their own PIN or passkey; no admin needed.
async function unlockSelf() {
  const r = await askPin(`${me.profile.name}’s PIN`, 'To open your own accounts.', (pin) => api('POST', '/api/self', { pin }),
    (credential) => api('POST', '/api/passkeys/use', { credential, purpose: 'self' }));
  if (r) await refresh();
}

// Any admin-only call that comes back refused means the hub closed Settings: show the gate again.
async function adminCall(method, path, body) {
  const r = await api(method, path, body);
  if (r.error === 'admin_required') { toast(MESSAGES.admin_required); await refresh(); }
  return r;
}

/* ---------- Settings, Members */

function pinStatus(m) {
  if (m.role === 'child') return 'Children switch with a tap';
  return m.pin === 'set' ? 'Set' : m.pin === 'setup' ? 'Still the setup PIN 8888' : 'Not set yet';
}

function renderMembers() {
  if (!me.members.some((m) => m.id === selected)) selected = me.members[0]?.id ?? null;
  $('#memList').innerHTML = me.members.map((m) =>
    `<button class="r pick" type="button" data-sm="${m.id}" aria-current="${m.id === selected}"><span class="av" aria-hidden="true">${initial(m.name)}</span><span class="txt">${esc(m.name)}<small>${ROLE[m.role]} · ${esc(pinStatus(m))}</small></span></button>`).join('');
  const m = me.members.find((x) => x.id === selected);
  if (!m) { $('#memDetail').innerHTML = ''; return; }
  const pinActs = m.role === 'child' ? ''
    : m.pin === 'set' ? '<button class="pill" type="button" data-m="clearPin">Clear PIN</button>'
    : '<button class="pill" type="button" data-m="setPin">Set PIN</button>';
  $('#memDetail').innerHTML = `
   <div class="mhead"><span class="av big" aria-hidden="true">${initial(m.name)}</span><h2>${esc(m.name)}</h2></div>
   <label class="lbl" for="mName">Name</label>
   <input class="f" id="mName" maxlength="24" autocomplete="off" value="${esc(m.name)}">
   <h3>Role</h3>
   <div class="tabs" role="group" aria-label="Role" id="mRole">${['adult', 'child', 'admin'].map((r) => `<button class="pill" type="button" data-role="${r}" aria-pressed="${r === m.role}">${ROLE[r]}</button>`).join('')}</div>
   <p class="meta" id="mRoleNote">${ROLE_NOTE[m.role]}</p>
   <h3>PIN</h3>
   <div class="r"><div class="txt">${esc(pinStatus(m))}<small>${m.role === 'child' ? 'No PIN needed.' : 'They type it themselves on this screen. Clearing it signs out the screens it signed in.'}</small></div>${pinActs ? `<div class="acts tight">${pinActs}</div>` : ''}</div>
   ${m.role === 'child' ? '' : `<h3>Passkeys</h3>
   <div class="r"><div class="txt">${m.passkeys ? `${m.passkeys} passkey${m.passkeys === 1 ? '' : 's'}` : 'None yet'}<small>${m.passkeys ? 'Lost a phone? Remove them all; it also signs out the screens they signed in.' : 'They add their own from their name in the menu, on the hub’s Tailscale name.'}</small></div>${m.passkeys ? '<div class="acts tight"><button class="pill" type="button" data-m="dropKeys">Remove all</button></div>' : ''}</div>`}
   ${contactHtml(m.id)}
   ${presenceHtml(m.id)}
   <div class="acts">
    <button class="pill solid" type="button" data-m="save">Save</button>
    ${m.role !== 'admin' ? `<button class="pill" type="button" data-m="remove">Remove ${esc(m.name)}</button>` : ''}
   </div>`;
}

async function memberAction(act) {
  const m = me.members.find((x) => x.id === selected);
  if (!m) return;
  let r;
  if (act === 'save') {
    const role = $('#mRole [aria-pressed=true]')?.dataset.role ?? m.role;
    if (role === 'child' && m.role !== 'child' && m.pin === 'set') toast(`${m.name}’s PIN will be cleared. Children switch with a tap.`);
    if (!await saveContact(m.id)) return;
    if (!await savePresence(m.id)) return;
    r = await adminCall('PATCH', `/api/members/${m.id}`, { name: $('#mName').value, role });
    if (r.status === 200) toast('Saved.');
  } else if (act === 'remove') {
    // A second press within a few seconds confirms, instead of a browser dialog that would block the kiosk.
    const btn = document.querySelector('[data-m=remove]');
    if (!btn.dataset.armed) {
      btn.dataset.armed = '1';
      btn.textContent = `Press again to remove ${m.name}`;
      setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = `Remove ${m.name}`; } }, 4000);
      return;
    }
    r = await adminCall('DELETE', `/api/members/${m.id}`);
    if (r.status === 200) toast(`${m.name} removed. Screens they signed in are signed out.`);
  } else if (act === 'dropKeys') {
    r = await adminCall('DELETE', `/api/members/${m.id}/passkeys`);
    if (r.status === 200) toast(`${m.name}’s passkeys removed.`);
  } else if (act === 'clearPin') {
    r = await adminCall('DELETE', `/api/members/${m.id}/pin`);
    if (r.status === 200) toast(`${m.name}’s PIN cleared.`);
  } else if (act === 'setPin') {
    pad.open({ cancellable: true });
    const next = await askNewPin(`Hand the screen to ${m.name}. They choose 4 to 8 digits that are hard to guess.`);
    pad.close();
    if (next === null) return;
    r = await adminCall('PUT', `/api/members/${m.id}/pin`, { next });
    if (r.status === 200) toast(`${m.name}’s PIN is set.`);
  }
  if (!r || r.error === 'admin_required') return;
  if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
  me.members = r.members;
  renderMembers();
}

/* ---------- Add a member */

function addRoleNote() {
  const role = $('#addRole [aria-pressed=true]').dataset.role;
  $('#addRoleNote').textContent = ROLE_NOTE[role];
}
function openAdd() {
  $('#addName').value = '';
  for (const b of document.querySelectorAll('#addRole [data-role]')) b.setAttribute('aria-pressed', b.dataset.role === 'adult');
  addRoleNote();
  $('#addSheet').hidden = false;
  $('#addName').focus();
}
const closeAdd = () => { $('#addSheet').hidden = true; $('#addMember').focus(); };

async function submitAdd(e) {
  e.preventDefault();
  const role = $('#addRole [aria-pressed=true]').dataset.role;
  const r = await adminCall('POST', '/api/members', { name: $('#addName').value, role });
  if (r.error === 'admin_required') return closeAdd();
  if (r.status !== 201) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
  me.members = r.members;
  selected = r.member.id;
  closeAdd();
  renderMembers();
  toast(role === 'child' ? `${r.member.name} added.` : `${r.member.name} added. Set their PIN so they can switch to themselves.`);
}

const pressIn = (group, e, key) => {
  const b = e.target.closest(`[data-${key}]`);
  if (!b) return null;
  for (const x of group.querySelectorAll(`[data-${key}]`)) x.setAttribute('aria-pressed', x === b);
  return b.dataset[key];
};

export function startPeople(first, changed) {
  me = first;
  setPasskeysHere(me.passkeysHere);
  onChange = changed;

  startPresenceSettings();
  $('#prof').addEventListener('click', openProfiles);
  $('#prClose').addEventListener('click', closeProfiles);
  $('#prList').addEventListener('click', (e) => { const k = e.target.closest('[data-to]')?.dataset.to; if (k) switchTo(k); });
  $('#prPin').addEventListener('click', changeOwnPin);
  $('#prPush').addEventListener('click', (e) => { const a = e.target.closest('[data-push]')?.dataset.push; if (a) pushAction(a); });
  $('#prKey').addEventListener('click', addPasskey);
  $('#prKeys').addEventListener('click', async (e) => {
    const id = e.target.closest('[data-rmkey]')?.dataset.rmkey;
    if (!id) return;
    const r = await api('DELETE', `/api/passkeys/mine/${encodeURIComponent(id)}`);
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
    me.myPasskeys = r.myPasskeys;
    renderProfiles();
    toast('Passkey removed. Also delete it from your phone or password manager.');
  });

  startNotifySettings();
  startAiSettings();
  startHaSettings();
  $('#setUnlock').addEventListener('click', unlock);
  $('#selfUnlock').addEventListener('click', unlockSelf);
  $('#selfDone').addEventListener('click', async () => { await api('DELETE', '/api/self'); location.hash = '#now'; await refresh(); });
  $('#stabs').addEventListener('click', (e) => { const t = pressIn($('#stabs'), e, 'st'); if (t) { stab = t; auditPg = 0; screenPg = 0; renderSettings(); } });
  $('#memList').addEventListener('click', (e) => { const id = e.target.closest('[data-sm]')?.dataset.sm; if (id) { selected = Number(id); renderMembers(); } });
  $('#memDetail').addEventListener('click', (e) => {
    const role = pressIn($('#memDetail'), e, 'role');
    if (role) { $('#mRoleNote').textContent = ROLE_NOTE[role]; return; }
    const act = e.target.closest('[data-m]')?.dataset.m;
    if (act) memberAction(act);
  });

  $('#auditPager').addEventListener('click', (e) => {
    const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg);
    if (d) { auditPg = Math.max(0, auditPg + d); loadAudit(); }
  });
  $('#screenPager').addEventListener('click', (e) => {
    const d = Number(e.target.closest('[data-pg]:not(:disabled)')?.dataset.pg);
    if (d) { screenPg = Math.max(0, screenPg + d); drawScreens(lastScreens); }
  });
  $('#screenList').addEventListener('click', async (e) => {
    const id = e.target.closest('[data-so]')?.dataset.so;
    if (!id) return;
    const r = await adminCall('DELETE', `/api/screens/${id}`);
    drawScreens(r);
    loadAudit();
    if (r.status === 200) toast('Signed out. That screen will ask for a PIN or passkey.');
  });
  $('#kioskSw').addEventListener('click', async () => {
    const on = $('#kioskSw').getAttribute('aria-checked') !== 'true';
    const r = await adminCall('PUT', '/api/screens/kiosk', { on });
    drawScreens(r);
    loadAudit();
    if (r.status === 200) toast(on ? 'This screen is now the kiosk.' : 'This screen is an ordinary screen again.');
  });
  let hideKey;
  $('#vaultShow').addEventListener('click', async () => {
    const r = await adminCall('POST', '/api/vault/recovery');
    if (r.status !== 200) return toast(r.error === 'vault_locked' ? 'The vault is locked: the key file is missing. Put the recovery key back on the hub.' : MESSAGES[r.error] ?? 'That did not work. Try again.');
    $('#vaultTxt').innerHTML = `<code class="rk">${esc(r.recoveryKey)}</code><small>Hidden again in one minute.</small>`;
    $('#vaultShow').hidden = true;
    loadAudit();
    clearTimeout(hideKey);
    hideKey = setTimeout(() => { $('#vaultTxt').innerHTML = 'Hidden<small>Showing it is written to the audit log.</small>'; $('#vaultShow').hidden = false; }, 60_000);
  });
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  $('#homeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#homeName').value.trim();
    if ([...graphemes.segment(name)].length > 6) return toast(MESSAGES.bad_home_name);
    const r = await adminCall('PUT', '/api/home', { name });
    if (r.status !== 200) return toast(MESSAGES[r.error] ?? 'That did not save. Try again.');
    me.homeName = r.homeName;
    render();
    toast(`Every screen now shows ${r.homeName}.`);
  });
  $('#addMember').addEventListener('click', openAdd);
  $('#addCancel').addEventListener('click', closeAdd);
  $('#addForm').addEventListener('submit', submitAdd);
  $('#addRole').addEventListener('click', (e) => { if (pressIn($('#addRole'), e, 'role')) addRoleNote(); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#profiles').hidden) closeProfiles();
    else if (!$('#addSheet').hidden) closeAdd();
  });
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, touched, { passive: true });
  setInterval(idleCheck, 5000);
  // The hub's clock can end a profile on its own (another screen cleared a PIN, a role changed).
  setInterval(() => { if (elevated()) refresh(); }, 30_000);

  render();
}
