// Sidecar API proxy (Cloud Functions for Firebase).
// The browser never sees your API keys. They live in Secret Manager and are
// only used here. The live AI mode needs an access code; Simulation mode needs nothing.
//
//   POST /api/anthropic  { system, message, code }
//   POST /api/openai     { system, message, code }
//   GET  /api/health

const crypto = require('node:crypto');
const { onRequest } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');
const SIDECAR_ACCESS_CODE = defineSecret('SIDECAR_ACCESS_CODE');
// One recruiter code shared by every portfolio demo (set by install-recruiter-demos.ps1)
const RECRUITER_DEMO_CODE = defineSecret('RECRUITER_DEMO_CODE');

// at most 2 copies running at once, which keeps the cost predictable
setGlobalOptions({ region: 'us-central1', maxInstances: 2 });

// AI SAVER: the cheapest model of each company. Change them in functions/.env if you ever need to.
const MODELS = {
  anthropic: process.env.SIDECAR_ANTHROPIC_MODEL || 'claude-haiku-5-5',
  openai: process.env.SIDECAR_OPENAI_MODEL || 'gpt-4o-mini',
};
const MAX_ANSWER_TOKENS = 600; // one spoken paragraph needs far less than this
// Hard monthly cap in US$. When it is used up, live AI pauses until the 1st; Simulation mode still works.
const MONTHLY_CAP_USD = Number(process.env.SIDECAR_MONTHLY_CAP_USD || 1);
// Estimated US$ per million tokens (change in functions/.env if the price pages differ).
const PRICE = {
  anthropic: { in: Number(process.env.SIDECAR_PRICE_ANTHROPIC_IN || 1), out: Number(process.env.SIDECAR_PRICE_ANTHROPIC_OUT || 5), cacheRead: 0.1, cacheWrite: 1.25 },
  openai: { in: 0.15, out: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
};
const CACHE_DAYS = 30;
const MAX_CHARS = 60000; // per field, about 15k tokens
const LIMIT = 15; // requests per person...
const WINDOW_MS = 10 * 60 * 1000; // ...every 10 minutes
const hits = new Map();

const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function sameCode(given, expected) {
  const a = Buffer.from(norm(given));
  const b = Buffer.from(norm(expected));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- AI SAVER: answer memory + monthly budget (stored in Firestore) ----------
let db = null;
function firestore() {
  if (!db) { if (!getApps().length) initializeApp(); db = getFirestore(); }
  return db;
}
const monthKey = () => new Date().toISOString().slice(0, 7);
const cacheKey = (provider, model, system, message) =>
  crypto.createHash('sha256').update(JSON.stringify([provider, model, system, message])).digest('hex');

async function cachedAnswer(key) {
  try {
    const snap = await firestore().collection('sidecar_cache').doc(key).get();
    if (!snap.exists) return null;
    const d = snap.data();
    if (Date.now() - d.at > CACHE_DAYS * 864e5) return null;
    return d.body;
  } catch (e) { console.warn('[sidecar] cache read skipped:', e.message); return null; }
}
async function rememberAnswer(key, body) {
  try { await firestore().collection('sidecar_cache').doc(key).set({ body, at: Date.now() }); }
  catch (e) { console.warn('[sidecar] cache write skipped:', e.message); }
}
async function spentThisMonth() {
  try {
    const snap = await firestore().collection('sidecar_budget').doc(monthKey()).get();
    return snap.exists ? Number(snap.data().spent_usd || 0) : 0;
  } catch (e) { console.warn('[sidecar] budget read skipped:', e.message); return 0; }
}
function costOf(provider, json) {
  const p = PRICE[provider];
  const u = json && json.usage;
  if (!u) return 0;
  if (provider === 'anthropic') {
    return ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out +
      (u.cache_read_input_tokens || 0) * p.cacheRead + (u.cache_creation_input_tokens || 0) * p.cacheWrite) / 1e6;
  }
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0;
  return (((u.prompt_tokens || 0) - cached) * p.in + cached * p.cacheRead + (u.completion_tokens || 0) * p.out) / 1e6;
}
async function addSpend(usd) {
  if (!usd) return;
  try {
    await firestore().collection('sidecar_budget').doc(monthKey())
      .set({ spent_usd: FieldValue.increment(usd), requests: FieldValue.increment(1) }, { merge: true });
  } catch (e) { console.warn('[sidecar] budget write skipped:', e.message); }
}

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > LIMIT;
}

