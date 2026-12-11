import { $, api, toast, MESSAGES, photoData } from './ui.js';

/* Backgrounds: the household default (Settings, Display) and each member's own (their menu).
   The hub says what this screen shows for whoever is using it; this file only paints it. */

const GRADS = [['ember', 'Ember'], ['dusk', 'Dusk'], ['sea', 'Sea'], ['forest', 'Forest'], ['mono', 'Mono']];
const HOUSE_BGS = [['house', 'Live 3D house', 'The house turns slowly behind every screen.'], ['still', '3D house, still', 'The same house, holding still. Uses less power.'], ['plain', 'Plain', 'Graphite only. The house still shows on the Map.'], ['gradient', 'Moving gradient', 'Soft colour drifting slowly. Pauses in Lite mode.'], ['photo', 'Your photo', 'A picture of your own, dimmed so text stays readable.']];
const OWN_BGS = [['home', 'Household'], ['house', 'House'], ['plain', 'Plain'], ['gradient', 'Gradient']];
const root = document.documentElement;
let d = null;

const failed = (r) => toast(MESSAGES[r.error] ?? 'That did not work. Try again.');
const swatches = (cur, attr) => `<div class="gsws" role="group" aria-label="Gradient colours">${GRADS.map(([k, n]) =>
  `<button class="gsw gp-${k}" type="button" ${attr}="${k}" aria-pressed="${k === cur}"><i aria-hidden="true"></i>${n}</button>`).join('')}</div>`;

function paint() {
  root.dataset.bg = d.bg;
  root.dataset.grad = d.grad;
  if (d.photo) root.style.setProperty('--photo', `url("/api/display/photo?v=${Number(d.photo)}")`);
  else root.style.removeProperty('--photo');
}

// Your own, in your menu. Only changes the screens while you're using them.
function drawOwn() {
  const box = $('#prBg');
  if (!d?.mine) { box.innerHTML = ''; return; }
  box.innerHTML = `<h3>Your background</h3><div class="tabs" role="group" aria-label="Your background">${OWN_BGS.map(([k, n]) =>
    `<button class="pill" type="button" data-mybg="${k}" aria-pressed="${d.mine.bg === k}">${n}</button>`).join('')}</div>
    ${d.mine.bg === 'gradient' ? swatches(d.mine.grad, 'data-mygrad') : ''}<p class="meta">Follows you to every screen while you’re using it.</p>`;
}

// The household's, in Settings. Admins only; the hub checks.
function drawHousehold() {
  const box = $('#bgSet');
  if (!box || !d) return;
  const h = d.household;
  box.innerHTML = `<h3>Background <span class="mute">· the household’s</span></h3><div class="pps">${HOUSE_BGS.map(([k, n, note]) =>
    `<button class="r pick" type="button" data-bgk="${k}" aria-current="${h.bg === k}"><span class="txt">${n}<small>${note}</small></span></button>`).join('')}</div>
    ${h.bg === 'gradient' ? swatches(h.grad, 'data-grad') : ''}
    ${d.hasPhoto ? '<div class="acts"><button class="pill" type="button" data-bgact="pick">Choose another photo</button><button class="pill" type="button" data-bgact="clear">Remove photo</button></div>' : ''}
    <p class="meta">The house is the one drawn in Map, Edit layout; until then the background stays plain. Lite mode holds it still on this screen. Each person can pick their own from their menu. Photos are shrunk on this screen, and the hub strips location and camera details before keeping them.</p>`;
}

async function load() {
  const r = await api('GET', '/api/display');
  if (r.status !== 200) return;
  d = r;
  paint();
  drawOwn();
  drawHousehold();
}
export const displayFor = load;
export const showDisplaySettings = drawHousehold;

async function household(body) {
  const r = await api('PUT', '/api/display', body);
  if (r.status !== 200) return failed(r);
  d = r; paint(); drawHousehold();
}

export function startDisplay(live) {
  live.addEventListener('display', load);
  $('#prBg').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-mybg],[data-mygrad]');
    if (!b || !d?.mine) return;
    const r = await api('PUT', '/api/display/mine', { bg: b.dataset.mybg ?? d.mine.bg, grad: b.dataset.mygrad ?? d.mine.grad });
    if (r.status !== 200) return failed(r);
    d = r; paint(); drawOwn();
  });
  const file = $('#bgFile');
  $('#bgSet').addEventListener('click', async (e) => {
    const k = e.target.closest('[data-bgk]')?.dataset.bgk, g = e.target.closest('[data-grad]')?.dataset.grad, act = e.target.closest('[data-bgact]')?.dataset.bgact;
    if (k === 'photo' && !d.hasPhoto || act === 'pick') return file.click();
    if (k || g) return household({ bg: k ?? d.household.bg, grad: g ?? d.household.grad });
    if (act === 'clear') {
      const r = await api('DELETE', '/api/display/photo');
      if (r.status !== 200) return failed(r);
      d = r; paint(); drawHousehold(); toast('Photo removed.');
    }
  });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    const data = await photoData(f);
    if (!data) return;
    const r = await api('PUT', '/api/display/photo', { data });
    if (r.status !== 200) return failed(r);
    d = r; paint(); drawHousehold(); toast('Background changed.');
  });
}
