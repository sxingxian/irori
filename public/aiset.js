// Settings, AI: the ordered list of providers, each with its server or key (write-only), and the rules
// for what the AI may see and do. Nothing is saved until Save; the hub checks everything again.
import { $, api, esc, toast, MESSAGES } from './ui.js';

const SAY = {
  ...MESSAGES,
  bad_server: 'Use the server’s address, like http://192.168.1.20:11434.',
  bad_model: 'Type the model’s name, like llama3.1:8b or claude-haiku-5-5.',
  bad_price: 'Prices are US$ per million tokens, from 0 to 1000.',
  bad_key: 'That key has characters a key can’t have. Copy it again.',
  bad_cap: 'Use a whole number from 0 to 500.',
  bad_list: 'Eight providers is the most.',
  ai_no_key: 'Add the key first, then Save.',
  ai_not_set_up: 'Add the address and model first, then Save.',
  ai_unreachable: 'Couldn’t reach it. Check the address, or the hub’s internet.',
  ai_bad_key: 'It refused the key. Copy it again from the provider.',
  ai_bad_model: 'It doesn’t know that model. Check the name.',
  ai_busy: 'It’s busy or over its own limit. Try again in a minute.',
  ai_refused: 'It declined to answer the test.',
  ai_failed: 'It answered with an error. Check the model and try again.',
  vault_locked: 'Saved keys are locked on the hub. Put the recovery key back first (Settings, Security).',
};
const say = (c) => SAY[c] ?? 'That did not work. Try again.';
const NAMES = { local: 'Local model', compat: 'OpenAI-compatible server', anthropic: 'Anthropic Claude', openai: 'OpenAI', gemini: 'Google Gemini' };
const NOTE = { local: 'Ollama or LM Studio, on the hub or a second box', compat: 'vLLM, LocalAI, OpenRouter or similar' };
const CLOUD = new Set(['anthropic', 'openai', 'gemini']);
const SEE = [['states', 'Device states and the Needs you list'], ['cal', 'Calendar event titles and times'], ['todo', 'To-do items'], ['who', 'Who is home and in which room', 'Location is sensitive. Off unless you turn it on.']];
const USE = [['brief', 'The Now screen briefing'], ['qa', 'General questions'], ['notes', 'Summaries of notes']];
const UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';
const DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
const BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg>';

let cfg = null, pick = 0, onRefused = () => {};
const sw = (on, label, data) => `<button class="switch" type="button" role="switch" aria-checked="${on}" aria-label="${esc(label)}" ${data}></button>`;

export async function loadAi(refused) {
  onRefused = refused;
  const r = await api('GET', '/api/ai');
  if (r.error === 'admin_required') return onRefused();
  if (r.status !== 200) return;
  cfg = r.ai;
  pick = Math.min(pick, Math.max(cfg.list.length - 1, 0));
  draw();
}

function state(p) {
  if (!p.ready) return CLOUD.has(p.k) ? (p.keySaved ? 'Needs a model' : 'Needs a key') : 'Needs an address and model';
  return [p.on ? 'On' : 'Off', p.keyEnd && `key ends ${p.keyEnd}`, CLOUD.has(p.k) && !p.known && p.pin == null && 'price unknown'].filter(Boolean).join(' · ');
}

function draw() {
  $('#aiList').innerHTML = cfg.list.length ? cfg.list.map((p, i) => `<div class="r${i === pick ? ' sel' : ''}">
    <button class="txt pick" type="button" data-pick="${i}">${i + 1}. ${esc(p.name ?? NAMES[p.k])}<small>${esc(state(p))}</small></button>
    <div class="acts tight"><button class="pill ib" type="button" data-up="${i}" aria-label="Move up" title="Move up" ${i ? '' : 'disabled'}>${UP}</button><button class="pill ib" type="button" data-down="${i}" aria-label="Move down" title="Move down" ${i < cfg.list.length - 1 ? '' : 'disabled'}>${DOWN}</button>${sw(p.on, `Use ${p.name ?? NAMES[p.k]}`, `data-on="${i}"`)}</div></div>`).join('')
    : '<p class="empty">None yet. Add a local model, or a cloud provider with this home’s own key.</p>';
  $('#aiNone').hidden = cfg.live;
  const p = cfg.list[pick];
  $('#aiDetail').innerHTML = p ? `<h2>${esc(NAMES[p.k])}</h2>${NOTE[p.k] ? `<p class="meta">${NOTE[p.k]}</p>` : ''}
    ${p.k === 'local' || p.k === 'compat' ? `<label class="lbl" for="aiUrl">Address</label><input class="f" id="aiUrl" maxlength="200" spellcheck="false" placeholder="http://192.168.1.20:11434" value="${esc(p.url ?? '')}">` : ''}
    ${p.k !== 'local' ? `<label class="lbl" for="aiKey">${p.k === 'compat' ? 'Key, if it needs one' : 'API key'}</label><input class="f" id="aiKey" type="password" maxlength="300" autocomplete="off" spellcheck="false" placeholder="${p.keySaved ? (p.keyEnd ? `Saved, ends in ${esc(p.keyEnd)}` : 'Saved') : 'Paste the key'}"><p class="meta">Stored encrypted on the hub and never shown again.</p>` : ''}
    <label class="lbl" for="aiModel">Model</label><input class="f" id="aiModel" maxlength="100" spellcheck="false" placeholder="${p.k === 'anthropic' ? 'claude-haiku-5-5' : p.k === 'local' ? 'llama3.1:8b' : 'Model name'}" value="${esc(p.model ?? '')}">
    ${CLOUD.has(p.k) || p.k === 'compat' ? `<div class="grid2"><div><label class="lbl" for="aiPin">Price in, US$ per million tokens</label><input class="f num" id="aiPin" inputmode="decimal" value="${p.pin ?? ''}" placeholder="${p.known ? 'Known' : ''}"></div><div><label class="lbl" for="aiPout">Price out, US$ per million tokens</label><input class="f num" id="aiPout" inputmode="decimal" value="${p.pout ?? ''}" placeholder="${p.known ? 'Known' : ''}"></div></div><p class="meta">${p.known ? 'irori knows this model’s price. Type one only to override it.' : 'Needed for the spend limit. Without it, this provider isn’t used while a limit is set.'}</p>` : ''}
    <div class="acts"><button class="pill" type="button" id="aiTest">Test</button><button class="pill ib" type="button" id="aiDel" aria-label="Remove ${esc(NAMES[p.k])}" title="Remove">${BIN}</button></div><p class="meta" id="aiTestOut" aria-live="polite"></p>` : '<h2>No provider picked</h2><p class="meta">Pick one on the left to set it up, or add one.</p>';
  $('#aiSee').innerHTML = SEE.map(([k, l, n]) => `<div class="r"><div class="txt">${l}${n ? `<small>${n}</small>` : ''}</div>${sw(cfg.see[k], l, `data-see="${k}"`)}</div>`).join('')
    + '<div class="r"><div class="txt">Camera images and sound<small>Never sent to any AI.</small></div><span class="tag">Never</span></div>';
  $('#aiUse').innerHTML = USE.map(([k, l]) => `<div class="r"><div class="txt">${l}</div>${sw(cfg.use[k], l, `data-use="${k}"`)}</div>`).join('')
    + `<div class="r"><div class="txt">Children can ask general questions</div>${sw(cfg.kids, 'Children can ask general questions', 'data-kids')}</div>`;
  $('#aiOff').value = cfg.offline;
  $('#aiCap').value = cfg.cap;
  const s = cfg.spend;
  $('#aiSpend').textContent = `Spent this month: about US$${s.usd.toFixed(2)} of ${cfg.cap}. ${cfg.cap === 0 ? 'A limit of 0 keeps the AI on local models only. ' : ''}Counted from what each provider reports.`;
}

