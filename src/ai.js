// AI providers: an ordered list the hub tries in turn, each with this home's own server or key.
// Keys live in the vault and never leave the hub. Cloud spend is counted per month from the token
// counts each provider reports, at prices the hub knows or an admin typed, and stops at the limit.
import { randomBytes } from 'node:crypto';
import { getSetting, setSetting } from './db.js';

export const KINDS = {
  local: { name: 'Local model', where: 'local', needs: 'url' }, // Ollama or LM Studio
  compat: { name: 'OpenAI-compatible server', where: 'local', needs: 'url' }, // vLLM, LocalAI, OpenRouter
  anthropic: { name: 'Anthropic Claude', where: 'cloud', needs: 'key', base: 'https://api.anthropic.com' },
  openai: { name: 'OpenAI', where: 'cloud', needs: 'key', base: 'https://api.openai.com' },
  gemini: { name: 'Google Gemini', where: 'cloud', needs: 'key', base: 'https://generativelanguage.googleapis.com' },
};
// US$ per million tokens [in, out], for models whose price the hub knows (Anthropic list prices, Nov 2026).
// Any other cloud model needs its prices typed in before a spend limit can hold.
export const PRICES = { 'claude-haiku-5-5': [0.1, 0.5], 'claude-sonnet-5-5': [2, 10], 'claude-opus-5-5': [4, 20] };
const SEE = ['states', 'cal', 'todo', 'who'], USE = ['brief', 'qa', 'notes'];
const DEFAULTS = { list: [], see: { states: true, cal: true, todo: false, who: false }, use: { brief: true, qa: true, notes: false }, kids: false, offline: 'local', cap: 10 };
const MAX = 8, TIMEOUT_MS = 30_000, MAX_REPLY = 256 * 1024;

const keyName = (id) => `ai_key:${id}`;
const fail = (code) => Object.assign(new Error(code), { code });

// A server on the home network: http or https, no password in the address, nothing after the host but a path.
export function cleanServer(raw) {
  if (typeof raw !== 'string' || raw.length > 200 || !URL.canParse(raw.trim())) return null;
  const u = new URL(raw.trim());
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}
const cleanModel = (m) => (typeof m === 'string' && /^[\w.:/@-]{1,100}$/.test(m.trim()) ? m.trim() : null);
const cleanPrice = (p) => (p === null || p === '' || p === undefined ? null : Number.isFinite(Number(p)) && Number(p) >= 0 && Number(p) <= 1000 ? Number(p) : undefined);

