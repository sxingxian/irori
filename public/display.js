import { $, api, toast, MESSAGES } from './ui.js';

/* Backgrounds: the household default (Settings, Display) and each member's own (their menu).
   The hub says what this screen shows for whoever is using it; this file only paints it. */

const GRADS = [['ember', 'Ember'], ['dusk', 'Dusk'], ['sea', 'Sea'], ['forest', 'Forest'], ['mono', 'Mono']];
const HOUSE_BGS = [['plain', 'Plain', 'Graphite only. Lightest on power.'], ['gradient', 'Moving gradient', 'Soft colour drifting slowly. Pauses in Lite mode.'], ['photo', 'Your photo', 'A picture of your own, dimmed so text stays readable.']];
const OWN_BGS = [['home', 'Household'], ['plain', 'Plain'], ['gradient', 'Gradient']];
const PHOTO_MAX = 2 * 1024 * 1024, LONGEST = 2560;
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
    <p class="meta">Each person can pick their own from their menu. Photos are shrunk on this screen, and the hub strips location and camera details before keeping them.</p>`;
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

// A photo becomes a plain JPEG no bigger than 2560 px on its longest side, drawn fresh on a canvas.
async function shrink(file) {
  const img = await createImageBitmap(file);
  const k = Math.min(1, LONGEST / Math.max(img.width, img.height));
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  img.close();
  for (const q of [0.85, 0.72, 0.6, 0.45]) {
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', q));
    if (blob && blob.size <= PHOTO_MAX) return blob;
  }
  return null;
}
const base64 = (blob) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = no; fr.readAsDataURL(blob); });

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
    let blob;
    try { blob = await shrink(f); } catch { return toast('That file isn’t a picture this screen can open.'); }
    if (!blob) return toast('That photo is too large to use.');
    const r = await api('PUT', '/api/display/photo', { data: await base64(blob) });
    if (r.status !== 200) return failed(r);
    d = r; paint(); drawHousehold(); toast('Background changed.');
  });
}
