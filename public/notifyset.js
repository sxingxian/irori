// Settings, Notifications: the home's own mail server and Telegram bot. And each member's email and
// linked Telegram, in Settings, Members. Passwords and tokens are write-only.
import { $, api, esc, toast, MESSAGES } from './ui.js';

const SAY = {
  smtp_bad_server: 'Type the mail server’s name, like smtp.gmail.com.',
  smtp_bad_port: 'Use a port from 1 to 65535. Most providers use 587 or 465.',
  smtp_bad_user: 'That user name or password is too long.',
  bad_quiet_hours: 'Pick two different times for quiet hours.',
  bad_email: 'That doesn’t look like an email address.',
  no_email: 'Add your own email in Members first. The test goes to you.',
  smtp_not_set_up: 'Save the mail server first.',
  smtp_no_tls: 'That server won’t encrypt the connection, so nothing was sent. Try port 465 or 587.',
  smtp_bad_certificate: 'The server’s certificate didn’t check out, so nothing was sent.',
  smtp_auth_failed: 'The server refused the user name or password. With Gmail or Outlook, use an app password.',
  smtp_refused: 'The server refused the message. Check that the From address is yours.',
  smtp_unreachable: 'Couldn’t reach the mail server. Check its name and port.',
  smtp_failed: 'The mail server stopped part way. Try again.',
  smtp_too_many: 'Over 30 emails in an hour, so the rest were held back.',
  telegram_bad_token: 'Telegram didn’t accept that token. Copy it again from @BotFather.',
  telegram_not_set_up: 'Set up the Telegram bot in Notifications first.',
  telegram_unreachable: 'Couldn’t reach Telegram. Check the hub’s internet.',
  telegram_in_use: 'Another app is reading this bot’s messages. Give the hub a bot of its own.',
  telegram_blocked: 'Telegram says the chat was closed. Link it again from Members.',
  telegram_too_many: 'Telegram asked the hub to slow down. Try again in a minute.',
  telegram_failed: 'Telegram didn’t take the message. Try again.',
  no_telegram: 'Link your own Telegram in Members first. The test goes to you.',
  vault_locked: 'Saved keys are locked on the hub. Put the recovery key back first (Settings, Security).',
};
const say = (code) => SAY[code] ?? MESSAGES[code] ?? 'That did not work. Try again.';
const whenFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

let contacts = [];
let bot = null; // the home's Telegram bot, once set up
let linking = null; // { id, until, timer } while a member's link code waits
let onRefused = () => {};

const flip = (sw) => sw.setAttribute('aria-checked', sw.getAttribute('aria-checked') !== 'true');
const isOn = (sw) => sw.getAttribute('aria-checked') === 'true';

async function call(method, path, body) {
  const r = await api(method, path, body);
  if (r.error === 'admin_required') { toast(MESSAGES.admin_required); onRefused(); }
  return r;
}

function showMail(e) {
  $('#mailOn').setAttribute('aria-checked', e.on);
  $('#mailHost').value = e.host;
  $('#mailPort').value = e.port;
  $('#mailUser').value = e.user;
  $('#mailFrom').value = e.from;
  $('#mailPass').value = '';
  $('#mailPass').placeholder = !e.passwordSaved ? 'App password' : e.passwordEnd ? `Saved, ends in ${e.passwordEnd}` : 'Saved';
  $('#mailState').textContent = e.lastError ? `Last try didn’t send. ${say(e.lastError)}`
    : e.lastSentAt ? `Last email sent ${whenFmt.format(e.lastSentAt)}.` : 'Nothing sent yet.';
}

// Settings opened on Members or Notifications: load the mail server and everyone's address.
export async function loadNotify(refused) {
  onRefused = refused;
  const r = await call('GET', '/api/notify');
  if (r.status !== 200) return;
  contacts = r.contacts;
  showMail(r.email);
  showTg(r.telegram);
  showRules(r.rules);
  fillContact();
}

function showRules(r) {
  $('#ruleList').innerHTML = r.kinds.map((k) => `<div class="r rule"><div class="txt">${esc(k.name)}<small>To ${esc(k.to)}${k.critical ? ' · ignores quiet hours' : ''}</small></div>
   <div class="tabs" role="group" aria-label="${esc(k.name)}: where it goes"><button class="pill" type="button" aria-pressed="true" disabled>App</button>${['email', 'telegram'].map((c) => `<button class="pill" type="button" data-rule="${esc(k.kind)}.${c}" aria-pressed="${k[c]}">${c === 'email' ? 'Email' : 'Telegram'}</button>`).join('')}</div></div>`).join('');
  $('#quietOn').setAttribute('aria-checked', r.quiet.on);
  $('#quietFrom').value = r.quiet.from;
  $('#quietTo').value = r.quiet.to;
}

