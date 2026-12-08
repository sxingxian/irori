// Notices by email, through the home's own mail provider. Admins set the server once in Settings,
// Notifications; each member's address and whether they want email are set in Settings, Members.
// Addresses are for admins only: they never go to the screens that list members.
// Only new notices are emailed, never repeats, and at most 30 an hour leave the hub, so nothing can
// turn the home into a spam source.
import { getSetting, setSetting } from './db.js';
import { addSink } from './notify.js';
import { EMAIL, HOST, sendMail } from './smtp.js';

const PASSWORD = 'smtp_password';
const PER_HOUR = 30;
const QUEUE = 100;

export function createEmail(db, vault, { send = sendMail, now = () => Date.now(), homeName = () => 'irori' } = {}) {
  const config = () => JSON.parse(getSetting(db, 'smtp') ?? '{"on":false}');
  const lastRun = () => JSON.parse(getSetting(db, 'smtp_status') ?? '{}');
  const sent = []; // times of recent sends, for the hourly cap
  const queue = [];
  let busy = false;

  function status() {
    const c = config(), s = lastRun(), k = vault.peek(PASSWORD);
    return { on: !!c.on, host: c.host ?? '', port: c.port ?? 587, user: c.user ?? '', from: c.from ?? '', passwordSaved: k.saved, passwordEnd: k.last4 || null, lastSentAt: s.at ?? null, lastError: s.error ?? null };
  }

  // The password is write-only: left empty, the saved one stays.
  function save(body = {}) {
    const host = String(body.host ?? '').trim().toLowerCase(), port = Number(body.port), user = String(body.user ?? '').trim(), from = String(body.from ?? '').trim();
    if (!HOST.test(host)) return 'smtp_bad_server';
    if (!Number.isInteger(port) || port < 1 || port > 65535) return 'smtp_bad_port';
    if (user.length > 200 || /[\p{Cc}]/u.test(user)) return 'smtp_bad_user';
    if (!EMAIL.test(from)) return 'bad_email';
    const pass = typeof body.password === 'string' ? body.password : '';
    if (pass.length > 500) return 'smtp_bad_user';
    if (pass) {
      if (vault.locked) return 'vault_locked';
      vault.set(PASSWORD, pass);
    } else if (!user) vault.remove(PASSWORD); // no user name, no password
    setSetting(db, 'smtp', JSON.stringify({ on: body.on === true, host, port, user, from }));
    return null;
  }

  async function sendOne(to, subject, text) {
    const c = config();
    if (!c.host) throw Object.assign(new Error('no'), { code: 'smtp_not_set_up' });
    if (vault.locked) throw Object.assign(new Error('no'), { code: 'vault_locked' });
    await send({ host: c.host, port: c.port, user: c.user, pass: c.user ? vault.get(PASSWORD) ?? '' : '', from: c.from, to, subject, text });
  }
  const record = (error) => setSetting(db, 'smtp_status', JSON.stringify({ at: error ? lastRun().at ?? null : now(), error: error ?? null }));

  // A test goes to the admin who asked, now, whether email is on or not.
  async function test(to) {
    if (!to || !EMAIL.test(to)) return { error: 'no_email' };
    try {
      await sendOne(to, `${homeName()}: test from irori`, `This is a test from ${homeName()}. Notices for you will arrive like this.\n\nirori`);
      record(null);
      return { ok: true };
    } catch (err) {
      const code = /^[a-z_]+$/.test(err.code ?? '') ? err.code : 'smtp_failed';
      record(code);
      return { error: code };
    }
  }

  // Who should get a notice by email: members whose role is in its audience, with email on and an address.
  function recipients(n) {
    const where = n.audience === 'member' ? 'id = ?' : n.audience === 'admins' ? "role = 'admin'" : n.audience === 'adults' ? "role IN ('admin', 'adult')" : '1';
    return db.prepare(`SELECT email FROM members WHERE notify_email = 1 AND email IS NOT NULL AND ${where}`).all(...(n.audience === 'member' ? [n.memberId] : [])).map((r) => r.email);
  }

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        while (sent.length && sent[0] < now() - 3600_000) sent.shift();
        if (sent.length >= PER_HOUR) { queue.length = 0; record('smtp_too_many'); break; }
        const job = queue.shift();
        sent.push(now());
        try { await sendOne(job.to, job.subject, job.text); record(null); } catch (err) { record(/^[a-z_]+$/.test(err.code ?? '') ? err.code : 'smtp_failed'); }
      }
    } finally { busy = false; }
  }

  addSink(db, (n) => {
    if (!config().on) return;
    for (const to of recipients(n)) {
      if (queue.length >= QUEUE) break;
      queue.push({ to, subject: `${homeName()}: ${n.level === 'alert' ? 'Alert: ' : ''}${n.title}`, text: `${n.title}\n\n${n.body}\n\n${homeName()}, from irori. Change what you get in Settings on the hub.` });
    }
    drain();
  });

  return { status, save, test, removePassword: () => vault.remove(PASSWORD), drain, idle: () => !busy && !queue.length };
}

// A member's address and whether they want email. Admins only.
export function contacts(db) {
  return db.prepare('SELECT id, email, notify_email FROM members ORDER BY id').all().map((m) => ({ id: m.id, email: m.email ?? '', notifyEmail: !!m.notify_email }));
}
export function setContact(db, id, { email, notifyEmail }) {
  const m = db.prepare('SELECT id FROM members WHERE id = ?').get(id);
  if (!m) return 'not_found';
  const e = String(email ?? '').trim();
  if (e && !EMAIL.test(e)) return 'bad_email';
  db.prepare('UPDATE members SET email = ?, notify_email = ? WHERE id = ?').run(e || null, e && notifyEmail === true ? 1 : 0, id);
  return null;
}
