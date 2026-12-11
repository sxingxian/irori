// Shared pieces every screen module uses: the hub call, the toast and the PIN sheet.
export const $ = (s) => document.querySelector(s);
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    return { status: 0, error: 'offline' };
  }
  const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}

let toastTimer;
export function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
}

// Whether the hub says this page's address can use passkeys (a name over HTTPS, never an IP).
export let passkeysHere = false;
export const setPasskeysHere = (v) => { passkeysHere = !!v; };

export const MESSAGES = {
  bad_pin: 'Use 4 to 8 digits.',
  weak_pin: 'That one is easy to guess. Avoid repeats like 1111 and runs like 1234.',
  signed_out: 'You were signed out. Enter your PIN.',
  bad_name: 'Use a name of 1 to 24 letters.',
  too_many: 'A home can have up to 20 members.',
  last_admin: 'The home needs at least one admin with a PIN.',
  is_admin: 'Make them an Adult first, then remove them.',
  self: 'You can’t remove yourself.',
  pin_exists: 'They already have a PIN. Clear it first.',
  no_pin: 'They need a PIN first. An admin can set one in Settings, Members.',
  bad_photo: 'That photo could not be used. Try a JPEG or a photo from your camera.',
  no_photo: 'Choose a photo first.',
  admin_required: 'Settings closed. Continue as admin again.',
  not_admin: 'That passkey belongs to someone who is not an admin.',
  passkeys_unavailable: 'Passkeys work on the hub’s Tailscale name, not on an IP address.',
  too_many_passkeys: 'Up to 10 passkeys each. Remove an old one first.',
  passkey_exists: 'That passkey is already added.',
  passkey_refused: 'The passkey did not check out. Try again.',
  bad_home_name: 'Use 1 to 6 characters.',
  passkey_required: 'From outside the home, Settings need an admin’s passkey. Add one from your name in the menu, at home or here.',
};

export const PASSKEY = Symbol('passkey');

/* ---------- passkeys: the browser's WebAuthn calls, with base64url on the wire */
const toBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
const toB64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const passkeysWork = () => !!window.PublicKeyCredential && window.isSecureContext;

// Asks the hub for a challenge, lets the person use their passkey, and returns the credential to send.
export async function getPasskey() {
  const o = await api('POST', '/api/passkeys/options');
  if (o.status !== 200) return null;
  try {
    const c = await navigator.credentials.get({ publicKey: { ...o, challenge: toBuf(o.challenge) } });
    const r = c.response;
    return { id: c.id, type: c.type, response: { clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature) } };
  } catch { return null; }
}