async function saveRules() {
  const kinds = {};
  for (const b of document.querySelectorAll('#ruleList [data-rule]')) {
    const [kind, c] = b.dataset.rule.split('.');
    (kinds[kind] ??= {})[c] = b.getAttribute('aria-pressed') === 'true';
  }
  const r = await call('PUT', '/api/notify/rules', { kinds, quiet: { on: isOn($('#quietOn')), from: $('#quietFrom').value, to: $('#quietTo').value } });
  if (r.status === 200) { showRules(r.rules); toast('Saved.'); }
  else if (r.error !== 'admin_required') toast(say(r.error));
}

function showTg(t) {
  bot = t.bot;
  $('#tgBot').hidden = !bot;
  $('#tgBotName').textContent = bot ? `@${bot}` : '';
  $('#tgOn').setAttribute('aria-checked', t.on);
  $('#tgToken').value = '';
  $('#tgToken').required = !bot;
  $('#tgToken').placeholder = bot ? 'Saved. Paste a new one to change bots' : '123456789:AA…';
  $('#tgTest').disabled = !bot;
  $('#tgState').textContent = t.lastError ? `Last try didn’t send. ${say(t.lastError)}`
    : t.lastSentAt ? `Last message sent ${whenFmt.format(t.lastSentAt)}.` : bot ? 'Nothing sent yet.' : '';
}

async function saveTg() {
  const r = await call('PUT', '/api/notify/telegram', { on: isOn($('#tgOn')), token: $('#tgToken').value });
  if (r.status === 200) { contacts = r.contacts; showTg(r.telegram); }
  else if (r.error !== 'admin_required') toast(say(r.error));
  return r.status === 200;
}

async function saveMail() {
  const r = await call('PUT', '/api/notify/email', {
    on: isOn($('#mailOn')), host: $('#mailHost').value, port: Number($('#mailPort').value),
    user: $('#mailUser').value, password: $('#mailPass').value, from: $('#mailFrom').value,
  });
  if (r.status === 200) showMail(r.email);
  else if (r.error !== 'admin_required') toast(say(r.error));
  return r.status === 200;
}

/* ---------- Each member's email, inside the member detail in Settings, Members */

let shownFor = null;
export function contactHtml(id) {
  shownFor = id;
  const c = contacts.find((x) => x.id === id) ?? { id, email: '', notifyEmail: false, telegram: null, phones: 0 };
  return `<h3>Notices</h3>
   <p class="meta">In the app is always on, also on phones they turn it on for. Email and Telegram go through the home’s own mail server and bot, set in Notifications.</p>
   <label class="lbl" for="mEmail">Email address</label>
   <input class="f" id="mEmail" type="email" maxlength="200" autocomplete="off" spellcheck="false" value="${esc(c.email)}">
   <div class="r"><div class="txt">Email them notices<small>Only notices meant for them, never repeats.</small></div><button class="switch" type="button" role="switch" aria-checked="${c.notifyEmail}" aria-label="Email them notices" id="mMail"></button></div>
   <div id="mTg">${tgHtml(c)}</div>
   <div id="mPush">${phonesHtml(c)}</div>`;
}
function fillContact() {
  const c = contacts.find((x) => x.id === shownFor);
  if (!c || !$('#mEmail')) return;
  $('#mEmail').value = c.email;
  $('#mMail').setAttribute('aria-checked', c.notifyEmail);
  $('#mTg').innerHTML = tgHtml(c);
  $('#mPush').innerHTML = phonesHtml(c);
}

// Phones are added by the person on the phone itself; a lost one is turned off here.
const phonesHtml = (c) => `<div class="r"><div class="txt">Phone notifications: ${c.phones ? `${c.phones} device${c.phones === 1 ? '' : 's'}` : 'none'}<small>${c.phones ? 'Lost a phone? Turn them all off.' : 'They turn it on from their name in the menu, on their phone.'}</small></div>${c.phones ? '<div class="acts tight"><button class="pill" type="button" data-tg="phonesOff">Turn all off</button></div>' : ''}</div>`;

function tgHtml(c) {
  if (c.telegram) return `<div class="r"><div class="txt">Telegram: ${esc(c.telegram)}<small>Notices meant for them also go there.</small></div><div class="acts tight"><button class="pill" type="button" data-tg="unlink">Unlink</button></div></div>`;
  if (linking && linking.id === c.id) return `<div class="r tglink"><div class="txt">On their phone, tap Open in Telegram, or send this to @${esc(bot)}<p class="gcode num">/start ${esc(linking.code)}</p><small>Works once, for 10 minutes.</small></div><div class="acts tight"><a class="pill solid" href="${esc(linking.url)}" target="_blank" rel="noopener noreferrer">Open in Telegram</a></div></div>`;
  return `<div class="r"><div class="txt">Telegram: not linked<small>${bot ? 'They link it themselves with a one-time code.' : 'Set up the bot in Notifications first.'}</small></div>${bot ? '<div class="acts tight"><button class="pill" type="button" data-tg="link">Link</button></div>' : ''}</div>`;
}

