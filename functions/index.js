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

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');
const SIDECAR_ACCESS_CODE = defineSecret('SIDECAR_ACCESS_CODE');

// at most 2 copies running at once, which keeps the cost predictable
setGlobalOptions({ region: 'us-central1', maxInstances: 2 });

const MODELS = {
  anthropic: process.env.SIDECAR_ANTHROPIC_MODEL || 'claude-sonnet-4-6',
  openai: process.env.SIDECAR_OPENAI_MODEL || 'gpt-4o-mini',
};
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

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > LIMIT;
}

exports.sidecarApi = onRequest(
  { secrets: [ANTHROPIC_API_KEY, OPENAI_API_KEY, SIDECAR_ACCESS_CODE], timeoutSeconds: 90, memory: '256MiB' },
  async (req, res) => {
    const path = req.path.replace(/\/+$/, '');

    if (req.method === 'GET' && path.endsWith('/health')) {
      return res.json({ status: 'ok', needsCode: true });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });

    const provider = path.endsWith('/anthropic') ? 'anthropic' : path.endsWith('/openai') ? 'openai' : null;
    if (!provider) return res.status(404).json({ error: 'Unknown route' });

    const { system = '', message = '', code = '' } = req.body || {};
    if (!sameCode(code || req.get('x-access-code'), SIDECAR_ACCESS_CODE.value())) {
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
            model: MODELS.anthropic,
            max_tokens: 1024,
            system,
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
            model: MODELS.openai,
            max_tokens: 1024,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: message },
            ],
          }),
        });
      }
      const text = await upstream.text();
      console.log(`[sidecar] ${provider} -> ${upstream.status}`);
      res.status(upstream.status).set('content-type', 'application/json').send(text);
    } catch (err) {
      console.error('[sidecar] upstream error', err);
      res.status(502).json({ error: 'Could not reach the AI provider.' });
    }
  }
);