export async function makePasskey() {
  const o = await api('POST', '/api/passkeys/mine/options');
  if (o.status !== 200) { toast(MESSAGES[o.error] ?? 'That did not work. Try again.'); return null; }
  try {
    const c = await navigator.credentials.create({ publicKey: {
      ...o, challenge: toBuf(o.challenge), user: { ...o.user, id: toBuf(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((x) => ({ ...x, id: toBuf(x.id) })),
    } });
    return { id: c.id, type: c.type, response: { clientDataJSON: toB64(c.response.clientDataJSON), attestationObject: toB64(c.response.attestationObject) } };
  } catch { return null; }
}

// Runs a PIN prompt against the hub until it works, is cancelled, or the keypad pauses.
// send(pin) returns the hub's answer; resolves with it on success, or null when cancelled.
// withKey(credential), when given, offers "Use a passkey" and sends the passkey there instead.
export async function askPin(title, note, send, withKey) {
  pad.open({ cancellable: true, passkey: !!withKey && passkeysWork() && passkeysHere });
  for (;;) {
    const pin = await pad.ask(title, note);
    if (pin === null) { pad.close(); return null; }
    let r;
    if (pin === PASSKEY) {
      const cred = await getPasskey();
      if (!cred) { pad.say('The passkey was not used. Try again, or use the PIN.', true); continue; }
      r = await withKey(cred);
      if (r.status === 401) { pad.say('That passkey is not known here. Use the PIN.', true); continue; }
    } else r = await send(pin);
    if (r.status >= 200 && r.status < 300) { pad.close(); return r; }
    if (r.error === 'locked') await pad.lock(r.retryAfter);
    else if (r.error === 'wrong_pin') pad.say(wrongPin(r), true);
    else { pad.close(); toast(MESSAGES[r.error] ?? 'That did not work. Try again.'); return null; }
  }
}

// Asks for a new PIN twice. Resolves with it, or null when cancelled.
export async function askNewPin(note) {
  for (;;) {
    const next = await pad.ask('Choose a new PIN', note);
    if (next === null) return null;
    const again = await pad.ask('Enter it again', 'To make sure it is right.');
    if (again === null) return null;
    if (again === next) return next;
    pad.say('Those did not match. Choose it again.', true);
  }
}

export const wrongPin = (r) => `Wrong PIN. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left before a short pause.`;

// The PIN sheet. read() resolves with the digits on Done, or null on Cancel.
export const pad = (() => {
  const sheet = $('#pin'), dots = $('#dots'), msg = $('#pinMsg');
  let digits = '', resolve = null, lockTimer = null;

  const draw = () => { dots.replaceChildren(...Array.from({ length: Math.max(4, digits.length) }, (_, i) => Object.assign(document.createElement('i'), { className: i < digits.length ? 'f' : '' }))); };
  const locked = () => lockTimer !== null;

  function press(k) {
    if (!resolve || locked()) return;
    if (k === 'del') digits = digits.slice(0, -1);
    else if (k === 'ok') { if (digits.length < 4) return say('Use 4 to 8 digits.', true); const d = digits; digits = ''; draw(); const r = resolve; resolve = null; return r(d); }
    else if (digits.length < 8) { digits += k; if (msg.classList.contains('bad')) say(''); }
    draw();
  }

  function say(text, bad = false) {
    msg.textContent = text;
    msg.classList.toggle('bad', bad);
    if (bad) { sheet.classList.remove('bad-shake'); void sheet.offsetWidth; sheet.classList.add('bad-shake'); }
  }

  $('#keys').addEventListener('click', (e) => { const k = e.target.closest('[data-k]')?.dataset.k; if (k) press(k); });
  document.addEventListener('keydown', (e) => {
    if (sheet.hidden || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('del');
    else if (e.key === 'Enter') { e.preventDefault(); press('ok'); }
    else if (e.key === 'Escape' && !$('#pinCancel').hidden) $('#pinCancel').click();
  });
  $('#pinCancel').addEventListener('click', () => { const r = resolve; resolve = null; digits = ''; r?.(null); });
  $('#pinKey').addEventListener('click', () => { const r = resolve; resolve = null; digits = ''; r?.(PASSKEY); });

  return {
    // passkey: show "Use a passkey"; pressing it resolves ask() with PASSKEY instead of digits.
    open({ cancellable, passkey = false }) {
      $('#pinCancel').hidden = !cancellable;
      $('#pinKey').hidden = !passkey;
      $('#app').inert = true;
      sheet.hidden = false;
      digits = ''; say(''); draw();
      sheet.querySelector('.sheet').focus();
    },
    ask(title, note = '') { $('#pinTitle').textContent = title; $('#pinNote').textContent = note; return new Promise((r) => { resolve = r; }); },
    say,
    async lock(seconds) {
      const keys = [...document.querySelectorAll('#keys button')];
      keys.forEach((b) => { b.disabled = true; });
      for (let s = seconds; s > 0; s--) {
        say(`Too many tries. Try again in ${s} s.`, s === seconds);
        await new Promise((r) => { lockTimer = setTimeout(r, 1000); });
      }
      lockTimer = null;
      keys.forEach((b) => { b.disabled = false; });
      say('');
    },
    close() { sheet.hidden = true; $('#app').inert = false; resolve = null; },
  };
})();


// The one pager, as in the mockup: newer and older arrows around "1–8 of 23".
const CHEV = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d < 0 ? 'M14.5 6l-6 6 6 6' : 'M9.5 6l6 6-6 6'}"/></svg>`;
export function drawPager(nav, { page, size, total }, what = 'entries') {
  const from = total ? page * size + 1 : 0, to = Math.min(total, (page + 1) * size);
  nav.innerHTML = `<button class="pill ib" type="button" data-pg="-1" ${page > 0 ? '' : 'disabled'} aria-label="Newer ${what}">${CHEV(-1)}</button>`
    + `<span class="num" aria-live="polite">${total ? (from === to ? `${to}` : `${from}–${to}`) : 0} of ${total}</span>`
    + `<button class="pill ib" type="button" data-pg="1" ${to < total ? '' : 'disabled'} aria-label="Older ${what}">${CHEV(1)}</button>`;
}

// The home's name, shown at the top of every screen and in the window title.
export function showHomeName(name) {
  for (const el of document.querySelectorAll('[data-home]')) el.textContent = name;
  document.title = name;
}

// A picture becomes a plain JPEG no bigger than 2560 px on its longest side, drawn fresh on a canvas, as base64.
// The hub checks it again and strips what's left. Null (after saying why) when it can't be used.
export async function photoData(file, longest = 2560, max = 2 * 1024 * 1024) {
  let img;
  try { img = await createImageBitmap(file); } catch { toast('That file isn’t a picture this screen can open.'); return null; }
  const k = Math.min(1, longest / Math.max(img.width, img.height));
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); // transparent plans turn white, not black
  g.drawImage(img, 0, 0, c.width, c.height);
  img.close();
  for (const q of [0.85, 0.72, 0.6, 0.45]) {
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', q));
    if (blob && blob.size <= max) return new Promise((ok) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = () => ok(null); fr.readAsDataURL(blob); });
  }
  toast('That photo is too large to use.');
  return null;
}
