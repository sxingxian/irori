import { $, api, esc, toast, askPin, MESSAGES } from './ui.js';

/* Cameras: admins and adults, with a PIN or passkey each time the screen opens them. Live video is
   WebRTC from Home Assistant straight to this screen; the hub only passes the offer and answer, logs
   each view, and ends it when the unlock lapses or a privacy camera should pause. */

const MSG = {
  ...MESSAGES,
  locked: 'The cameras locked again. Unlock them to watch.',
  camera_private: 'Privacy is on for this camera while someone is home.',
  too_many_views: 'Four live cameras at once is the most for one screen.',
  camera_timeout: 'The camera didn’t answer. Try again.',
  camera_failed: 'Home Assistant couldn’t start this camera.',
  camera_not_ready: 'The camera is still starting. Try again.',
  ha_down: 'Home Assistant isn’t connected right now.',
  not_allowed: 'Only admins and adults can open the cameras.',
};
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

let shown = false, role = 'household', data = null;
const playing = new Map(); // camera id -> { pc, view, timer }

async function load() {
  if (!shown || !['admin', 'adult', 'household'].includes(role)) return;
  const r = await api('GET', '/api/cameras');
  if (r.status !== 200) return;
  const same = data?.unlocked && r.unlocked && data.cameras.map((c) => c.id).join() === r.cameras.map((c) => c.id).join();
  data = r;
  if (same) update(); else { stopAll(); draw(); }
}

function draw() {
  const b = $('#camBody');
  if (!data.unlocked) {
    b.innerHTML = `<section class="gl lockwall"><h2>Enter your PIN to see the cameras</h2>
      <p class="meta">Every live view goes in the audit log, with who looked and when. The cameras lock again when you leave this screen.</p>
      <div class="acts"><button class="pill solid" type="button" id="camUnlock">Unlock cameras</button></div></section>`;
    return;
  }
  if (!data.cameras.length) {
    b.innerHTML = `<div class="gl pad"><p class="empty">${data.ha === 'off' ? 'Cameras come from Home Assistant. An admin connects it in Settings, Integrations.' : 'No cameras yet. Cameras you add to Home Assistant show up here.'}</p></div>`;
    return;
  }
  b.innerHTML = `<div class="cams">${data.cameras.map((c) => `<div class="gl cam" data-cam="${esc(c.id)}">
    <div class="feed"><img alt="" hidden><video playsinline muted hidden></video>
     <div class="tags"><span data-tag></span>${c.room ? `<span>${esc(c.room)}</span>` : ''}</div>
     <button class="play" type="button" data-play aria-label="Watch ${esc(c.name)} live" title="Watch live">${PLAY}</button>
     <div class="shut" data-shut></div></div>
    <div class="bar"><div><h3>${esc(c.name)}</h3><p class="meta" data-note></p></div>
     <div class="acts tight"><button class="pill" type="button" data-stop hidden>Stop</button><button class="pill" type="button" data-priv></button></div></div></div>`).join('')}</div>`;
  update();
}

// Changes on a drawn grid: privacy, pauses, and what each tile says. Live views carry on.
function update() {
  for (const c of data.cameras) {
    const t = document.querySelector(`[data-cam="${CSS.escape(c.id)}"]`);
    if (!t) continue;
    const on = playing.has(c.id), img = t.querySelector('img'), stop = !c.online || c.paused;
    t.querySelector('.feed').classList.toggle('private', c.paused);
    t.querySelector('[data-shut]').textContent = c.paused ? (data.home === null ? 'Paused. irori can’t tell whether anyone is home.' : 'Paused while someone is home') : '';
    t.querySelector('[data-play]').hidden = on || stop || !c.live;
    t.querySelector('[data-stop]').hidden = !on;
    t.querySelector('[data-tag]').textContent = on ? 'Live' : !c.online ? 'Offline' : c.paused ? 'Paused' : 'Still';
    const p = t.querySelector('[data-priv]');
    p.setAttribute('aria-pressed', c.private);
    p.textContent = c.private ? 'Privacy on' : 'Privacy off';
    p.title = c.private ? 'Paused while anyone is home' : 'Shows whether or not anyone is home';
    t.querySelector('[data-note]').textContent = !c.online ? 'Home Assistant says it’s offline.' : !c.live ? 'Home Assistant offers only a still picture for this one.' : on ? `Watching as ${data.by}. Tap the picture for sound.` : `Unlocked by ${data.by}.`;
    if (stop) img.hidden = true;
    else if (!on && img.hidden) { img.src = `/api/cameras/${encodeURIComponent(c.id)}/still?t=${Date.now()}`; img.onload = () => { img.hidden = false; }; }
  }
}

