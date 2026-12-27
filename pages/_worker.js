// PotCheck Cloudflare Pages Worker
// - Serves built SPA via env.ASSETS with PiNet framing CSP (no X-Frame-Options)
// - Emits X-Robots-Tag: noindex, nofollow ONLY on 404 responses
// - PegPay quotes via PEGPAY Service Binding (pi-gateway)
// - Server-side Pi sign-in verification via GET https://api.minepi.com/v2/me
// - Paid unlocks only after a verified Pi payment; otherwise fail closed

const PINET_FRAME_ANCESTORS = "frame-ancestors 'self' https://*.pinet.com https://*.minepi.com";

const PEGPAY_SKUS = {
  home_shelf_pass: { name: 'Home Shelf Pass', usdCents: 299 },
  sitter_season_pack: { name: 'Sitter Season Pack', usdCents: 499 },
};

const REFERENCE_PI_USD = 0.05703;
const QUOTE_TTL_MS = 5 * 60 * 1000;
const PEGPAY_TIMEOUT_MS = 4500;
const ENTITLEMENT_TTL_MS = 400 * 24 * 60 * 60 * 1000;

const SPA_ROUTES = new Set(['/', '/shelf', '/today', '/trip', '/sitter', '/passes', '/support']);

function normalizePath(pathname) {
  if (pathname.length > 1) return pathname.replace(/\/+$/, '');
  return pathname;
}

function isValidSpaRoute(pathname) {
  return SPA_ROUTES.has(normalizePath(pathname));
}

function withPageHeaders(res, extra = {}) {
  const headers = new Headers(res.headers);
  headers.set('content-security-policy', PINET_FRAME_ANCESTORS);
  headers.delete('x-frame-options');
  for (const [k, v] of Object.entries(extra)) {
    if (v == null) headers.delete(k);
    else headers.set(k, v);
  }
  if (res.status === 404) headers.set('x-robots-tag', 'noindex, nofollow');
  else headers.delete('x-robots-tag');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function json(data, status = 200) {
  return withPageHeaders(
    new Response(JSON.stringify(data), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  );
}

function toPositiveNumber(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function getPiUsdRate(env) {
  if (env && env.PEGPAY && typeof env.PEGPAY.fetch === 'function') {
    try {
      const res = await env.PEGPAY.fetch('https://pegpay.internal/v1/dashboard/price', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(PEGPAY_TIMEOUT_MS),
      });
      if (res && res.ok) {
        const data = await res.json().catch(() => null);
        const rate = data && typeof data === 'object' ? toPositiveNumber(data.piUsdRate ?? data.priceUsd) : null;
        if (rate) return { ratePiUsd: rate, rateSource: 'pegpay' };
      }
    } catch {
      // fall through to honest reference rate
    }
  }
  try {
    const res = await fetch('https://pi-gateway-app.pages.dev/v1/dashboard/price', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PEGPAY_TIMEOUT_MS),
    });
    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      const rate = data && typeof data === 'object' ? toPositiveNumber(data.piUsdRate ?? data.priceUsd) : null;
      if (rate) return { ratePiUsd: rate, rateSource: 'pegpay' };
    }
  } catch {
    // reference fallback
  }
  return { ratePiUsd: REFERENCE_PI_USD, rateSource: 'reference' };
}

function buildQuote(sku, rateInfo, now) {
  const product = PEGPAY_SKUS[sku];
  const piAmount = Number(((product.usdCents / 100) / rateInfo.ratePiUsd).toFixed(2));
  const suffix = Math.abs((now % 899999) + 100000).toString(36).toUpperCase();
  return {
    quoteId: 'PGQ-' + suffix,
    sku,
    name: product.name,
    piAmount,
    piFormatted: piAmount.toFixed(2) + ' PI',
    ratePiUsd: rateInfo.ratePiUsd,
    rateSource: rateInfo.rateSource,
    expiresAtMs: now + QUOTE_TTL_MS,
    attribution: 'Powered by PegPay',
    custody: 'non-custodial',
  };
}

