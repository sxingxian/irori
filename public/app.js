import { startWeather } from './weather.js';

const $ = (s) => document.querySelector(s);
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

async function api(method, path, body) {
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
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
}

const MESSAGES = {
  bad_pin: 'Use 4 to 8 digits.',
  weak_pin: 'That one is easy to guess. Avoid repeats like 1111 and runs like 1234.',
  signed_out: 'You were signed out. Enter your PIN.',
};
const wrongPin = (r) => `Wrong PIN. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left before a short pause.`;

// The PIN sheet. read() resolves with the digits on Done, or null on Cancel.
const pad = (() => {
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

  return {
    open({ cancellable }) {
      $('#pinCancel').hidden = !cancellable;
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

async function signIn() {
  pad.open({ cancellable: false });
  for (;;) {
    const r = await api('POST', '/api/session', { pin: await pad.ask('Enter PIN') });
    if (r.status === 200) return r.mustChangePin;
    if (r.error === 'locked') await pad.lock(r.retryAfter);
    else if (r.error === 'wrong_pin') pad.say(wrongPin(r), true);
    else pad.say('The hub did not answer. Check it is on, then try again.', true);
  }
}

// forced: first run, the setup PIN is known, so only the new PIN is asked for and there is no way out.
async function changePin(forced) {
  pad.open({ cancellable: !forced });
  let current = forced ? SETUP_PIN : null;
  for (;;) {
    current ??= await pad.ask('Enter your current PIN');
    if (current === null) return pad.close();
    const next = await pad.ask('Choose a new PIN', forced ? 'The setup PIN 8888 cannot stay. Use 4 to 8 digits that are hard to guess.' : 'Use 4 to 8 digits.');
    if (next === null) return pad.close();
    const again = await pad.ask('Enter it again', 'To make sure it is right.');
    if (again === null) return pad.close();
    if (again !== next) { pad.say('Those did not match. Choose it again.', true); continue; }
    const r = await api('PUT', '/api/pin', { current, next });
    if (r.status === 200) { pad.close(); return toast('PIN changed. Other screens will ask for it.'); }
    if (r.error === 'signed_out') return location.reload();
    if (r.error === 'wrong_pin') { current = null; pad.say(wrongPin(r), true); }
    else if (r.error === 'locked') { current = forced ? current : null; await pad.lock(r.retryAfter); }
    else pad.say(MESSAGES[r.error] ?? 'That did not work. Try again.', true);
  }
}

function route() {
  const view = location.hash === '#settings' ? 'settings' : 'now';
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('on', v.id === `v-${view}`);
  for (const a of document.querySelectorAll('.rail a')) {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
function tick() {
  const now = new Date();
  $('#clock').textContent = timeFmt.format(now);
  $('#when').textContent = dateFmt.format(now);
  const h = now.getHours();
  $('#hello').textContent = `Good ${h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening'}`;
  setTimeout(tick, 60_000 - (now % 60_000));
}

$('#changePin').addEventListener('click', () => changePin(false));
$('#signOut').addEventListener('click', async () => { await api('DELETE', '/api/session'); location.reload(); });
$('#theme').addEventListener('click', (e) => { const t = e.target.closest('[data-theme]')?.dataset.theme; if (t) { localStorage.setItem('irori.theme', t); applyDisplay(); } });
$('#lite').addEventListener('click', () => { localStorage.setItem('irori.lite', 'lite' in root.dataset ? '0' : '1'); applyDisplay(); });
addEventListener('hashchange', route);

const me = await api('GET', '/api/me');
const mustChange = me.signedIn ? me.mustChangePin : await signIn();
$('#app').hidden = false;
route();
tick();
if (mustChange) await changePin(true);
else pad.close();
startWeather({ api, toast });