// The open provider's fields go into cfg before anything else redraws the page.
function keep() {
  const p = cfg?.list[pick];
  if (!p) return;
  const v = (id) => $(`#${id}`)?.value.trim();
  if ($('#aiUrl')) p.url = v('aiUrl');
  if ($('#aiKey')?.value) p.key = $('#aiKey').value;
  if ($('#aiModel')) p.model = v('aiModel');
  if ($('#aiPin')) { p.pin = v('aiPin') === '' ? null : v('aiPin'); p.pout = v('aiPout') === '' ? null : v('aiPout'); }
}

async function save(quiet) {
  keep();
  const body = { list: cfg.list.map(({ id, k, on, url, model, key, pin, pout }) => ({ id, k, on, url, model, key, pin, pout })), see: cfg.see, use: cfg.use, kids: cfg.kids, offline: $('#aiOff').value, cap: Number($('#aiCap').value) };
  const r = await api('PUT', '/api/ai', body);
  if (r.error === 'admin_required') return onRefused();
  if (r.status !== 200) { toast(say(r.error)); return false; }
  cfg = r.ai;
  draw();
  if (!quiet) toast('AI settings saved');
  return true;
}

export function startAiSettings() {
  $('#aiAdd').addEventListener('click', () => {
    keep();
    if (cfg.list.length >= 8) return toast(say('bad_list'));
    const k = $('#aiKind').value;
    cfg.list.push({ k, on: true, name: NAMES[k], ready: false });
    pick = cfg.list.length - 1;
    draw();
    $('#aiUrl, #aiKey')?.focus();
  });
  $('#v-settings').addEventListener('click', async (e) => {
    if (!cfg || !e.target.closest('[data-panel="ai"]')) return;
    const t = e.target.closest('button');
    if (!t) return;
    const at = (n) => Number(t.dataset[n]);
    if ('pick' in t.dataset) { keep(); pick = at('pick'); return draw(); }
    if ('up' in t.dataset || 'down' in t.dataset) {
      keep();
      const i = 'up' in t.dataset ? at('up') : at('down'), j = 'up' in t.dataset ? i - 1 : i + 1;
      [cfg.list[i], cfg.list[j]] = [cfg.list[j], cfg.list[i]];
      pick = j;
      return draw();
    }
    if ('on' in t.dataset) { keep(); cfg.list[at('on')].on = !cfg.list[at('on')].on; return draw(); }
    if ('see' in t.dataset) { cfg.see[t.dataset.see] = !cfg.see[t.dataset.see]; return t.setAttribute('aria-checked', cfg.see[t.dataset.see]); }
    if ('use' in t.dataset) { cfg.use[t.dataset.use] = !cfg.use[t.dataset.use]; return t.setAttribute('aria-checked', cfg.use[t.dataset.use]); }
    if ('kids' in t.dataset) { cfg.kids = !cfg.kids; return t.setAttribute('aria-checked', cfg.kids); }
    if (t.id === 'aiDel') { cfg.list.splice(pick, 1); pick = Math.max(0, pick - 1); draw(); return toast('Removed. Save to keep the change.'); }
    if (t.id === 'aiSave') return save();
    if (t.id === 'aiTest') {
      // A test runs on what is saved, so save first.
      if (!(await save(true))) return;
      const p = cfg.list[pick];
      $('#aiTestOut').textContent = 'Asking…';
      const r = await api('POST', `/api/ai/${p.id}/test`, {});
      if (r.ai) { cfg = r.ai; draw(); }
      $('#aiTestOut').textContent = r.reply != null ? `Answered in ${(r.ms / 1000).toFixed(1)} s: “${r.reply}”` : say(r.error);
    }
  });
}
