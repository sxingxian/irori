// Notices by Telegram, through the home's own bot. An admin makes a bot with @BotFather and pastes its
// token in Settings, Notifications; the token is sealed in the vault and never shown again.
// Each member links their own Telegram from Settings, Members: the hub makes a one-time code, good for
// 10 minutes, and the person sends it to the bot (a tap on the t.me link does it). The hub only listens
// to the bot while a code is waiting, ignores every other message, and keeps nothing but the linked
// chat's number and the name to show. Telegram bot chats are not end-to-end encrypted, so only a notice's
// title and short text are sent, as plain text.
import { randomInt } from 'node:crypto';
import { getSetting, setSetting } from './db.js';
import { addSink, allowed, outbox, recipients } from './notify.js';

const TOKEN = 'telegram_token';
const TOKEN_FORMAT = /^(\d{5,16}):[A-Za-z0-9_-]{30,60}$/;
const CODE_MS = 10 * 60_000;
const POLL_S = 25;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I to misread
const API = 'https://api.telegram.org';

const fail = (code) => Object.assign(new Error(code), { code });
const ERRORS = { 401: 'telegram_bad_token', 404: 'telegram_bad_token', 403: 'telegram_blocked', 409: 'telegram_in_use', 429: 'telegram_too_many' };

export function createTelegram(db, vault, { fetch = globalThis.fetch, now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)), homeName = () => 'irori', onLinked = () => {} } = {}) {
  const config = () => JSON.parse(getSetting(db, 'telegram') ?? '{"on":false}');
  const lastRun = () => JSON.parse(getSetting(db, 'telegram_status') ?? '{}');
  const record = (error) => setSetting(db, 'telegram_status', JSON.stringify({ at: error ? lastRun().at ?? null : now(), error: error ?? null }));
  const codes = new Map(); // code -> { memberId, until }
  let offset = 0, polling = false;

  // The token is only ever in the request path, and errors carry a code, never the URL.
  async function call(method, body, token = vault.locked ? null : vault.get(TOKEN)) {
    if (!token) throw fail(vault.locked ? 'vault_locked' : 'telegram_not_set_up');
    let res;
    try {
      res = await fetch(`${API}/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout((POLL_S + 10) * 1000), redirect: 'error' });
    } catch { throw fail('telegram_unreachable'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) throw fail(ERRORS[res.status] ?? 'telegram_failed');
    return data.result;
  }

  function status() {
    const c = config(), s = lastRun(), k = vault.peek(TOKEN);
    return { on: !!c.on, bot: k.saved ? c.bot ?? null : null, lastSentAt: s.at ?? null, lastError: s.error ?? null };
  }

  // A new token is checked with Telegram first. A different bot can't reach chats linked to the old one,
  // so those links are dropped.
  async function save(body = {}) {
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (token) {
      const m = token.match(TOKEN_FORMAT);
      if (!m) return { error: 'telegram_bad_token' };
      if (vault.locked) return { error: 'vault_locked' };
      let me;
      try { me = await call('getMe', {}, token); } catch (err) { return { error: err.code }; }
      if (!/^[A-Za-z0-9_]{5,32}$/.test(me?.username ?? '')) return { error: 'telegram_failed' };
      const old = vault.peek(TOKEN).saved ? (vault.get(TOKEN) ?? '').split(':')[0] : null;
      vault.set(TOKEN, token);
      if (old && old !== m[1]) { db.exec('UPDATE members SET telegram_chat = NULL, telegram_name = NULL'); codes.clear(); offset = 0; }
      setSetting(db, 'telegram', JSON.stringify({ on: body.on === true, bot: me.username }));
      return {};
    }
    if (!vault.peek(TOKEN).saved && body.on === true) return { error: 'telegram_not_set_up' };
    setSetting(db, 'telegram', JSON.stringify({ ...config(), on: body.on === true }));
    return {};
  }

  function remove() {
    vault.remove(TOKEN);
    db.exec('UPDATE members SET telegram_chat = NULL, telegram_name = NULL');
    codes.clear();
    setSetting(db, 'telegram', '{"on":false}');
  }

  // A code for one member. A new one replaces any code they had.
  function startLink(memberId) {
    const bot = status().bot;
    if (!bot) return { error: 'telegram_not_set_up' };
    for (const [c, v] of codes) if (v.memberId === memberId) codes.delete(c);
    const code = Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
    const until = now() + CODE_MS;
    codes.set(code, { memberId, until });
    listen();
    return { code, until, url: `https://t.me/${bot}?start=${code}`, bot };
  }

  function unlink(memberId) {
    db.prepare('UPDATE members SET telegram_chat = NULL, telegram_name = NULL WHERE id = ?').run(memberId);
  }

  // Only "/start CODE" in a private chat counts. Anything else, from anyone, is dropped unread.
  async function handle(msg) {
    if (msg?.chat?.type !== 'private' || typeof msg.text !== 'string') return;
    const code = msg.text.match(/^\/start\s+([A-Za-z0-9]{8})$/)?.[1]?.toUpperCase();
    const want = code && codes.get(code);
    if (!want || want.until < now()) return;
    codes.delete(code);
    const member = db.prepare('SELECT id, name FROM members WHERE id = ?').get(want.memberId);
    if (!member) return;
    const name = String(msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 40);
    db.prepare('UPDATE members SET telegram_chat = ?, telegram_name = ? WHERE id = ?').run(String(msg.chat.id), name, member.id);
    onLinked(member, name);
    await call('sendMessage', { chat_id: msg.chat.id, text: `Linked. ${homeName()} will send notices for ${member.name} here.` }).catch(() => {});
  }

  // Long-polls the bot only while a code is waiting; a failure waits a little and tries again.
  async function listen() {
    if (polling) return;
    polling = true;
    try {
      for (;;) {
        for (const [c, v] of codes) if (v.until < now()) codes.delete(c);
        if (!codes.size) break;
        try {
          const updates = await call('getUpdates', { offset, timeout: POLL_S, allowed_updates: ['message'] });
          for (const u of Array.isArray(updates) ? updates : []) {
            if (Number.isSafeInteger(u.update_id)) offset = Math.max(offset, u.update_id + 1);
            await handle(u.message);
          }
        } catch (err) {
          record(err.code);
          await wait(5000);
        }
      }
    } finally { polling = false; }
  }

  const send = ({ chat, text }) => call('sendMessage', { chat_id: chat, text, disable_web_page_preview: true });
  const out = outbox(send, (code) => record(code === 'send_failed' ? 'telegram_failed' : code === 'too_many' ? 'telegram_too_many' : code), { now });
  addSink(db, (n) => {
    if (!config().on || !allowed(db, n, 'telegram', now())) return;
    for (const { telegram_chat: chat } of recipients(db, n, 'telegram_chat IS NOT NULL')) {
      out.push({ chat, text: `${n.level === 'alert' ? '⚠ ' : ''}${n.title}\n${n.body}\n\n${homeName()}`.slice(0, 1000) });
    }
    out.drain();
  });

  // A test goes to the admin who asked, if their own Telegram is linked.
  async function test(memberId) {
    const chat = db.prepare('SELECT telegram_chat FROM members WHERE id = ?').get(memberId)?.telegram_chat;
    if (!chat) return { error: 'no_telegram' };
    try {
      await send({ chat, text: `This is a test from ${homeName()}. Notices for you will arrive like this.` });
      record(null);
      return {};
    } catch (err) {
      record(err.code);
      return { error: err.code };
    }
  }

  return { status, save, remove, startLink, unlink, test, idle: () => out.idle() && !polling };
}
