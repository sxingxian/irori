// Backgrounds. The household default is set by an admin; each member may pick their own, which follows
// them to every screen while they're using it. A photo is the household's only, kept in the database.
import { getSetting, setSetting } from './db.js';

export const GRADS = ['ember', 'dusk', 'sea', 'forest', 'mono'];
const HOUSEHOLD_BGS = ['house', 'still', 'plain', 'gradient', 'photo']; // the house turning, or holding still
const OWN_BGS = ['home', 'house', 'plain', 'gradient']; // 'home' = follow the household
export const PHOTO_MAX = 2 * 1024 * 1024;

const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);

// JPEG only, as the screen's canvas makes it. Every APPn segment but JFIF (APP0) and every comment is dropped,
// so camera, location and editing data never reach the hub's disk. Anything that doesn't parse is refused.
export function cleanJpeg(buf, max = PHOTO_MAX) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf.length > max || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const out = [buf.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return null;
    if (marker === 0xda) { out.push(buf.subarray(i)); return Buffer.concat(out); } // start of scan: the rest is the picture
    if (!((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe)) out.push(buf.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return null;
}

// A photo sent as base64 JSON, checked and cleaned. Null when it isn't one we keep.
export function decodeJpeg(base64, max = PHOTO_MAX) {
  if (typeof base64 !== 'string' || base64.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  return cleanJpeg(Buffer.from(base64, 'base64'), max);
}

export function createDisplay(db) {
  const household = () => {
    const at = photoAt();
    const bg = pick(getSetting(db, 'display_bg'), HOUSEHOLD_BGS, 'house');
    return { bg: bg === 'photo' && !at ? 'plain' : bg, grad: pick(getSetting(db, 'display_grad'), GRADS, 'ember') };
  };
  const photoAt = () => db.prepare('SELECT at FROM photo WHERE id = 1').get()?.at ?? null;
  const own = (memberId) => {
    const m = db.prepare('SELECT bg, grad FROM members WHERE id = ?').get(memberId);
    return m ? { bg: pick(m.bg, OWN_BGS, 'home'), grad: pick(m.grad, GRADS, 'ember') } : null;
  };

  // What a screen shows for the person using it, and the choices behind it.
  function forProfile(profile) {
    const home = household();
    const mine = profile.kind === 'member' ? own(profile.id) : null;
    const shown = mine && mine.bg !== 'home' ? mine : home;
    return { ...shown, photo: shown.bg === 'photo' ? photoAt() : null, household: home, mine, hasPhoto: photoAt() !== null };
  }

  function setHousehold({ bg, grad }) {
    if (!HOUSEHOLD_BGS.includes(bg) || !GRADS.includes(grad)) return 'bad_value';
    if (bg === 'photo' && !photoAt()) return 'no_photo';
    setSetting(db, 'display_bg', bg);
    setSetting(db, 'display_grad', grad);
    return null;
  }

  function setOwn(memberId, { bg, grad }) {
    if (!OWN_BGS.includes(bg) || !GRADS.includes(grad)) return 'bad_value';
    db.prepare('UPDATE members SET bg = ?, grad = ? WHERE id = ?').run(bg, grad, memberId);
    return null;
  }

  function savePhoto(base64, now = Date.now()) {
    const clean = decodeJpeg(base64);
    if (!clean) return 'bad_photo';
    db.prepare('INSERT INTO photo (id, data, at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, at = excluded.at').run(clean, now);
    setSetting(db, 'display_bg', 'photo');
    return null;
  }

  function removePhoto() {
    db.prepare('DELETE FROM photo WHERE id = 1').run();
    if (getSetting(db, 'display_bg') === 'photo') setSetting(db, 'display_bg', 'house');
  }

  const photo = () => db.prepare('SELECT data FROM photo WHERE id = 1').get()?.data ?? null;

  return { forProfile, setHousehold, setOwn, savePhoto, removePhoto, photo };
}
