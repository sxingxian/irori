// Cameras, live from Home Assistant. The hub never stores or records video: it passes the browser's
// WebRTC offer to Home Assistant (whose go2rtc sends the video straight to the screen), and ends the
// session the moment the viewer's unlock lapses or a privacy camera should pause.
import { randomBytes } from 'node:crypto';
import { getSetting, setSetting } from './db.js';
import { PROFILE_MS } from './auth.js';

export const canView = (role) => role === 'admin' || role === 'adult';
// Household screens may open cameras with an admin's or adult's PIN; the view is logged as theirs.
export const mayAsk = (profile) => canView(profile.role) || profile.kind === 'household';

const ID = /^camera\.[a-z0-9_]{1,200}$/;
const VIEW_MAX_MS = 30 * 60_000; // a view ends after half an hour; press play again (no new PIN while unlocked)
const ANSWER_MS = 10_000;
const PER_SCREEN = 4, ALL = 8; // live views open at once
const MAX_CAMS = 40;

const err = (code) => ({ error: code });
// A browser ICE candidate, as RTCIceCandidate.toJSON() makes it. Anything else is refused.
export function cleanCandidate(c) {
  if (!c || typeof c !== 'object' || typeof c.candidate !== 'string' || c.candidate.length > 1000 || /[\r\n]/.test(c.candidate)) return null;
  const mid = c.sdpMid ?? null, line = c.sdpMLineIndex ?? null;
  if (mid !== null && (typeof mid !== 'string' || mid.length > 64)) return null;
  if (line !== null && !(Number.isInteger(line) && line >= 0 && line < 64)) return null;
  return { candidate: c.candidate, sdpMid: mid, sdpMLineIndex: line };
}
const cleanOffer = (o) => (typeof o === 'string' && o.length <= 20_000 && o.startsWith('v=0') ? o : null);