// While a code waits, look every 3 s whether the person sent it.
function stopLinking() { if (linking) clearInterval(linking.timer); linking = null; }
async function tgAction(act) {
  const id = shownFor;
  if (act === 'phonesOff') {
    const r = await call('DELETE', `/api/members/${id}/push`);
    if (r.status !== 200) return r.error !== 'admin_required' && toast(say(r.error));
    contacts = r.contacts;
    toast('Phone notifications turned off on all their devices.');
    return fillContact();
  }
  if (act === 'unlink') {
    const r = await call('DELETE', `/api/members/${id}/telegram`);
    if (r.status !== 200) return r.error !== 'admin_required' && toast(say(r.error));
    contacts = r.contacts;
    return fillContact();
  }
  const r = await call('POST', `/api/members/${id}/telegram`);
  if (r.status !== 200) return r.error !== 'admin_required' && toast(say(r.error));
  stopLinking();
  linking = { id, ...r.link };
  linking.timer = setInterval(async () => {
    if (Date.now() > linking.until || !$('#mTg')) { stopLinking(); return fillContact(); }
    const n = await api('GET', '/api/notify');
    if (n.status !== 200) return stopLinking();
    contacts = n.contacts;
    const c = contacts.find((x) => x.id === linking?.id);
    if (c?.telegram) { const who = c.telegram; stopLinking(); fillContact(); toast(`Telegram linked: ${who}.`); }
  }, 3000);
  fillContact();
}
// Saved with the member's Save button. Unchanged fields send nothing.
export async function saveContact(id) {
  const c = contacts.find((x) => x.id === id) ?? { email: '', notifyEmail: false };
  const email = $('#mEmail').value.trim(), notifyEmail = isOn($('#mMail'));
  if (email === c.email && notifyEmail === c.notifyEmail) return true;
  const r = await call('PUT', `/api/members/${id}/contact`, { email, notifyEmail });
  if (r.status !== 200) { if (r.error !== 'admin_required') toast(say(r.error)); return false; }
  contacts = r.contacts;
  fillContact();
  return true;
}

export function startNotifySettings() {
  $('#mailOn').addEventListener('click', (e) => flip(e.currentTarget));
  $('#mailForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await saveMail()) toast('Email settings saved.');
  });
  $('#mailTest').addEventListener('click', async () => {
    if (!$('#mailForm').reportValidity() || !await saveMail()) return;
    $('#mailState').textContent = 'Sending a test…';
    const r = await call('POST', '/api/notify/email/test');
    if (r.email) showMail(r.email);
    if (r.status === 200) toast('Test sent to your own email. Check your inbox.');
    else if (r.error !== 'admin_required') toast(say(r.error));
  });
  $('#memDetail').addEventListener('click', (e) => {
    if (e.target.closest('#mMail')) flip($('#mMail'));
    const act = e.target.closest('[data-tg]')?.dataset.tg;
    if (act) tgAction(act);
  });
  $('#tgOn').addEventListener('click', (e) => flip(e.currentTarget));
  $('#quietOn').addEventListener('click', (e) => flip(e.currentTarget));
  $('#ruleList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rule]');
    if (b) b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true');
  });
  $('#ruleForm').addEventListener('submit', (e) => { e.preventDefault(); saveRules(); });
  $('#tgForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await saveTg()) toast('Telegram settings saved.');
  });
  $('#tgTest').addEventListener('click', async () => {
    if (!await saveTg()) return;
    const r = await call('POST', '/api/notify/telegram/test');
    if (r.telegram) showTg(r.telegram);
    if (r.status === 200) toast('Test sent to your Telegram.');
    else if (r.error !== 'admin_required') toast(say(r.error));
  });
  $('#tgDel').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!btn.dataset.armed) { // a second press confirms, instead of a dialog that would block the kiosk
      btn.dataset.armed = '1';
      btn.title = 'Press again to remove the bot and every link';
      toast('Press again to remove the bot. Everyone’s Telegram link goes too.');
      setTimeout(() => { delete btn.dataset.armed; btn.title = 'Remove'; }, 4000);
      return;
    }
    const r = await call('DELETE', '/api/notify/telegram');
    if (r.status === 200) { contacts = r.contacts; showTg(r.telegram); toast('Telegram bot removed.'); }
  });
}