async function readJsonBody(req) {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function b64url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlToBytes(raw) {
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  const bin = atob(padded + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function entitlementSecret(env) {
  const dedicated = env && typeof env.ENTITLEMENT_SECRET === 'string' ? env.ENTITLEMENT_SECRET.trim() : '';
  if (dedicated) return dedicated;
  const pi = env && typeof env.PI_API_KEY === 'string' ? env.PI_API_KEY.trim() : '';
  return pi || '';
}

async function hmacSign(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return b64url(sig);
}

async function issueEntitlement(env, sku, paymentId) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = { sku, paymentId, exp: Date.now() + ENTITLEMENT_TTL_MS };
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSign(secret, body);
  return body + '.' + sig;
}

async function readEntitlement(env, token) {
  const secret = entitlementSecret(env);
  if (!secret || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = await hmacSign(secret, body);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const jsonText = new TextDecoder().decode(b64urlToBytes(body));
    const payload = JSON.parse(jsonText);
    if (!payload || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, payload.sku)) return null;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function piKey(env) {
  return env && typeof env.PI_API_KEY === 'string' ? env.PI_API_KEY.trim() : '';
}

async function piPlatform(env, path, method, body) {
  const key = piKey(env);
  if (!key) return { ok: false, status: 503, data: null };
  const res = await fetch('https://api.minepi.com' + path, {
    method,
    headers: {
      Authorization: 'Key ' + key,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

function paymentLooksVerified(payment, sku, expectedPi) {
  if (!payment || typeof payment !== 'object') return false;
  const status = payment.status && typeof payment.status === 'object' ? payment.status : {};
  if (status.cancelled || status.user_cancelled) return false;
  const verified = status.transaction_verified === true || status.developer_completed === true;
  if (!verified) return false;
  const amount = toPositiveNumber(payment.amount);
  if (!amount) return false;
  if (expectedPi && amount + 1e-6 < expectedPi * 0.98) return false;
  const metaSku = payment.metadata && typeof payment.metadata === 'object' ? payment.metadata.sku : null;
  if (metaSku && metaSku !== sku) return false;
  return true;
}

async function handleAuthPi(req) {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  if (body && (body.email || body.password || body.gmail)) {
    return json({ error: 'Pi-only authentication. Email/password login is not supported.' }, 400);
  }
  const accessToken = body && typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
  if (!accessToken) return json({ error: 'Missing Pi accessToken' }, 400);

  let res;
  try {
    res = await fetch('https://api.minepi.com/v2/me', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    return json({ error: 'Pi Platform verification unavailable', detail: String((err && err.message) || err) }, 502);
  }
  if (res.status === 401 || res.status === 403) return json({ error: 'Invalid Pi access token' }, 401);
  if (!res.ok) return json({ error: 'Pi Platform verification failed', status: res.status }, 502);
  const data = await res.json().catch(() => null);
  const uid = data && typeof data.uid === 'string' ? data.uid.trim() : '';
  const username = data && typeof data.username === 'string' ? data.username.trim() : '';
  if (!uid || !username) return json({ error: 'Pi Platform response missing uid or username' }, 502);
  return json({ verified: true, user: { uid, username } }, 200);
}

async function handleApprove(req, env) {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  if (!paymentId) return json({ approved: false, error: 'Missing paymentId' }, 400);
  if (!piKey(env)) return json({ approved: false, error: 'Payment approval unavailable' }, 503);
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId) + '/approve', 'POST');
    if (!result.ok) return json({ approved: false, error: 'Pi payment approval failed' }, 502);
    return json({ approved: true });
  } catch {
    return json({ approved: false, error: 'Pi payment approval unavailable' }, 502);
  }
}

async function handleComplete(req, env) {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  const txid = body && typeof body.txid === 'string' ? body.txid.trim() : '';
  if (!paymentId || !txid) return json({ completed: false, error: 'Missing paymentId or txid' }, 400);
  if (!piKey(env)) return json({ completed: false, error: 'Payment completion unavailable' }, 503);
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId) + '/complete', 'POST', { txid });
    if (!result.ok) return json({ completed: false, error: 'Pi payment completion failed' }, 502);
    return json({ completed: true });
  } catch {
    return json({ completed: false, error: 'Pi payment completion unavailable' }, 502);
  }
}

async function handleVerify(req, env) {
  if (req.method !== 'POST') return json({ verified: false, reason: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  const sku = body && typeof body.sku === 'string' ? body.sku : '';
  const piAmount = body ? toPositiveNumber(body.piAmount) : null;
  if (!paymentId || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, sku)) {
    return json({ verified: false, reason: 'Missing payment or unknown pass. Paid features stay locked.' }, 400);
  }
  if (!piKey(env)) {
    return json({ verified: false, reason: 'Payment verification is not configured. Paid features stay locked.' }, 503);
  }
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (!result.ok || !paymentLooksVerified(result.data, sku, piAmount)) {
      return json({ verified: false, reason: 'Payment was not verified. Paid features stay locked.' }, 402);
    }
    const token = await issueEntitlement(env, sku, paymentId);
    if (!token) {
      return json({ verified: false, reason: 'Could not issue a verified unlock. Paid features stay locked.' }, 503);
    }
    return json({ verified: true, sku, token, attribution: 'Powered by PegPay', custody: 'non-custodial' });
  } catch {
    return json({ verified: false, reason: 'Payment verification failed. Paid features stay locked.' }, 502);
  }
}

async function handleEntitlement(req, env) {
  if (req.method !== 'POST') return json({ skus: [] }, 405);
  const body = await readJsonBody(req);
  const tokens = body && Array.isArray(body.tokens) ? body.tokens : [];
  const skus = [];
  for (const token of tokens) {
    const payload = await readEntitlement(env, token);
    if (payload && !skus.includes(payload.sku)) skus.push(payload.sku);
  }
  return json({ skus, verified: skus.length > 0 });
}

async function handleApi(req, url, env) {
  const p = normalizePath(url.pathname);
  const m = req.method;

  if (p === '/api/health') {
    if (m !== 'GET' && m !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
    return json({
      ok: true,
      app: 'potcheck',
      pegpayBinding: Boolean(env && env.PEGPAY && typeof env.PEGPAY.fetch === 'function'),
      timestamp: Date.now(),
    });
  }

  if (p === '/api/pegpay/quotes') {
    if (m !== 'GET' && m !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
    const rateInfo = await getPiUsdRate(env);
    const now = Date.now();
    return json({
      quotes: Object.keys(PEGPAY_SKUS).map((sku) => buildQuote(sku, rateInfo, now)),
      rateSource: rateInfo.rateSource,
      quotedAtMs: now,
      attribution: 'Powered by PegPay',
      custody: 'non-custodial',
    });
  }

  if (p === '/api/pegpay/quote') {
    if (m !== 'GET' && m !== 'HEAD' && m !== 'POST') return json({ error: 'Method not allowed' }, 405);
    let sku = url.searchParams.get('sku') || '';
    if (m === 'POST') {
      const body = await readJsonBody(req);
      if (body && typeof body.sku === 'string') sku = body.sku;
    }
    if (!sku) sku = 'home_shelf_pass';
    if (!Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, sku)) {
      return json({ error: 'Unknown SKU', skus: Object.keys(PEGPAY_SKUS) }, 400);
    }
    const rateInfo = await getPiUsdRate(env);
    return json(buildQuote(sku, rateInfo, Date.now()));
  }

  if (p === '/api/auth/pi') return handleAuthPi(req);
  if (p === '/api/pegpay/approve') return handleApprove(req, env);
  if (p === '/api/pegpay/complete') return handleComplete(req, env);
  if (p === '/api/pegpay/verify') return handleVerify(req, env);
  if (p === '/api/pegpay/entitlement') return handleEntitlement(req, env);

  return json({ error: 'API route not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
      return handleApi(request, url, env);
    }

    if (!env || !env.ASSETS) {
      return withPageHeaders(new Response('Not found', { status: 404 }), { 'content-type': 'text/plain; charset=utf-8' });
    }

    if (/\.[a-zA-Z0-9]{1,8}$/.test(pathname)) {
      const assetRes = await env.ASSETS.fetch(request);
      const assetType = (assetRes.headers.get('content-type') || '').toLowerCase();
      const spaFallback = assetRes.status === 200 && assetType.includes('text/html') && !/\.html?$/.test(pathname);
      if (assetRes.status === 404 || spaFallback) {
        return withPageHeaders(new Response(request.method === 'HEAD' ? null : 'Not found', { status: 404 }), {
          'content-type': 'text/plain; charset=utf-8',
        });
      }
      return withPageHeaders(assetRes);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return withPageHeaders(new Response('Method not allowed', { status: 405 }), {
        'content-type': 'text/plain; charset=utf-8',
      });
    }

    const valid = isValidSpaRoute(pathname);
    const indexRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin).toString(), { method: 'GET' }));
    const html = request.method === 'HEAD' ? null : await indexRes.text();
    return withPageHeaders(new Response(html, { status: valid ? 200 : 404 }), {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': valid ? 'public, max-age=0, must-revalidate' : 'no-store',
    });
  },
};