async function play(id) {
  const t = document.querySelector(`[data-cam="${CSS.escape(id)}"]`);
  const cfg = await api('GET', `/api/cameras/${encodeURIComponent(id)}/config`);
  if (cfg.status !== 200) return fail(cfg);
  const pc = new RTCPeerConnection({ iceServers: cfg.iceServers });
  const me = { pc, view: null, timer: null, early: [] };
  playing.set(id, me);
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  const video = t.querySelector('video');
  pc.ontrack = (e) => { video.srcObject = e.streams[0] ?? new MediaStream([e.track]); video.hidden = false; t.querySelector('img').hidden = true; video.play().catch(() => {}); };
  const sendC = (c) => api('POST', `/api/cameras/views/${me.view}/candidate`, { candidate: c });
  pc.onicecandidate = (e) => { if (!e.candidate) return; const c = e.candidate.toJSON(); if (me.view) sendC(c); else me.early.push(c); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') { stop(id); toast('The video couldn’t reach this screen. It works on the home network or over Tailscale.'); } };
  await pc.setLocalDescription(await pc.createOffer());
  const r = await api('POST', `/api/cameras/${encodeURIComponent(id)}/live`, { offer: pc.localDescription.sdp });
  if (playing.get(id) !== me) return; // stopped meanwhile
  if (r.status !== 200) { stop(id); return fail(r); }
  me.view = r.view;
  await pc.setRemoteDescription({ type: 'answer', sdp: r.answer });
  for (const c of r.candidates) await pc.addIceCandidate(c).catch(() => {});
  me.early.splice(0).forEach(sendC);
  // Ask for Home Assistant's later candidates; quickly at first, then just to keep the view open.
  let n = 0;
  const poll = async () => {
    const q = await api('POST', `/api/cameras/views/${me.view}/poll`, {});
    if (playing.get(id) !== me) return;
    if (!q.open) { stop(id); load(); return; }
    for (const c of q.candidates) await pc.addIceCandidate(c).catch(() => {});
    me.timer = setTimeout(poll, ++n < 10 ? 1000 : 20_000);
  };
  me.timer = setTimeout(poll, 500);
  update();
}

function fail(r) {
  toast(MSG[r.error] ?? 'That did not work. Try again.');
  if (r.error === 'locked' || r.error === 'camera_private') load();
}

function stop(id) {
  const me = playing.get(id);
  if (!me) return;
  playing.delete(id);
  clearTimeout(me.timer);
  me.pc.close();
  if (me.view) api('DELETE', `/api/cameras/views/${me.view}`);
  const t = document.querySelector(`[data-cam="${CSS.escape(id)}"]`);
  if (t) { const v = t.querySelector('video'); v.srcObject = null; v.hidden = true; }
  if (data?.unlocked) update();
}
function stopAll() { for (const id of [...playing.keys()]) stop(id); }

async function unlock() {
  const r = await askPin('Open the cameras', role === 'household' ? 'An admin’s or adult’s PIN. The views are logged as theirs.' : 'Your PIN, to be sure it’s you.',
    (pin) => api('POST', '/api/cameras/unlock', { pin }),
    (credential) => api('POST', '/api/passkeys/use', { credential, purpose: 'cameras' }));
  if (r) load();
}

export function camerasFor(profile) {
  role = profile.role;
  stopAll();
  data = null;
  if (shown) load();
}
export function showCameras() { shown = true; load(); }
// Leaving the screen stops every view and locks the cameras again.
export function hideCameras() {
  if (!shown) return;
  shown = false;
  stopAll();
  data = null;
  $('#camBody').innerHTML = '';
  api('DELETE', '/api/cameras/unlock');
}

export function startCameras(live) {
  $('#camBody').addEventListener('click', async (e) => {
    if (e.target.closest('#camUnlock')) return unlock();
    const id = e.target.closest('[data-cam]')?.dataset.cam;
    if (!id) return;
    if (e.target.closest('[data-play]')) return play(id);
    if (e.target.closest('[data-stop]')) return stop(id);
    if (e.target.closest('video')) { const v = e.target.closest('video'); v.muted = !v.muted; return; }
    if (e.target.closest('[data-priv]')) {
      const c = data.cameras.find((x) => x.id === id);
      const r = await api('PUT', `/api/cameras/${encodeURIComponent(id)}/private`, { on: !c.private });
      if (r.status !== 200) return fail(r);
      toast(c.private ? `Privacy off for ${c.name}` : `Privacy on for ${c.name}. It pauses while anyone is home.`);
      load();
    }
  });
  live.addEventListener('cameras', () => { if (shown && !document.hidden) load(); });
  live.addEventListener('people', () => { if (shown && !document.hidden) load(); });
  // A hidden tab watches nothing.
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopAll(); });
}
