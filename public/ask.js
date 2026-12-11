import { $, api, esc, MESSAGES } from './ui.js';

/* The typed Ask box. The hub answers: house commands and questions by fixed rules with this
   person's rights, anything else through the AI when Settings allow. Replies are plain text. */

const SAY = { ...MESSAGES, too_many: 'That’s a lot of questions at once. Wait a minute.', bad_text: 'Ask in up to 200 characters.', not_allowed: 'Asking isn’t available on the Guest screen.' };
const NOTE = 'Try “turn off the kitchen lights”, “who’s home” or “is anything open”. Questions about the world use AI if this home set it up.';
const talk = []; // this screen's last few exchanges, cleared when the person changes

function draw() {
  $('#askTalk').innerHTML = talk.map((t) => `<p class="q">${esc(t.q)}</p><p class="a">${esc(t.a)}${t.by === 'ai' ? '<small>Answered by AI</small>' : ''}</p>`).join('');
  $('#askTalk').scrollTop = 1e6;
}
function open() { $('#askSheet').hidden = false; $('#askNote').textContent = NOTE; $('#askIn').focus(); }
function close() { $('#askSheet').hidden = true; $('#askBtn').focus(); }

export function askFor(profile) {
  talk.length = 0;
  draw();
  $('#askBtn').hidden = profile.role === 'guest';
  if (profile.role === 'guest') $('#askSheet').hidden = true;
}

export function startAsk() {
  $('#askBtn').addEventListener('click', open);
  $('#askClose').addEventListener('click', close);
  $('#askSheet').addEventListener('click', (e) => { if (e.target.id === 'askSheet') close(); });
  $('#askSheet').addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  $('#askForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('#askIn').value.trim();
    if (!q) return;
    $('#askIn').value = '';
    const t = { q, a: '…' };
    talk.push(t); if (talk.length > 6) talk.shift();
    draw();
    const r = await api('POST', '/api/ask', { text: q });
    t.a = r.status === 200 ? r.say : SAY[r.error] ?? 'That did not work. Try again.';
    t.by = r.by;
    draw();
  });
}