export function createAi(db, vault, { fetch = globalThis.fetch, now = () => Date.now() } = {}) {
  const read = () => ({ ...DEFAULTS, ...JSON.parse(getSetting(db, 'ai') ?? '{}') });
  const write = (c) => setSetting(db, 'ai', JSON.stringify(c));
  const month = () => new Date(now()).toISOString().slice(0, 7);
  const spend = () => { const s = JSON.parse(getSetting(db, 'ai_spend') ?? '{}'); return s.month === month() ? s : { month: month(), usd: 0, unpriced: 0 }; };
  const price = (p) => (p.pin != null && p.pout != null ? [p.pin, p.pout] : PRICES[p.model] ?? null);
  const ready = (p) => (KINDS[p.k].needs === 'key' ? vault.peek(keyName(p.id)).saved : !!p.url) && !!p.model;

  // What Settings shows. Keys only as their last four characters.
  function status() {
    const c = read();
    return {
      ...c,
      list: c.list.map((p) => {
        const k = vault.peek(keyName(p.id));
        return { ...p, name: KINDS[p.k].name, where: KINDS[p.k].where, keySaved: k.saved, keyEnd: k.last4 || null, ready: ready(p), known: !!PRICES[p.model] };
      }),
      spend: spend(),
      live: c.list.some((p) => p.on && ready(p)),
    };
  }

  // Saves the whole AI page: order, switches, addresses, models, prices, keys (write-only), and the rules.
  function save(body = {}) {
    if (vault.locked) return { error: 'vault_locked' };
    const c = read(), old = new Map(c.list.map((p) => [p.id, p]));
    if (!Array.isArray(body.list) || body.list.length > MAX) return { error: 'bad_list' };
    const list = [], keys = [];
    for (const x of body.list) {
      const was = typeof x?.id === 'string' ? old.get(x.id) : null;
      const k = was?.k ?? x?.k;
      if (!KINDS[k]) return { error: 'bad_kind' };
      const p = { id: was?.id ?? randomBytes(6).toString('hex'), k, on: x.on === true };
      if (KINDS[k].needs === 'url' || k === 'compat') {
        p.url = x.url ? cleanServer(x.url) : null;
        if (x.url && !p.url) return { error: 'bad_server' };
      }
      p.model = x.model ? cleanModel(x.model) : null;
      if (x.model && !p.model) return { error: 'bad_model' };
      if (KINDS[k].where === 'cloud' || k === 'compat') {
        p.pin = cleanPrice(x.pin); p.pout = cleanPrice(x.pout);
        if (p.pin === undefined || p.pout === undefined) return { error: 'bad_price' };
      }
      if (typeof x.key === 'string' && x.key.trim()) {
        const key = x.key.trim();
        if (key.length > 300 || !/^[\x21-\x7e]+$/.test(key)) return { error: 'bad_key' };
        keys.push([p.id, key]);
      }
      list.push(p);
    }
    const flags = (src, names, was) => Object.fromEntries(names.map((n) => [n, typeof src?.[n] === 'boolean' ? src[n] : was[n]]));
    const cap = body.cap === undefined ? c.cap : Number(body.cap);
    if (!Number.isInteger(cap) || cap < 0 || cap > 500) return { error: 'bad_cap' };
    const offline = body.offline === undefined ? c.offline : body.offline;
    if (!['local', 'rules'].includes(offline)) return { error: 'bad_offline' };
    for (const [id, key] of keys) vault.set(keyName(id), key);
    for (const id of old.keys()) if (!list.some((p) => p.id === id)) vault.remove(keyName(id));
    write({ list, see: flags(body.see, SEE, c.see), use: flags(body.use, USE, c.use), kids: typeof body.kids === 'boolean' ? body.kids : c.kids, offline, cap });
    return { changed: list.length !== old.size || keys.length > 0 };
  }

  // One provider, one request. Returns { text, tokens: [in, out] } or throws with a code.
  async function call(p, { system, messages, maxTokens }) {
    const kind = KINDS[p.k], key = kind.needs === 'key' || p.k === 'compat' ? vault.get(keyName(p.id)) : null;
    if (kind.needs === 'key' && !key) throw fail('ai_no_key');
    let url, headers = { 'content-type': 'application/json' }, body;
    if (p.k === 'anthropic') {
      url = `${kind.base}/v1/messages`;
      headers = { ...headers, 'x-api-key': key, 'anthropic-version': '2023-06-01' };
      body = { model: p.model, max_tokens: maxTokens, system, messages, output_config: { effort: 'low' } };
    } else if (p.k === 'gemini') {
      url = `${kind.base}/v1beta/models/${encodeURIComponent(p.model)}:generateContent`;
      headers = { ...headers, 'x-goog-api-key': key };
      body = { systemInstruction: { parts: [{ text: system }] }, contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { maxOutputTokens: maxTokens } };
    } else {
      url = `${p.k === 'openai' ? kind.base : p.url}/v1/chat/completions`;
      if (key) headers.authorization = `Bearer ${key}`;
      body = { model: p.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...messages] };
    }
    let r;
    try { r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { throw fail('ai_unreachable'); }
    const raw = await r.text().catch(() => '');
    if (r.status === 401 || r.status === 403) throw fail('ai_bad_key');
    if (r.status === 404) throw fail('ai_bad_model');
    if (r.status === 429) throw fail('ai_busy');
    if (!r.ok || raw.length > MAX_REPLY) throw fail('ai_failed');
    let j;
    try { j = JSON.parse(raw); } catch { throw fail('ai_failed'); }
    if (p.k === 'anthropic') {
      if (j.stop_reason === 'refusal') throw fail('ai_refused');
      return { text: (j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''), tokens: [j.usage?.input_tokens ?? 0, j.usage?.output_tokens ?? 0] };
    }
    if (p.k === 'gemini') return { text: (j.candidates?.[0]?.content?.parts ?? []).map((x) => x.text ?? '').join(''), tokens: [j.usageMetadata?.promptTokenCount ?? 0, j.usageMetadata?.candidatesTokenCount ?? 0] };
    return { text: String(j.choices?.[0]?.message?.content ?? ''), tokens: [j.usage?.prompt_tokens ?? 0, j.usage?.completion_tokens ?? 0] };
  }

  function count(p, [tin, tout]) {
    const s = spend(), pr = price(p);
    if (KINDS[p.k].where !== 'cloud' && !pr) return;
    if (pr) s.usd = Math.round((s.usd + (tin * pr[0] + tout * pr[1]) / 1e6) * 1e6) / 1e6; else s.unpriced += 1;
    setSetting(db, 'ai_spend', JSON.stringify(s));
  }
  // Local servers always may answer. Cloud ones stop at the month's limit (0 means local only),
  // and are skipped while their price is unknown, since then the limit couldn't hold.
  function allowed(p, c) {
    if (KINDS[p.k].where !== 'cloud') return true;
    return c.cap > 0 && !!price(p) && spend().usd < c.cap;
  }

  // Tries each switched-on provider in order. Resolves { text, by } or { error } when none answered;
  // then the caller falls back to fixed sentences.
  async function ask({ system, messages, maxTokens = 400 }) {
    if (vault.locked) return { error: 'vault_locked' };
    const c = read();
    let last = 'ai_off', offline = false;
    for (const p of c.list) {
      if (!p.on || !ready(p)) continue;
      if (offline && c.offline === 'rules') break;
      if (!allowed(p, c)) { last = 'ai_over_limit'; continue; }
      try {
        const r = await call(p, { system, messages, maxTokens });
        count(p, r.tokens);
        return { text: r.text.slice(0, 4000), by: p.id };
      } catch (err) {
        last = err.code ?? 'ai_failed';
        if (last === 'ai_unreachable' && KINDS[p.k].where === 'cloud') offline = true;
      }
    }
    return { error: last };
  }

  // Settings' Test button: one short request to one provider, with how long it took.
  async function test(id) {
    const p = read().list.find((x) => x.id === id);
    if (!p) return { error: 'not_found' };
    if (!ready(p)) return { error: KINDS[p.k].needs === 'key' ? 'ai_no_key' : 'ai_not_set_up' };
    const t = now();
    try {
      const r = await call(p, { system: 'Reply with one short sentence.', messages: [{ role: 'user', content: 'Say hello to the household.' }], maxTokens: 60 });
      count(p, r.tokens);
      return { reply: r.text.slice(0, 200), ms: now() - t };
    } catch (err) { return { error: err.code ?? 'ai_failed' }; }
  }

  return { status, save, ask, test, settings: read };
}
