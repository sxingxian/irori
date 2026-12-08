// Settings, Notifications: the home's own mail server. And each member's email, in Settings, Members.
// The password is write-only: the hub only ever shows its last 4 characters.
import { $, api, esc, toast, MESSAGES } from './ui.js';

const SAY = {
  smtp_bad_server: 'Type the mail server’s name, like smtp.gmail.com.',
  smtp_bad_port: 'Use a port from 1 to 65535. Most providers use 587 or 465.',
  smtp_bad_user: 'That user name or password is too long.',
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
  vault_locked: 'Saved keys are locked on the hub. Put the recovery key back first (Settings, Security).',
};
const say = (code) => SAY[code] ?? MESSAGES[code] ?? 'That did not work. Try again.';
const whenFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

let contacts = [];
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
  fillContact();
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
  const c = contacts.find((x) => x.id === id) ?? { email: '', notifyEmail: false };
  return `<h3>Notices</h3>
   <p class="meta">In the app is always on. Email goes through the home’s mail server, set in Notifications.</p>
   <label class="lbl" for="mEmail">Email address</label>
   <input class="f" id="mEmail" type="email" maxlength="200" autocomplete="off" spellcheck="false" value="${esc(c.email)}">
   <div class="r"><div class="txt">Email them notices<small>Only notices meant for them, never repeats.</small></div><button class="switch" type="button" role="switch" aria-checked="${c.notifyEmail}" aria-label="Email them notices" id="mMail"></button></div>`;
}
function fillContact() {
  const c = contacts.find((x) => x.id === shownFor);
  if (!c || !$('#mEmail')) return;
  $('#mEmail').value = c.email;
  $('#mMail').setAttribute('aria-checked', c.notifyEmail);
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
  $('#memDetail').addEventListener('click', (e) => { if (e.target.closest('#mMail')) flip($('#mMail')); });
}