export function createCameras(db, ha, presence, { now = () => Date.now(), timers = globalThis, onChange = () => {} } = {}) {
  const unlocks = new Map(); // session token hash -> { who: profile key, member: { id, name }, until }
  const views = new Map(); // view id -> { owner, cam, session, sub, queue, started, ended }
  const caps = new Map(); // camera id -> { webrtc, at }
  const priv = () => JSON.parse(getSetting(db, 'cameras_private') ?? '{}');
  const key = (p) => `${p.kind}:${p.id ?? ''}`;

  const cams = () => ha.entities().filter((e) => ID.test(e.id)).slice(0, MAX_CAMS);
  const find = (id) => (typeof id === 'string' && ID.test(id) ? cams().find((e) => e.id === id) : undefined);
  // A privacy camera pauses while anyone is home, and also when the hub can't tell (no one linked).
  const paused = (id) => !!priv()[id] && presence.anyoneHome() !== false;

  function unlocked(hash, profile) {
    const u = unlocks.get(hash);
    if (!u || u.until <= now() || u.who !== key(profile)) { if (u) lock(hash); return null; }
    return u;
  }
  function unlock(hash, profile, member) {
    unlocks.set(hash, { who: key(profile), member: { id: member.id, name: member.name }, until: now() + PROFILE_MS });
  }
  const keep = (hash) => { const u = unlocks.get(hash); if (u && u.until > now()) u.until = now() + PROFILE_MS; };
  function lock(hash) {
    unlocks.delete(hash);
    for (const [id, v] of views) if (v.owner === hash) end(id);
  }

  async function webrtc(id) {
    const c = caps.get(id);
    if (c && now() - c.at < 5 * 60_000) return c.webrtc;
    const r = await ha.send({ type: 'camera/capabilities', entity_id: id }).catch(() => null);
    const on = Array.isArray(r?.frontend_stream_types) && r.frontend_stream_types.includes('web_rtc');
    if (r) caps.set(id, { webrtc: on, at: now() });
    return on;
  }

  async function list(hash, profile) {
    const u = unlocked(hash, profile);
    if (!u) return { unlocked: false, cameras: [] };
    const p = priv(), home = presence.anyoneHome();
    const out = [];
    for (const e of cams()) {
      out.push({
        id: e.id, name: String(e.attributes?.friendly_name ?? e.id).slice(0, 80), room: e.room,
        online: e.state !== 'unavailable', private: !!p[e.id], paused: !!p[e.id] && home !== false,
        live: await webrtc(e.id),
      });
    }
    return { unlocked: true, by: u.member.name, home, cameras: out };
  }

  // Ice servers for the browser, from Home Assistant (its STUN server, and TURN if the home set one).
  async function config(hash, profile, id) {
    if (!unlocked(hash, profile)) return err('locked');
    if (!find(id)) return err('not_found');
    const r = await ha.send({ type: 'camera/webrtc/get_client_config', entity_id: id }).catch((e) => ({ error: e.code ?? 'ha_down' }));
    if (r.error) return r;
    const urls = (u) => (Array.isArray(u) ? u : [u]).filter((x) => typeof x === 'string' && /^(stun|turns?):[^\s]{1,200}$/.test(x)).slice(0, 4);
    const iceServers = (Array.isArray(r?.configuration?.iceServers) ? r.configuration.iceServers : []).slice(0, 4)
      .map((s) => ({ urls: urls(s?.urls), ...(typeof s?.username === 'string' ? { username: s.username.slice(0, 200) } : {}), ...(typeof s?.credential === 'string' ? { credential: s.credential.slice(0, 200) } : {}) }))
      .filter((s) => s.urls.length);
    return { iceServers };
  }

  function end(id) {
    const v = views.get(id);
    if (!v || v.ended) return;
    v.ended = true;
    v.sub.stop();
    timers.clearTimeout(v.timer);
    views.delete(id);
    onChange();
  }

  // Starts a live view. Resolves with Home Assistant's answer and any candidates that came with it.
  async function start(hash, profile, id, offer) {
    const u = unlocked(hash, profile);
    if (!u) return err('locked');
    const cam = find(id);
    if (!cam) return err('not_found');
    if (paused(id)) return err('camera_private');
    if (!cleanOffer(offer)) return err('bad_offer');
    if ([...views.values()].filter((v) => v.owner === hash).length >= PER_SCREEN || views.size >= ALL) return err('too_many_views');
    const vid = randomBytes(16).toString('hex');
    let got;
    const first = new Promise((r) => { got = r; });
    const v = { owner: hash, cam: id, session: null, queue: [], started: now(), ended: false };
    v.sub = ha.subscribe({ type: 'camera/webrtc/offer', entity_id: id, offer }, (ev) => {
      if (ev.type === 'session' && typeof ev.session_id === 'string') v.session = ev.session_id.slice(0, 200);
      else if (ev.type === 'answer' && typeof ev.answer === 'string') got({ answer: ev.answer.slice(0, 20_000) });
      else if (ev.type === 'candidate') { const c = cleanCandidate(ev.candidate); if (c && v.queue.length < 50) v.queue.push(c); }
      else if (ev.type === 'error') { got({ error: ev.code === 'ha_down' ? 'ha_down' : 'camera_failed' }); end(vid); }
    });
    views.set(vid, v);
    v.timer = timers.setTimeout(() => end(vid), VIEW_MAX_MS);
    v.timer.unref?.();
    const t = timers.setTimeout(() => got({ error: 'camera_timeout' }), ANSWER_MS);
    t.unref?.();
    const r = await Promise.race([v.sub.ready.then(() => first), first]).catch((e) => ({ error: e.code === 'ha_down' ? 'ha_down' : 'camera_failed' }));
    timers.clearTimeout(t);
    if (r.error) { end(vid); return r; }
    keep(hash);
    onChange();
    return { view: vid, answer: r.answer, candidates: v.queue.splice(0), by: u.member.name, name: String(cam.attributes?.friendly_name ?? id).slice(0, 80) };
  }

  const mine = (hash, vid) => { const v = typeof vid === 'string' ? views.get(vid) : null; return v && v.owner === hash && !v.ended ? v : null; };

  // Later candidates from Home Assistant, and whether the view is still open. Asking keeps the unlock alive.
  function poll(hash, profile, vid) {
    const v = mine(hash, vid);
    if (!v || !unlocked(hash, profile)) return { open: false, candidates: [] };
    keep(hash);
    return { open: true, candidates: v.queue.splice(0) };
  }

  async function candidate(hash, profile, vid, c) {
    const v = mine(hash, vid);
    if (!v || !unlocked(hash, profile)) return err('not_found');
    const clean = cleanCandidate(c);
    if (!clean) return err('bad_candidate');
    if (!v.session) return err('camera_not_ready');
    return ha.send({ type: 'camera/webrtc/candidate', entity_id: v.cam, session_id: v.session, candidate: clean }).then(() => ({}), (e) => err(e.code ?? 'ha_down'));
  }

  function stop(hash, vid) { if (mine(hash, vid)) end(vid); return {}; }

  async function still(hash, profile, id) {
    if (!unlocked(hash, profile)) return err('locked');
    if (!find(id)) return err('not_found');
    if (paused(id)) return err('camera_private');
    try { return { jpeg: await ha.image(id) }; } catch (e) { return err(e.code ?? 'ha_down'); }
  }

  function setPrivate(hash, profile, id, on) {
    const u = unlocked(hash, profile);
    if (!u) return err('locked');
    const cam = find(id);
    if (!cam) return err('not_found');
    const p = priv();
    if (on) p[id] = true; else delete p[id];
    setSetting(db, 'cameras_private', JSON.stringify(p));
    sweep();
    onChange();
    return { by: u.member.name, name: String(cam.attributes?.friendly_name ?? id).slice(0, 80) };
  }

  // Ends every view whose viewer's unlock lapsed, or whose camera should now be paused.
  function sweep() {
    for (const [hash, u] of unlocks) if (u.until <= now()) lock(hash);
    for (const [id, v] of views) if (!unlocks.has(v.owner) || paused(v.cam) || !find(v.cam)) end(id);
  }

  return { list, config, start, poll, candidate, stop, still, setPrivate, unlock, unlocked, lock, keep, sweep, views: () => views.size };
}
