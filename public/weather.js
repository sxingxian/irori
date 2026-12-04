// Weather on the Now screen and its card in Settings. The hub fetches and keeps the forecast;
// this page only ever talks to the hub.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SKY = {
  clear: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>',
  partly: '<path d="M12 3v1.5M5.6 5.6l1 1M3 12h1.5M18.4 5.6l-1 1"/><path d="M8.5 11a4 4 0 0 1 7.6-1.4"/><path d="M9 20a3.5 3.5 0 0 1-.5-6.96A4.8 4.8 0 0 1 17.6 12 3.5 3.5 0 0 1 18 19.97V20z"/>',
  cloudy: '<path d="M7 18a4 4 0 0 1-.6-7.96A5.5 5.5 0 0 1 17 9a4 4 0 0 1 1 7.87V18z"/>',
  rain: '<path d="M7 15a4 4 0 0 1-.6-7.96A5.5 5.5 0 0 1 17 6a4 4 0 0 1 1 7.87"/><path d="M8 18l-1 2.5M12 18l-1 2.5M16 18l-1 2.5"/>',
  storm: '<path d="M7 16a4 4 0 0 1-.6-7.96A5.5 5.5 0 0 1 17 7a4 4 0 0 1 1 7.87"/><path d="M12.5 13l-2 3.5h3l-2 3.5"/>',
};
const sky = (k, label) => `<svg class="sky" viewBox="0 0 24 24" ${label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true"'}>${SKY[k] ?? SKY.cloudy}</svg>`;
const DROP = '<svg class="drop" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3s6 6.4 6 10.5a6 6 0 0 1-12 0C6 9.4 12 3 12 3z"/></svg>';

// Forecast times are the home's local time with no zone, so they are read as plain numbers, never shifted.
const parts = (iso) => iso.split(/[-T:]/).map(Number);
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const hourLabel = (iso) => { const [y, m, d, h] = parts(iso); return hourFmt.format(new Date(y, m - 1, d, h)); };
const dayLabel = (iso) => { const [y, m, d] = parts(iso); return dayFmt.format(new Date(y, m - 1, d)); };

