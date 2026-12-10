import { $, api, esc, toast, askPin, MESSAGES } from './ui.js';

/* Add device: one sheet that walks an admin through Matter, Zigbee, or a device Home Assistant found,
   then names the new device and puts it in a room. Anything else opens Home Assistant's own page.
   The hub checks every step; this only draws what it's sent. */

const MSG = {
  ...MESSAGES,
  bad_code: 'Type the 11-digit code printed under the QR code, or the 21-digit one.',
  matter_failed: 'Home Assistant couldn’t add it. Check the device is close by and in pairing mode, then try again.',
  ha_down: 'Home Assistant isn’t connected right now.',
  ha_timeout: 'Home Assistant didn’t answer in time. Try again.',
  ha_refused: 'Home Assistant refused that.',
  ha_not_admin: 'The hub’s Home Assistant token isn’t from an admin user.',
  not_found: 'That device isn’t waiting any more. It may have been added or dismissed in Home Assistant.',
  bad_name: 'Give it a name, in up to 60 characters.',
};
const CHEV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 6l6 6-6 6"/></svg>';
let s = null, timer = null; // the sheet's state: { step, ways, flow, until, added }

const sheet = $('#devSheet'), body = $('#devBody');
const foot = (go, label) => `<div class="acts">${go ? `<button class="pill solid" type="button" data-go="${go}">${label}</button>` : ''}<button class="pill" type="button" data-go="close">${go ? 'Cancel' : 'Close'}</button></div>`;
const row = (attrs, title, note) => `<button class="r pick" type="button" ${attrs}><div class="txt">${title}<small>${note}</small></div>${CHEV}</button>`;
const link = (href, title, note) => `<a class="r pick" href="${esc(href)}" target="_blank" rel="noopener noreferrer"><div class="txt">${title}<small>${note}</small></div>${CHEV}</a>`;
const wait = (text) => `<p class="meta" role="status">${esc(text)}</p><div class="wait"><i></i></div>`;

function draw() {
  clearTimeout(timer);
  const w = s.ways, h = w?.handoff;
  let html = '';
  if (s.step === 'pick') {
    const inHa = h ? [link(h.zwave, 'Z-Wave', 'Locks and smoke alarms. Opens Home Assistant.'), link(h.nest, 'Google Nest', 'Signs in at Google. Opens Home Assistant.'), link(h.other, 'Something else', 'Search every brand. Opens Home Assistant.')].join('') : '';
    html = `<h2 id="devSheetT">What are you adding?</h2>${!w.admin
      ? `<p class="meta">The hub’s Home Assistant token isn’t from an admin user, so devices are added in Home Assistant. To add them here, make the token as an admin user and paste it in Settings, Integrations.</p>`
      : `<div class="srows picks">
        ${w.matter ? row('data-go="matter"', 'It has a Matter logo', 'Works with every app at once. Choose this first when you can.') : link(h.matter, 'It has a Matter logo', 'Set up Matter in Home Assistant first. Opens Home Assistant.')}
        ${w.zigbee ? row('data-go="zigbee"', 'Zigbee sensor or button', 'Most battery sensors from Aqara, IKEA, Sonoff') : ''}
        ${w.found.map((f) => row(`data-flow="${esc(f.flowId)}"`, esc(f.name), `Found on your network · ${esc(f.brand.replace(/_/g, ' '))}`)).join('')}
      </div>`}<h3>In Home Assistant</h3><div class="srows picks">${inHa}</div>${foot()}`;
  } else if (s.step === 'matter') {
    html = `<h2 id="devSheetT">Add a Matter device</h2><p class="meta">Type the 11-digit setup code printed under the QR code, on the device or its box.</p>
      <label class="lbl" for="mCode">Setup code</label><input class="f num" id="mCode" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="40">
      <p class="meta">Already in Apple Home or Google Home? Make a new pairing code there; it stays in both. The code goes to Home Assistant once and isn’t kept.</p>${foot('pair', 'Pair')}`;
  } else if (s.step === 'pairing') {
    html = `<h2 id="devSheetT">Add a Matter device</h2>${wait('Talking to the device. This can take a minute.')}${foot()}`;
  } else if (s.step === 'listen') {
    const left = Math.max(0, Math.round((s.until - Date.now()) / 1000));
    html = `<h2 id="devSheetT">Add a Zigbee device</h2><p class="meta">Hold the button on the device until its light blinks. New devices appear below.</p>
      ${left ? wait(`Listening, ${left} s left`) : '<p class="meta">Stopped listening.</p>'}${names()}${foot(left ? '' : 'zigbee', 'Listen again')}`;
    timer = setTimeout(tick, 3000);
  } else if (s.step === 'flow') {
    const f = s.flow;
    if (f.waiting) { html = `<h2 id="devSheetT">Setting it up</h2>${wait('Home Assistant is working on it.')}${foot()}`; timer = setTimeout(() => stepFlow(), 3000); }
    else if (f.done) { s.step = 'names'; return load(); }
    else if (f.stopped !== undefined || f.handoff) {
      html = `<h2 id="devSheetT">${f.handoff ? 'Finish in Home Assistant' : 'It didn’t work'}</h2><p class="meta">${esc(f.handoff ? 'This device asks something irori can’t show yet.' : f.stopped)}</p>
        ${f.handoff ? `<div class="srows picks">${link(h.other, 'Open Home Assistant', 'The device is waiting there.')}</div>` : ''}${foot()}`;
    } else {
      const errs = f.errors ?? {};
      html = `<h2 id="devSheetT">${esc(f.title ?? 'Set it up')}</h2>${f.text ? `<p class="meta">${esc(f.text)}</p>` : ''}${errs.base ? `<p class="meta bad" role="alert">${esc(errs.base)}</p>` : ''}
        ${f.menu ? `<div class="srows picks">${f.menu.map((o) => row(`data-menu="${esc(o.value)}"`, esc(o.label), '')).join('')}</div>${foot()}`
        : `<form id="flowForm">${f.fields.map(fieldHtml).join('')}</form>${foot('answer', 'Next')}`}`;
      html = html.replace('</form>', `${Object.entries(errs).filter(([k]) => k !== 'base').map(([k, v]) => `<p class="meta bad">${esc(k.replace(/_/g, ' '))}: ${esc(v)}</p>`).join('')}</form>`);
    }
  } else if (s.step === 'names') {
    html = `<h2 id="devSheetT">Found it</h2>${names() || '<p class="meta">It’s in Home Assistant. If it doesn’t show yet, it will under Devices in a moment.</p>'}${foot()}`;
  }
  body.innerHTML = html;
  if (s.focused !== s.step) { s.focused = s.step; body.querySelector('input,select,button:not([data-go=close])')?.focus(); }
}