exports.sidecarApi = onRequest(
  { secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY, SIDECAR_ACCESS_CODE, RECRUITER_DEMO_CODE], timeoutSeconds: 90, memory: '256MiB' },
  async (req, res) => {
    const path = req.path.replace(/\/+$/, '');

    if (req.method === 'GET' && path.endsWith('/health')) {
      return res.json({ status: 'ok', needsCode: true });
    }
    if (req.method === 'GET' && path.endsWith('/ai-budget')) {
      const spent = await spentThisMonth();
      return res.json({ month: monthKey(), spent_usd: Number(spent.toFixed(4)), cap_usd: MONTHLY_CAP_USD, models: MODELS });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });

    const provider = path.endsWith('/anthropic') ? 'anthropic' : path.endsWith('/openai') ? 'openai' : null;
    if (!provider) return res.status(404).json({ error: 'Unknown route' });

    const { system = '', message = '', code = '' } = req.body || {};
    const given = code || req.get('x-access-code');
    if (!sameCode(given, SIDECAR_ACCESS_CODE.value()) && !sameCode(given, RECRUITER_DEMO_CODE.value())) {
      return res.status(401).json({ error: 'A valid access code is needed for live AI answers.' });
    }
    if (rateLimited(req.ip || 'unknown')) {
      return res.status(429).json({ error: 'Too many requests. Wait a few minutes and try again.' });
    }
    if (typeof system !== 'string' || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Send { system, message } as text.' });
    }
    if (system.length > MAX_CHARS || message.length > MAX_CHARS) {
      return res.status(413).json({ error: 'Files or transcript are too long. Remove some context and try again.' });
    }

    // AI SAVER 1: the same question with the same context is answered from memory, for free.
    const model = MODELS[provider];
    const key = cacheKey(provider, model, system, message);
    const saved = await cachedAnswer(key);
    if (saved) {
      console.log(`[sidecar] ${provider} -> answered from memory (free)`);
      return res.status(200).set('content-type', 'application/json').send(saved);
    }
    // AI SAVER 2: stop for the month once the cap is reached.
    if ((await spentThisMonth()) >= MONTHLY_CAP_USD) {
      return res.status(429).json({ error: `This month's AI budget ($${MONTHLY_CAP_USD}) is used up. Live AI is back on the 1st. Simulation mode still works.` });
    }

    try {
      let upstream;
      if (provider === 'anthropic') {
        upstream = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': ANTHROPIC_API_KEY.value(),
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: MAX_ANSWER_TOKENS,
            // AI SAVER 3: your CV/context is cached by Anthropic, so follow-up questions pay ~10% for it.
            system: system ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : undefined,
            messages: [{ role: 'user', content: message }],
          }),
        });
      } else {
        const key = OPENAI_API_KEY.value();
        if (!key || key === 'none') return res.status(503).json({ error: 'OpenAI is not set up on this site. Choose Anthropic.' });
        upstream = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model,
            max_tokens: MAX_ANSWER_TOKENS, // OpenAI caches the repeated context automatically
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: message },
            ],
          }),
        });
      }
      const text = await upstream.text();
      console.log(`[sidecar] ${provider} -> ${upstream.status}`);
      if (upstream.ok) {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        await addSpend(costOf(provider, json));
        await rememberAnswer(key, text);
      }
      res.status(upstream.status).set('content-type', 'application/json').send(text);
    } catch (err) {
      console.error('[sidecar] upstream error', err);
      res.status(502).json({ error: 'Could not reach the AI provider.' });
    }
  }
);

// ============================================================================
// CodeTeach recruiter demo: CodeTeach normally needs the visitor's own
// Anthropic key. With the recruiter code, it sends requests here instead and
// they run on your key - cheapest model, answers reused, hard monthly cap.
// ============================================================================
const CT_ORIGINS = ['https://codeteach-mutshidzi.web.app', 'https://codeteach-mutshidzi.firebaseapp.com'];
const CT_CAP_USD = Number(process.env.CODETEACH_MONTHLY_CAP_USD || 0.5);
const CT_MODEL = process.env.CODETEACH_MODEL || 'claude-haiku-5-5';

exports.codeteachDemo = onRequest(
  { secrets: [ANTHROPIC_API_KEY, RECRUITER_DEMO_CODE], timeoutSeconds: 120, memory: '256MiB', invoker: 'public' },
  async (req, res) => {
    const origin = req.get('origin') || '';
    if (CT_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
    }
    res.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.status(204).send('');
    if (req.method === 'GET') {
      const snap = await firestore().collection('codeteach_budget').doc(monthKey()).get().catch(() => null);
      return res.json({ month: monthKey(), spent_usd: snap && snap.exists ? snap.data().spent_usd || 0 : 0, cap_usd: CT_CAP_USD, model: CT_MODEL });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: { message: 'Use POST' } });

    const { code = '', request = {} } = req.body || {};
    if (!sameCode(code, RECRUITER_DEMO_CODE.value())) {
      return res.status(401).json({ error: { message: 'This demo link has expired. Paste your own Anthropic key instead.' } });
    }
    if (rateLimited('ct:' + (req.ip || 'unknown'))) {
      return res.status(429).json({ error: { message: 'Too many requests. Wait a few minutes and try again.' } });
    }
    const messages = Array.isArray(request.messages) ? request.messages : [];
    const size = JSON.stringify(messages).length;
    if (!messages.length || size > 60000) {
      return res.status(413).json({ error: { message: 'That code is too long for the demo. Try a shorter file.' } });
    }
    const body = { model: CT_MODEL, max_tokens: Math.min(Number(request.max_tokens) || 2000, 5000), messages };

    const key = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
    try {
      const snap = await firestore().collection('codeteach_cache').doc(key).get();
      if (snap.exists) return res.status(200).set('content-type', 'application/json').send(snap.data().body);
    } catch (e) { console.warn('[codeteach] cache read skipped:', e.message); }

    try {
      const snap = await firestore().collection('codeteach_budget').doc(monthKey()).get();
      if (snap.exists && Number(snap.data().spent_usd || 0) >= CT_CAP_USD) {
        return res.status(429).json({ error: { message: "This month's demo budget is used up. Paste your own Anthropic key to keep going." } });
      }
    } catch (e) { console.warn('[codeteach] budget read skipped:', e.message); }

    try {
      const upstream = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY.value(), 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
      });
      const text = await upstream.text();
      if (upstream.ok) {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        const usd = costOf('anthropic', json);
        try {
          await firestore().collection('codeteach_budget').doc(monthKey())
            .set({ spent_usd: FieldValue.increment(usd), requests: FieldValue.increment(1) }, { merge: true });
          await firestore().collection('codeteach_cache').doc(key).set({ body: text, at: Date.now() });
        } catch (e) { console.warn('[codeteach] save skipped:', e.message); }
      }
      res.status(upstream.status).set('content-type', 'application/json').send(text);
    } catch (err) {
      console.error('[codeteach] upstream error', err);
      res.status(502).json({ error: { message: 'Could not reach the AI provider.' } });
    }
  }
);