function ago(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

const rainWords = (p) => (p >= 70 ? 'Rain likely' : p >= 30 ? 'Some rain' : 'Little rain');
const TIPS = {
  rain: (t) => `Rain likely from about ${hourLabel(t.at)}.`,
  showers: () => 'A chance of showers in the next 12 hours.',
  dry: () => 'Dry for the next 12 hours.',
};

let state = null;

function renderNow() {
  const el = $('#wx');
  if (!state) { el.innerHTML = '<div class="wxh"><h2>Weather</h2></div><p class="empty">Loading…</p>'; return; }
  const { place, forecast: f, fetchedAt, failing } = state;
  if (!place) {
    el.innerHTML = '<div class="wxh"><h2>Weather</h2></div><p class="empty">Weather is not set up yet.</p><div class="acts"><a class="pill" href="#settings">Set it up</a></div>';
    return;
  }
  const head = `<div class="wxh"><h2>Weather</h2><span>${esc(place.name)}</span></div>`;
  if (!f) {
    el.innerHTML = `${head}<p class="empty">${failing ? 'Can’t reach the weather service. irori will keep trying.' : 'Getting the forecast…'}</p>`;
    return;
  }
  const u = (c) => (c == null ? '–' : `${Math.round(state.units === 'F' ? c * 9 / 5 + 32 : c)}°`);
  const stale = failing && Date.now() - fetchedAt > 2 * 3600_000;
  el.innerHTML = `${head}
   <div class="wxn">${sky(f.now.sky, f.now.label)}<span class="wxt num">${u(f.now.temp)}</span>
    <span class="wxf"><b>${esc(f.now.label)}</b><span>H ${u(f.today.hi)} · L ${u(f.today.lo)} · Feels ${u(f.now.feels)}</span><span>${DROP}${rainWords(f.today.rain)} · ${f.today.rain}%</span></span></div>
   <p class="wxtip">${TIPS[f.tip.kind](f.tip)}</p>
   <p class="wxs">Next hours · chance of rain</p>
   <ol class="wxhr">${f.hours.map((h) => `<li aria-label="${hourLabel(h.time)}: ${u(h.temp)}, ${h.rain}% chance of rain"><span>${u(h.temp)}</span><span class="wxb" aria-hidden="true"><i data-h="${h.rain}"></i></span><small>${h.rain}%</small><small>${hourLabel(h.time)}</small></li>`).join('')}</ol>
   <ol class="wxd">${f.days.map((d) => `<li aria-label="${dayLabel(d.date)}: ${esc(d.label)}, high ${u(d.hi)}, low ${u(d.lo)}, ${d.rain}% chance of rain"><small>${dayLabel(d.date)}</small>${sky(d.sky)}<span><b>${u(d.hi)}</b> <small>${u(d.lo)}</small></span><small>${DROP}${d.rain}%</small></li>`).join('')}</ol>
   <p class="wxcr${stale ? ' bad' : ''}">${failing ? 'Offline · forecast from' : 'Open-Meteo · updated'} ${ago(Date.now() - fetchedAt)}</p>`;
  // Set through the style object, which the content security policy allows; style attributes are blocked.
  for (const i of el.querySelectorAll('.wxb i')) i.style.height = `${Number(i.dataset.h)}%`;
}

function renderSettings() {
  if (!state) return;
  $('#wxPlace').innerHTML = state.place
    ? `<div class="r"><div class="txt">${esc(state.place.name)}<small>${esc([state.place.region, state.place.country].filter(Boolean).join(', '))}</small></div><button class="pill" type="button" id="wxOff">Remove</button></div>`
    : '';
  $('#wxQ').placeholder = state.place ? 'Change town or city' : 'Town or city';
  for (const b of document.querySelectorAll('#wxUnits [data-u]')) b.setAttribute('aria-pressed', b.dataset.u === state.units);
}

export function startWeather({ api, toast }) {
  async function load() {
    const r = await api('GET', '/api/weather');
    if (r.status === 200) { state = r; renderNow(); renderSettings(); }
  }
  async function save(body, done) {
    const r = await api('PUT', '/api/weather', body);
    if (r.status !== 200) return toast('That did not save. Try again.');
    state = r; renderNow(); renderSettings();
    if (done) toast(done);
  }

  let found = [];
  $('#wxFind').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#wxQ').value.trim();
    const list = $('#wxFound');
    if (q.length < 2) { list.innerHTML = '<p class="empty">Type at least 2 letters.</p>'; return; }
    list.innerHTML = '<p class="empty">Searching…</p>';
    const r = await api('GET', `/api/weather/places?q=${encodeURIComponent(q)}`);
    found = r.places ?? [];
    list.innerHTML = r.status !== 200 ? '<p class="empty bad">The hub can’t reach the weather service. Check its internet connection.</p>'
      : !found.length ? '<p class="empty">No places found. Try another spelling.</p>'
      : found.map((p, i) => `<button class="r pick" type="button" data-i="${i}"><span class="txt">${esc(p.name)}<small>${esc([p.region, p.country].filter(Boolean).join(', '))}</small></span></button>`).join('');
  });
  $('#wxFound').addEventListener('click', async (e) => {
    const p = found[e.target.closest('[data-i]')?.dataset.i];
    if (!p) return;
    $('#wxFound').innerHTML = '';
    $('#wxQ').value = '';
    await save({ place: p }, `Weather set to ${p.name}.`);
  });
  $('#wxPlace').addEventListener('click', (e) => { if (e.target.closest('#wxOff')) save({ place: null }, 'Weather turned off.'); });
  $('#wxUnits').addEventListener('click', (e) => { const u = e.target.closest('[data-u]')?.dataset.u; if (u) save({ units: u }); });

  renderNow();
  load();
  setInterval(load, 10 * 60_000);
  setInterval(renderNow, 60_000); // keeps "updated … ago" true between loads
}