function fieldHtml(f, i) {
  const id = `ff${i}`, lbl = `<label class="lbl" for="${id}">${esc(f.label)}${f.required ? '' : ' (optional)'}</label>`;
  const name = `name="${esc(f.name)}" data-type="${f.type}"`;
  if (f.type === 'boolean') return `<label class="r chk"><span class="txt">${esc(f.label)}</span><input type="checkbox" id="${id}" ${name} ${f.default ? 'checked' : ''}></label>`;
  if (f.type === 'select') return `${lbl}<select class="f" id="${id}" ${name}>${f.options.map((o) => `<option value="${esc(o.value)}" ${o.value === f.default ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  return `${lbl}<input class="f" id="${id}" ${name} type="${f.type === 'password' ? 'password' : 'text'}" ${f.type === 'number' ? 'inputmode="decimal"' : ''} autocomplete="off" maxlength="200" value="${f.default !== null && f.type !== 'password' ? esc(f.default) : ''}">`;
}

// New devices, each with its name and room. Saving one leaves the others.
function names() {
  if (!s.added?.devices.length) return '';
  const rooms = (d) => `<option value="">No room</option>${s.added.areas.map((a) => `<option value="${esc(a.id)}" ${a.id === d.area ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}`;
  return `<div class="srows newdevs">${s.added.devices.map((d) => `<div class="r newdev" data-dev="${esc(d.id)}"><div class="txt">${esc(d.model || 'New device')}${d.saved ? '<small>Saved</small>' : ''}
    <input class="f" aria-label="Name" maxlength="60" value="${esc(d.name)}"><select class="f" aria-label="Room">${rooms(d)}</select>
    <div class="acts"><button class="pill" type="button" data-save="${esc(d.id)}">Save</button></div></div></div>`).join('')}</div>`;
}

async function load() {
  const r = await api('GET', '/api/adddevice/new');
  if (r.status === 200) {
    const saved = new Set((s.added?.devices ?? []).filter((d) => d.saved).map((d) => d.id));
    s.added = { ...r, devices: r.devices.map((d) => ({ ...d, saved: saved.has(d.id) })) };
  }
  draw();
}
// While listening, only new devices redraw the sheet, so a name being typed isn't lost.
async function tick() {
  if (s?.step !== 'listen') return;
  const before = (s.added?.devices ?? []).map((d) => d.id).join();
  const r = await api('GET', '/api/adddevice/new');
  if (s?.step !== 'listen') return;
  const left = Math.max(0, Math.round((s.until - Date.now()) / 1000));
  if (r.status === 200 && r.devices.map((d) => d.id).join() !== before) return load();
  if (!left) return draw();
  const st = body.querySelector('[role=status]');
  if (st) st.textContent = `Listening, ${left} s left`;
  timer = setTimeout(tick, 3000);
}

async function stepFlow(answers) {
  const r = await api(answers ? 'POST' : 'GET', `/api/adddevice/flow/${s.flow.flowId}`, answers ? { answers } : undefined);
  if (r.status !== 200) { toast(MSG[r.error] ?? 'That didn’t work. Try again.'); if (r.error === 'not_found') { s.step = 'pick'; return open(); } return; }
  s.flow = { ...r, flowId: r.flowId ?? s.flow.flowId };
  draw();
}

// Settings must be open: the same admin unlock as Settings.
async function adminCall(method, path, payload) {
  let r = await api(method, path, payload);
  if (r.error !== 'admin_required') return r;
  const ok = await askPin('Admin PIN', 'To add devices.', (pin) => api('POST', '/api/admin', { pin }));
  return ok ? api(method, path, payload) : null;
}

async function open() {
  const r = await adminCall('GET', '/api/adddevice');
  if (!r) return;
  if (r.status !== 200) return toast(MSG[r.error] ?? 'That didn’t work. Try again.');
  s = { step: 'pick', ways: r };
  sheet.hidden = false;
  draw();
}
function close() { clearTimeout(timer); s = null; sheet.hidden = true; $('#addDev').focus(); }

export function startAddDevice() {
  $('#addDev').addEventListener('click', open);
  sheet.addEventListener('click', async (e) => {
    if (e.target === sheet) return close();
    const go = e.target.closest('[data-go]')?.dataset.go;
    const flowId = e.target.closest('[data-flow]')?.dataset.flow;
    const menu = e.target.closest('[data-menu]')?.dataset.menu;
    const save = e.target.closest('[data-save]')?.dataset.save;
    if (go === 'close') return close();
    if (go === 'matter') { s.step = 'matter'; return draw(); }
    if (go === 'pair') {
      const code = $('#mCode').value;
      if (!/^[\d\s-]{11,30}$|^MT:/.test(code)) { toast(MSG.bad_code); return $('#mCode').focus(); }
      s.step = 'pairing'; draw();
      const r = await adminCall('POST', '/api/adddevice/matter', { code });
      if (!s) return;
      if (r?.status !== 200) { toast(MSG[r?.error] ?? MSG.matter_failed); s.step = 'matter'; return draw(); }
      s.step = 'names'; return load();
    }
    if (go === 'zigbee') {
      const r = await adminCall('POST', '/api/adddevice/zigbee', {});
      if (r?.status !== 200) return toast(MSG[r?.error] ?? 'That didn’t work. Try again.');
      s.step = 'listen'; s.until = r.until; return load();
    }
    if (flowId) { s.step = 'flow'; s.flow = { flowId }; return stepFlow(); }
    if (menu) return stepFlow({ next_step_id: menu });
    if (go === 'answer') {
      const answers = {};
      for (const el of $('#flowForm').querySelectorAll('[name]')) {
        const t = el.dataset.type;
        if (t === 'boolean') answers[el.name] = el.checked;
        else if (el.value === '') continue;
        else answers[el.name] = t === 'number' ? Number(el.value) : el.value;
      }
      return stepFlow(answers);
    }
    if (save) {
      const rowEl = body.querySelector(`[data-dev="${CSS.escape(save)}"]`);
      const r = await adminCall('PUT', `/api/adddevice/device/${save}`, { name: rowEl.querySelector('input').value, area: rowEl.querySelector('select').value || null });
      if (r?.status !== 200) return toast(MSG[r?.error] ?? 'That didn’t work. Try again.');
      const d = s.added.devices.find((x) => x.id === save);
      Object.assign(d, { name: r.name, area: rowEl.querySelector('select').value || null, saved: true });
      toast(`Saved ${r.name}`);
      draw();
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) close(); });
}
