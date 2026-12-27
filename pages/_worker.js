// PotCheck Cloudflare Pages Worker
// - Serves built SPA via env.ASSETS with PiNet framing CSP (no X-Frame-Options)
// - Emits X-Robots-Tag: noindex, nofollow ONLY on 404 responses
// - PegPay quotes via PEGPAY Service Binding (pi-gateway)
// - Server-side Pi sign-in verification via GET https://api.minepi.com/v2/me -> signed session
// - HMAC-signed quotes bound to Pi user, SKU, exact Pi amount, and expiry
// - Paid unlocks only after verifying Pi payment against the signed quote; fail closed without secrets

const PINET_FRAME_ANCESTORS = "frame-ancestors 'self' https://*.pinet.com https://*.minepi.com";

const PEGPAY_SKUS = {
  home_shelf_pass: { name: 'Home Shelf Pass', usdCents: 299 },
  sitter_season_pack: { name: 'Sitter Season Pack', usdCents: 499 },
};

const REFERENCE_PI_USD = 0.05703;
const QUOTE_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const PEGPAY_TIMEOUT_MS = 4500;
const ENTITLEMENT_TTL_MS = 400 * 24 * 60 * 60 * 1000;

const DOMAIN_SESSION = 'potcheck:session:v1';
const DOMAIN_QUOTE = 'potcheck:quote:v1';
const DOMAIN_ENTITLEMENT = 'potcheck:entitlement:v1';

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

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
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
      // fall through to public PegPay endpoint or reference rate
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
  return dedicated || '';
}

function piKey(env) {
  return env && typeof env.PI_API_KEY === 'string' ? env.PI_API_KEY.trim() : '';
}

function paidUnlocksEnabled(env) {
  return Boolean(env && typeof env.PAID_UNLOCKS_ENABLED === 'string' && env.PAID_UNLOCKS_ENABLED.trim().toLowerCase() === 'true');
}

function paymentsConfigured(env) {
  return Boolean(piKey(env) && entitlementSecret(env));
}

function checkoutActive(env) {
  return paidUnlocksEnabled(env) && paymentsConfigured(env);
}

function checkoutDisabledReason(env) {
  if (!paidUnlocksEnabled(env)) {
    return 'Checkout is currently disabled until paid unlocks are enabled. Paid features stay locked.';
  }
  return 'Checkout is unavailable because payment verification is not configured. Paid features stay locked.';
}

async function hmacSign(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return b64url(sig);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signPayload(secret, domain, payload) {
  if (!secret) return null;
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await hmacSign(secret, domain + ':' + body);
  return body + '.' + sig;
}

async function verifySignedPayload(secret, domain, token) {
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expected = await hmacSign(secret, domain + ':' + body);
  if (!constantTimeEqual(expected, sig)) return null;
  try {
    const jsonText = new TextDecoder().decode(b64urlToBytes(body));
    const payload = JSON.parse(jsonText);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

async function issueSession(env, user, now = Date.now()) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = {
    typ: 'session',
    uid: user.uid,
    username: user.username,
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  return signPayload(secret, DOMAIN_SESSION, payload);
}

function extractBearerToken(req, body) {
  const authHeader = req.headers.get('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (match && match[1] && match[1].trim()) return match[1].trim();
  if (body && typeof body.sessionToken === 'string' && body.sessionToken.trim()) {
    return body.sessionToken.trim();
  }
  return '';
}

async function readSession(env, req, body = null, now = Date.now()) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const token = extractBearerToken(req, body);
  if (!token) return null;
  const payload = await verifySignedPayload(secret, DOMAIN_SESSION, token);
  if (!payload || payload.typ !== 'session') return null;
  if (typeof payload.uid !== 'string' || !payload.uid.trim()) return null;
  if (typeof payload.username !== 'string' || !payload.username.trim()) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  return {
    uid: payload.uid,
    username: payload.username,
    iat: typeof payload.iat === 'number' ? payload.iat : 0,
    exp: payload.exp,
  };
}

async function issueSignedQuote(env, quote, uid, now = Date.now()) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = {
    typ: 'quote',
    quoteId: quote.quoteId,
    sku: quote.sku,
    piAmount: quote.piAmount,
    uid,
    iat: now,
    exp: quote.expiresAtMs,
  };
  return signPayload(secret, DOMAIN_QUOTE, payload);
}

async function readSignedQuote(env, token) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = await verifySignedPayload(secret, DOMAIN_QUOTE, token);
  if (!payload || payload.typ !== 'quote') return null;
  if (typeof payload.quoteId !== 'string' || !payload.quoteId.trim()) return null;
  if (typeof payload.sku !== 'string' || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, payload.sku)) return null;
  const piAmount = toPositiveNumber(payload.piAmount);
  if (!piAmount) return null;
  if (typeof payload.uid !== 'string' || !payload.uid.trim()) return null;
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat <= 0) return null;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= payload.iat) return null;
  return {
    quoteId: payload.quoteId,
    sku: payload.sku,
    piAmount,
    uid: payload.uid,
    iat: payload.iat,
    exp: payload.exp,
  };
}

async function issueEntitlement(env, { sku, paymentId, uid, exp }) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = {
    typ: 'entitlement',
    sku,
    paymentId,
    uid,
    exp,
  };
  return signPayload(secret, DOMAIN_ENTITLEMENT, payload);
}

async function readEntitlement(env, token, now = Date.now()) {
  const secret = entitlementSecret(env);
  if (!secret) return null;
  const payload = await verifySignedPayload(secret, DOMAIN_ENTITLEMENT, token);
  if (!payload || payload.typ !== 'entitlement') return null;
  if (!Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, payload.sku)) return null;
  if (typeof payload.uid !== 'string' || !payload.uid.trim()) return null;
  if (typeof payload.paymentId !== 'string' || !payload.paymentId.trim()) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  return payload;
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

async function validatePaymentAgainstQuote(env, payment, session, opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  if (!payment || typeof payment !== 'object') {
    return { ok: false, status: 402, reason: 'Payment details were not found.' };
  }
  if (opts.paymentId && typeof payment.identifier === 'string' && payment.identifier && payment.identifier !== opts.paymentId) {
    return { ok: false, status: 402, reason: 'Payment identifier mismatch.' };
  }
  const status = payment.status && typeof payment.status === 'object' ? payment.status : {};
  if (status.cancelled || status.user_cancelled) {
    return { ok: false, status: 402, reason: 'Payment was canceled.' };
  }
  if (opts.requireVerified) {
    const verified = status.transaction_verified === true;
    if (!verified) {
      return { ok: false, status: 402, reason: 'Payment was not verified on Pi.' };
    }
  }

  const payerUid = typeof payment.user_uid === 'string' ? payment.user_uid.trim() : '';
  if (!payerUid || payerUid !== session.uid) {
    return { ok: false, status: 403, reason: 'Payment does not belong to the signed-in Pi account.' };
  }

  const metadata = payment.metadata && typeof payment.metadata === 'object' ? payment.metadata : null;
  let metaSku = metadata && typeof metadata.sku === 'string' ? metadata.sku.trim() : '';
  if ((!metaSku || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, metaSku)) && opts.allowQuoteSkuFallback) {
    // Restore only: the pass can still be identified by the signed PegPay quote stored with the payment.
    const fallbackToken = metadata && typeof metadata.quoteToken === 'string' ? metadata.quoteToken.trim() : '';
    const fallbackQuote = fallbackToken ? await readSignedQuote(env, fallbackToken) : null;
    if (fallbackQuote) metaSku = fallbackQuote.sku;
  }
  if (!metaSku || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, metaSku)) {
    return { ok: false, status: 402, reason: 'Payment is missing a valid pass SKU.' };
  }
  if (opts.expectedSku && metaSku !== opts.expectedSku) {
    return { ok: false, status: 402, reason: 'Payment SKU does not match the requested pass.' };
  }

  const quoteToken = metadata && typeof metadata.quoteToken === 'string' ? metadata.quoteToken.trim() : '';
  if (!quoteToken) {
    return { ok: false, status: 402, reason: 'Payment is missing a signed PegPay quote.' };
  }
  const quote = await readSignedQuote(env, quoteToken);
  if (!quote) {
    return { ok: false, status: 402, reason: 'Payment quote signature is invalid.' };
  }
  if (quote.uid !== session.uid || quote.uid !== payerUid) {
    return { ok: false, status: 403, reason: 'Payment quote does not belong to the signed-in Pi account.' };
  }
  if (quote.sku !== metaSku) {
    return { ok: false, status: 402, reason: 'Payment quote SKU does not match payment metadata.' };
  }
  if (metadata && typeof metadata.quoteId === 'string' && metadata.quoteId && metadata.quoteId !== quote.quoteId) {
    return { ok: false, status: 402, reason: 'Payment quote ID mismatch.' };
  }

  const createdMs = parseTimestampMs(payment.created_at);
  const quoteActive = quote.exp >= now || (opts.allowCreatedBeforeExpiry && createdMs !== null && createdMs <= quote.exp);
  if (!quoteActive) {
    return { ok: false, status: 402, reason: 'Payment quote has expired. Please refresh your quote.' };
  }

  const amount = toPositiveNumber(payment.amount);
  if (!amount || Math.abs(amount - quote.piAmount) >= 1e-6) {
    return { ok: false, status: 402, reason: 'Payment amount does not match the signed quote.' };
  }

  return { ok: true, quote, sku: quote.sku, paymentCreatedMs: createdMs };
}

async function handleAuthPi(req, env) {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  if (body && (body.email || body.password || body.gmail)) {
    return json({ error: 'Pi-only authentication. Email/password login is not supported.' }, 400);
  }
  const accessToken = body && typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
  if (!accessToken) return json({ error: 'Missing Pi accessToken' }, 400);
  if (!entitlementSecret(env)) {
    return json({ verified: false, error: 'Session signing is not configured.' }, 503);
  }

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

  const now = Date.now();
  const sessionToken = await issueSession(env, { uid, username }, now);
  if (!sessionToken) return json({ verified: false, error: 'Session signing is not configured.' }, 503);
  return json({ verified: true, user: { uid, username }, sessionToken, expiresAtMs: now + SESSION_TTL_MS }, 200);
}


// ---------------------------------------------------------------------------
// Server-side one-pending-payment-per-user lock (D1 binding PAYMENTS_DB).
// Prepared locally only. The live D1 database and migration need Brenden's approval.
// ---------------------------------------------------------------------------

function paymentsDb(env) {
  return env && env.PAYMENTS_DB && typeof env.PAYMENTS_DB.prepare === 'function' ? env.PAYMENTS_DB : null;
}

function ledgerUnavailable() {
  return json(
    {
      approved: false,
      reserved: false,
      verified: false,
      error: 'Payment tracking is not configured. Paid features stay locked.',
      reason: 'Payment tracking is not configured. Paid features stay locked.',
    },
    503
  );
}

async function readSlot(db, uid) {
  return db.prepare('SELECT uid, reservation_id, payment_id, sku, state, created_at, updated_at FROM payment_slots WHERE uid = ?').bind(uid).first();
}

function newReservationId() {
  return crypto.randomUUID();
}

function changesOf(result) {
  if (!result) return 0;
  if (result.meta && typeof result.meta.changes === 'number') return result.meta.changes;
  if (typeof result.changes === 'number') return result.changes;
  return 0;
}

/**
 * Classify a stored Pi payment for the lock.
 * resolved: confirmed cancelled by the payer, or completed (transaction present / verified / developer completed).
 * unresolved: awaiting approval, approved and open, Pi 404, unknown, or a different payer.
 */
function classifyLockedPayment(payment, uid) {
  if (!payment || typeof payment !== 'object') return 'unknown';
  const payerUid = typeof payment.user_uid === 'string' ? payment.user_uid.trim() : '';
  const st = payment.status && typeof payment.status === 'object' ? payment.status : {};
  const tx = payment.transaction && typeof payment.transaction === 'object' ? payment.transaction : null;
  const txid = tx && typeof tx.txid === 'string' ? tx.txid.trim() : '';
  if (txid || st.transaction_verified === true || st.developer_completed === true) return 'completed';
  if (!payerUid || payerUid !== uid) return 'other_payer';
  if (st.cancelled || st.user_cancelled) return 'cancelled';
  if (st.developer_approved === true) return 'open';
  return 'awaiting_approval';
}


/**
 * A reservation with no payment ID is only treated as abandoned after this long.
 * Before that, another tab may still be inside Pi Wallet.
 */
const STUCK_RESERVATION_MS = 10 * 60 * 1000;

/**
 * Ask Pi for incomplete payments and keep the ones that belong to this Pi user.
 * Returns { ok: true, payments } or { ok: false } when Pi could not be checked.
 * Callers fail closed on { ok: false }.
 *
 * Note: Pi documents GET /v2/payments/incomplete_server_payments as the list of
 * incomplete App-to-User payments. Entries are filtered by user_uid here.
 */
async function listIncompletePaymentsForUser(env, uid) {
  let result;
  try {
    result = await piPlatform(env, '/v2/payments/incomplete_server_payments', 'GET');
  } catch {
    return { ok: false, payments: [] };
  }
  if (!result.ok || !result.data || typeof result.data !== 'object') return { ok: false, payments: [] };
  const list = Array.isArray(result.data.incomplete_server_payments)
    ? result.data.incomplete_server_payments
    : Array.isArray(result.data.incomplete_payments)
      ? result.data.incomplete_payments
      : null;
  if (!list) return { ok: false, payments: [] };
  const mine = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') return { ok: false, payments: [] };
    const payer = typeof p.user_uid === 'string' ? p.user_uid.trim() : '';
    if (payer && payer !== uid) continue;
    const kind = classifyLockedPayment(p, uid);
    if (kind === 'completed' || kind === 'cancelled') continue;
    const id = typeof p.identifier === 'string' ? p.identifier.trim() : '';
    if (!id) return { ok: false, payments: [] };
    mine.push({ id, kind, payment: p });
  }
  return { ok: true, payments: mine };
}

function paymentReservationId(payment) {
  const meta = payment && typeof payment.metadata === 'object' && payment.metadata ? payment.metadata : null;
  return meta && typeof meta.reservationId === 'string' ? meta.reservationId.trim() : '';
}

async function resolveSlot(db, uid, reservationId, now) {
  const res = await db
    .prepare("UPDATE payment_slots SET state = 'resolved', updated_at = ? WHERE uid = ? AND reservation_id = ? AND state <> 'resolved'")
    .bind(now, uid, reservationId)
    .run();
  return changesOf(res) > 0;
}

/**
 * Check the user's current lock against Pi. Returns { blocking, slot, status }.
 * An awaiting-approval payment is cancelled on Pi when possible; it stays blocking unless Pi confirms the cancel.
 */
async function inspectLock(env, db, uid, now) {
  const slot = await readSlot(db, uid);
  if (!slot || slot.state === 'resolved') return { blocking: false, slot };
  if (!slot.payment_id) {
    // Reserved but Pi has not delivered a payment ID to the server yet. Another tab may be inside Pi Wallet.
    // Reconcile with Pi's incomplete payments for this user before deciding anything.
    const listed = await listIncompletePaymentsForUser(env, uid);
    if (!listed.ok) return { blocking: true, slot, status: 'unknown' };
    if (listed.payments.length > 0) {
      // Prefer a payment created under this reservation; otherwise adopt the first outstanding one.
      const own = listed.payments.find((p) => paymentReservationId(p.payment) === slot.reservation_id);
      const found = own || listed.payments[0];
      await db
        .prepare("UPDATE payment_slots SET payment_id = ?, state = 'pending', updated_at = ? WHERE uid = ? AND reservation_id = ? AND payment_id IS NULL AND state <> 'resolved'")
        .bind(found.id, now, uid, slot.reservation_id)
        .run();
      return inspectLock(env, db, uid, now);
    }
    const age = now - Number(slot.created_at || 0);
    if (slot.state === 'reserved' && Number.isFinite(age) && age >= STUCK_RESERVATION_MS) {
      // Pi confirms no outstanding payment for this user, and the reservation is old enough to be abandoned.
      await resolveSlot(db, uid, slot.reservation_id, now);
      return { blocking: false, slot, status: 'released_stuck' };
    }
    return { blocking: true, slot, status: 'reserved' };
  }
  let result;
  try {
    result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(slot.payment_id), 'GET');
  } catch {
    return { blocking: true, slot, status: 'unknown' };
  }
  if (result.status === 404) return { blocking: true, slot, status: 'nonexistent' };
  if (!result.ok || !result.data || typeof result.data !== 'object') return { blocking: true, slot, status: 'unknown' };
  const kind = classifyLockedPayment(result.data, uid);
  if (kind === 'completed' || kind === 'cancelled') {
    await resolveSlot(db, uid, slot.reservation_id, now);
    return { blocking: false, slot, status: kind };
  }
  if (kind === 'awaiting_approval') {
    try {
      const cancelRes = await piPlatform(env, '/v2/payments/' + encodeURIComponent(slot.payment_id) + '/cancel', 'POST');
      if (cancelRes.ok) {
        const again = await piPlatform(env, '/v2/payments/' + encodeURIComponent(slot.payment_id), 'GET');
        const after = again.ok ? classifyLockedPayment(again.data, uid) : 'unknown';
        if (after === 'cancelled') {
          await resolveSlot(db, uid, slot.reservation_id, now);
          return { blocking: false, slot, status: 'cancelled' };
        }
        if (after === 'completed') {
          await resolveSlot(db, uid, slot.reservation_id, now);
          return { blocking: false, slot, status: 'completed' };
        }
      }
    } catch {
      // fall through: keep blocking
    }
    return { blocking: true, slot, status: 'awaiting_approval' };
  }
  return { blocking: true, slot, status: kind };
}

function lockMessage(status, paymentId) {
  const id = paymentId ? ' Payment ID: ' + paymentId + '.' : '';
  if (status === 'reserved') {
    return 'A checkout is already in progress for this Pi account, possibly in another tab. Finish or cancel it in Pi Wallet before paying again.' + id;
  }
  if (status === 'nonexistent') {
    return 'Pi has no record of your earlier payment right now, so it is not confirmed cancelled. Pay stays off so you are not charged twice.' + id;
  }
  if (status === 'awaiting_approval') {
    return 'Your earlier Pi payment is still awaiting approval and could not be canceled. Pay stays off until it is canceled or completed.' + id;
  }
  if (status === 'open') {
    return 'Your earlier Pi payment is approved and still open in Pi Wallet. Finish or cancel it before paying again.' + id;
  }
  return 'Your earlier Pi payment could not be confirmed as canceled or completed. Pay stays off so you are not charged twice.' + id;
}

/**
 * Reserve the single checkout slot for this user before Pi.createPayment.
 * Optional priorPaymentIds lets the server adopt payment IDs the device saved before this lock existed.
 */
async function handleReserve(req, env) {
  if (req.method !== 'POST') return json({ reserved: false, error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const sku = body && typeof body.sku === 'string' ? body.sku : '';
  if (!Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, sku)) return json({ reserved: false, error: 'Unknown SKU' }, 400);
  if (!checkoutActive(env)) return json({ reserved: false, error: checkoutDisabledReason(env) }, 503);
  const session = await readSession(env, req, body);
  if (!session) return json({ reserved: false, error: 'Sign in with Pi to start checkout.' }, 401);
  const db = paymentsDb(env);
  if (!db) return ledgerUnavailable();
  const uid = session.uid;
  const now = Date.now();
  try {
    const prior = body && Array.isArray(body.priorPaymentIds) ? body.priorPaymentIds : [];
    const priorIds = [];
    for (const raw of prior.slice(0, 10)) {
      if (typeof raw === 'string' && raw.trim() && !priorIds.includes(raw.trim())) priorIds.push(raw.trim());
    }
    let slot = await readSlot(db, uid);
    if ((!slot || slot.state === 'resolved') && priorIds.length > 0) {
      // Adopt the first saved payment that Pi does not confirm as cancelled or completed.
      for (const pid of priorIds) {
        let r;
        try {
          r = await piPlatform(env, '/v2/payments/' + encodeURIComponent(pid), 'GET');
        } catch {
          return json({ reserved: false, blocked: true, status: 'unknown', error: lockMessage('unknown', pid) }, 409);
        }
        let kind = 'unknown';
        if (r.status === 404) kind = 'nonexistent';
        else if (r.ok && r.data && typeof r.data === 'object') kind = classifyLockedPayment(r.data, uid);
        if (kind === 'completed' || kind === 'cancelled') continue;
        const rid = newReservationId();
        if (!slot) {
          await db
            .prepare("INSERT INTO payment_slots (uid, reservation_id, payment_id, sku, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(uid) DO NOTHING")
            .bind(uid, rid, pid, sku, now, now)
            .run();
        } else {
          await db
            .prepare("UPDATE payment_slots SET reservation_id = ?, payment_id = ?, sku = ?, state = 'pending', updated_at = ? WHERE uid = ? AND state = 'resolved'")
            .bind(rid, pid, sku, now, uid)
            .run();
        }
        break;
      }
    }

    // Archived payments from before this lock may be missing from the device. Ask Pi directly.
    slot = await readSlot(db, uid);
    if (!slot || slot.state === 'resolved') {
      const listed = await listIncompletePaymentsForUser(env, uid);
      if (!listed.ok) {
        return json({ reserved: false, blocked: true, status: 'unknown', error: lockMessage('unknown', null) }, 409);
      }
      if (listed.payments.length > 0) {
        const found = listed.payments[0];
        const adoptRid = paymentReservationId(found.payment) || newReservationId();
        if (!slot) {
          await db
            .prepare("INSERT INTO payment_slots (uid, reservation_id, payment_id, sku, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(uid) DO NOTHING")
            .bind(uid, adoptRid, found.id, sku, now, now)
            .run();
        } else {
          await db
            .prepare("UPDATE payment_slots SET reservation_id = ?, payment_id = ?, sku = ?, state = 'pending', updated_at = ? WHERE uid = ? AND state = 'resolved'")
            .bind(adoptRid, found.id, sku, now, uid)
            .run();
        }
      }
    }

    const lock = await inspectLock(env, db, uid, now);
    if (lock.blocking) {
      return json(
        {
          reserved: false,
          blocked: true,
          status: lock.status,
          paymentId: lock.slot && lock.slot.payment_id ? lock.slot.payment_id : null,
          error: lockMessage(lock.status, lock.slot && lock.slot.payment_id),
        },
        409
      );
    }

    const rid = newReservationId();
    slot = await readSlot(db, uid);
    let claimed = 0;
    if (!slot) {
      const ins = await db
        .prepare("INSERT INTO payment_slots (uid, reservation_id, payment_id, sku, state, created_at, updated_at) VALUES (?, ?, NULL, ?, 'reserved', ?, ?) ON CONFLICT(uid) DO NOTHING")
        .bind(uid, rid, sku, now, now)
        .run();
      claimed = changesOf(ins);
    } else {
      const upd = await db
        .prepare("UPDATE payment_slots SET reservation_id = ?, payment_id = NULL, sku = ?, state = 'reserved', created_at = ?, updated_at = ? WHERE uid = ? AND state = 'resolved'")
        .bind(rid, sku, now, now, uid)
        .run();
      claimed = changesOf(upd);
    }
    if (claimed !== 1) {
      const current = await readSlot(db, uid);
      return json(
        {
          reserved: false,
          blocked: true,
          status: 'reserved',
          error: lockMessage('reserved', current && current.payment_id),
        },
        409
      );
    }
    return json({ reserved: true, reservationId: rid, sku });
  } catch {
    return json({ reserved: false, error: 'Could not reserve checkout. Paid features stay locked.' }, 503);
  }
}

/**
 * Release a reservation that never produced a Pi payment (Pi.createPayment failed or the user closed checkout
 * before a payment ID existed). Only the holder of the reservation ID can release it, and only while no payment is bound.
 */
async function handleReleaseReservation(req, env) {
  if (req.method !== 'POST') return json({ released: false, error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const rid = body && typeof body.reservationId === 'string' ? body.reservationId.trim() : '';
  if (!rid) return json({ released: false, error: 'Missing reservationId' }, 400);
  if (!checkoutActive(env)) return json({ released: false, error: checkoutDisabledReason(env) }, 503);
  const session = await readSession(env, req, body);
  if (!session) return json({ released: false, error: 'Sign in with Pi first.' }, 401);
  const db = paymentsDb(env);
  if (!db) return ledgerUnavailable();
  try {
    const now = Date.now();
    const slot = await readSlot(db, session.uid);
    if (!slot || slot.reservation_id !== rid || slot.payment_id || slot.state !== 'reserved') {
      return json({ released: false });
    }
    // The client believes Pi Wallet never produced a payment. Confirm with Pi before releasing.
    const listed = await listIncompletePaymentsForUser(env, session.uid);
    if (!listed.ok) return json({ released: false, reason: 'Could not confirm with Pi that no payment is outstanding.' });
    if (listed.payments.length > 0) {
      const own = listed.payments.find((p) => paymentReservationId(p.payment) === rid);
      const found = own || listed.payments[0];
      await db
        .prepare("UPDATE payment_slots SET payment_id = ?, state = 'pending', updated_at = ? WHERE uid = ? AND reservation_id = ? AND payment_id IS NULL AND state = 'reserved'")
        .bind(found.id, now, session.uid, rid)
        .run();
      return json({ released: false, paymentId: found.id, reason: 'Pi still has an outstanding payment for this account.' });
    }
    const res = await db
      .prepare("UPDATE payment_slots SET state = 'resolved', updated_at = ? WHERE uid = ? AND reservation_id = ? AND payment_id IS NULL AND state = 'reserved'")
      .bind(now, session.uid, rid)
      .run();
    return json({ released: changesOf(res) > 0 });
  } catch {
    return json({ released: false, error: 'Could not release checkout.' }, 503);
  }
}

/**
 * Bind a payment ID to the user's slot before approving it. Returns { ok } or { ok: false, status, error }.
 * - Slot reserved by this checkout: bind this payment (conditional update).
 * - Slot bound to this same payment: idempotent.
 * - Slot bound to another unresolved payment: refuse unless that payment is confirmed cancelled or completed.
 * - No slot / resolved slot (older client or incomplete-payment recovery): claim the slot for this payment atomically.
 */
async function bindPaymentForApproval(env, db, uid, paymentId, reservationId, sku, now, payment) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const slot = await readSlot(db, uid);
    if (!slot) {
      const ins = await db
        .prepare("INSERT INTO payment_slots (uid, reservation_id, payment_id, sku, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(uid) DO NOTHING")
        .bind(uid, reservationId || newReservationId(), paymentId, sku || null, now, now)
        .run();
      if (changesOf(ins) === 1) return { ok: true };
      continue;
    }
    if (slot.payment_id === paymentId && slot.state !== 'resolved') return { ok: true };
    if (slot.state === 'resolved') {
      if (slot.payment_id === paymentId) return { ok: true, alreadyResolved: true };
      // A resolved checkout: a late approval of a different payment that was created under an older reservation is refused.
      if (reservationId && slot.reservation_id !== reservationId) {
        return { ok: false, status: 409, error: 'This payment belongs to an earlier checkout. Pay stays off so you are not charged twice.' };
      }
      if (!reservationId && slot.payment_id) {
        return { ok: false, status: 409, error: 'This payment does not match your latest checkout. Use Restore purchase instead.' };
      }
      const upd = await db
        .prepare("UPDATE payment_slots SET payment_id = ?, sku = ?, state = 'pending', updated_at = ? WHERE uid = ? AND reservation_id = ? AND state = 'resolved'")
        .bind(paymentId, sku || null, now, uid, slot.reservation_id)
        .run();
      if (changesOf(upd) === 1) return { ok: true };
      continue;
    }
    if (slot.state === 'reserved' && !slot.payment_id) {
      if (reservationId && slot.reservation_id !== reservationId) {
        return { ok: false, status: 409, error: 'This payment belongs to a different checkout. Pay stays off so you are not charged twice.' };
      }
      if (!reservationId) {
        // Older payment without a reservation: only bind it if it was created after this reservation started.
        const createdMs = parseTimestampMs(payment && payment.created_at);
        if (createdMs === null || createdMs < Number(slot.created_at)) {
          return { ok: false, status: 409, error: 'This payment does not match the current checkout. Pay stays off so you are not charged twice.' };
        }
      }
      const upd = await db
        .prepare("UPDATE payment_slots SET payment_id = ?, state = 'pending', updated_at = ? WHERE uid = ? AND reservation_id = ? AND payment_id IS NULL AND state = 'reserved'")
        .bind(paymentId, now, uid, slot.reservation_id)
        .run();
      if (changesOf(upd) === 1) return { ok: true };
      continue;
    }
    // Slot holds a different payment. Only proceed if Pi confirms that payment is cancelled or completed.
    const lock = await inspectLock(env, db, uid, now);
    if (lock.blocking) {
      return { ok: false, status: 409, error: lockMessage(lock.status, slot.payment_id) };
    }
    // Resolved now; loop to claim.
  }
  return { ok: false, status: 409, error: 'Another payment is already in progress for this Pi account.' };
}


async function recordUnlockAndResolve(env, uid, paymentId, sku, reservationId) {
  const db = paymentsDb(env);
  if (!db) return { ok: false };
  const now = Date.now();
  const rid = typeof reservationId === 'string' ? reservationId.trim() : '';
  try {
    // Resolve the slot only when it is tied to this payment: it holds this payment ID, or it is the
    // reservation this payment was created under and has no payment ID yet. A newer reservation
    // (for example one still waiting for its payment ID) is left untouched.
    await db.batch([
      db.prepare('INSERT INTO payment_unlocks (payment_id, uid, sku, unlocked_at) VALUES (?, ?, ?, ?) ON CONFLICT(payment_id) DO NOTHING').bind(paymentId, uid, sku, now),
      db
        .prepare(
          "UPDATE payment_slots SET state = 'resolved', payment_id = ?, updated_at = ? WHERE uid = ? AND state <> 'resolved' AND (payment_id = ? OR (payment_id IS NULL AND ? <> '' AND reservation_id = ?))"
        )
        .bind(paymentId, now, uid, paymentId, rid, rid),
    ]);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}


async function markSlotResolvedForPayment(env, uid, paymentId) {
  const db = paymentsDb(env);
  if (!db) return;
  try {
    await db
      .prepare("UPDATE payment_slots SET state = 'resolved', updated_at = ? WHERE uid = ? AND payment_id = ? AND state <> 'resolved'")
      .bind(Date.now(), uid, paymentId)
      .run();
  } catch {
    // The next reserve rechecks Pi directly, so a missed update cannot unlock a second payment.
  }
}

async function handleApprove(req, env) {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  if (!paymentId) return json({ approved: false, error: 'Missing paymentId' }, 400);
  if (!checkoutActive(env)) {
    return json({ approved: false, error: !paidUnlocksEnabled(env) ? checkoutDisabledReason(env) : 'Payment approval unavailable' }, 503);
  }
  if (!paymentsDb(env)) return ledgerUnavailable();
  const session = await readSession(env, req, body);
  if (!session) return json({ approved: false, error: 'Sign in with Pi before approving a payment.' }, 401);

  try {
    const paymentRes = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (!paymentRes.ok) return json({ approved: false, error: 'Could not load Pi payment for approval.' }, 502);
    const check = await validatePaymentAgainstQuote(env, paymentRes.data, session, {
      paymentId,
      allowCreatedBeforeExpiry: false,
      requireVerified: false,
    });
    if (!check.ok) return json({ approved: false, error: check.reason }, check.status);

    const db = paymentsDb(env);
    if (!db) return ledgerUnavailable();
    const meta = paymentRes.data && typeof paymentRes.data.metadata === 'object' ? paymentRes.data.metadata : null;
    const metaRid = meta && typeof meta.reservationId === 'string' ? meta.reservationId.trim() : '';
    const bodyRid = body && typeof body.reservationId === 'string' ? body.reservationId.trim() : '';
    const bound = await bindPaymentForApproval(env, db, session.uid, paymentId, metaRid || bodyRid, check.sku, Date.now(), paymentRes.data);
    if (!bound.ok) return json({ approved: false, error: bound.error, blocked: true }, bound.status || 409);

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
  if (!checkoutActive(env)) {
    return json({ completed: false, error: !paidUnlocksEnabled(env) ? checkoutDisabledReason(env) : 'Payment completion unavailable' }, 503);
  }
  const session = await readSession(env, req, body);
  if (!session) return json({ completed: false, error: 'Sign in with Pi before completing a payment.' }, 401);

  try {
    const paymentRes = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (!paymentRes.ok) return json({ completed: false, error: 'Could not load Pi payment for completion.' }, 502);
    const check = await validatePaymentAgainstQuote(env, paymentRes.data, session, {
      paymentId,
      allowCreatedBeforeExpiry: true,
      requireVerified: false,
    });
    if (!check.ok) return json({ completed: false, error: check.reason }, check.status);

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
  if (!paymentId || !Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, sku)) {
    return json({ verified: false, reason: 'Missing payment or unknown pass. Paid features stay locked.' }, 400);
  }
  if (!checkoutActive(env)) {
    return json({ verified: false, reason: checkoutDisabledReason(env) }, 503);
  }
  const session = await readSession(env, req, body);
  if (!session) {
    return json({ verified: false, reason: 'Sign in with Pi to verify your payment. Paid features stay locked.' }, 401);
  }
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (!result.ok) {
      return json({ verified: false, reason: 'Payment was not verified. Paid features stay locked.' }, 402);
    }
    const now = Date.now();
    const check = await validatePaymentAgainstQuote(env, result.data, session, {
      paymentId,
      expectedSku: sku,
      allowCreatedBeforeExpiry: true,
      requireVerified: true,
      now,
    });
    if (!check.ok) {
      return json({ verified: false, reason: check.reason + ' Paid features stay locked.' }, check.status);
    }

    // Preserve the original expiry deterministically when the same user retries verification.
    const baseMs = check.paymentCreatedMs ?? check.quote.iat;
    const exp = baseMs + ENTITLEMENT_TTL_MS;
    if (exp <= now) {
      return json({ verified: false, reason: 'This pass has expired. Paid features stay locked.' }, 402);
    }

    const token = await issueEntitlement(env, { sku, paymentId, uid: session.uid, exp });
    if (!token) {
      return json({ verified: false, reason: 'Could not issue a verified unlock. Paid features stay locked.' }, 503);
    }
    const recorded = await recordUnlockAndResolve(env, session.uid, paymentId, sku, paymentReservationId(result.data));
    if (!recorded.ok) {
      return json({ verified: false, reason: 'Could not record the unlock. Paid features stay locked.' }, 503);
    }
    return json({ verified: true, sku, token, exp, attribution: 'Powered by PegPay', custody: 'non-custodial' });
  } catch {
    return json({ verified: false, reason: 'Payment verification failed. Paid features stay locked.' }, 502);
  }
}

async function handleRestore(req, env) {
  if (req.method !== 'POST') return json({ verified: false, reason: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  if (!paymentId) {
    return json({ verified: false, reason: 'Missing payment. Paid features stay locked.' }, 400);
  }
  if (!checkoutActive(env)) {
    return json({ verified: false, reason: checkoutDisabledReason(env) }, 503);
  }
  const session = await readSession(env, req, body);
  if (!session) {
    return json({ verified: false, reason: 'Sign in with Pi to restore your purchase. Paid features stay locked.' }, 401);
  }
  try {
    // Re-verify the payment with Pi Platform. The pass comes from the payment itself, never from the client.
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (!result.ok || !result.data || typeof result.data !== 'object') {
      return json({ verified: false, reason: 'Payment was not verified. Paid features stay locked.' }, 402);
    }
    const payment = result.data;
    const status = payment.status && typeof payment.status === 'object' ? payment.status : {};
    if (status.cancelled || status.user_cancelled) {
      return json(
        {
          verified: false,
          cancelled: true,
          reason: 'This Pi payment was canceled. You can pay again.',
        },
        402
      );
    }
    const tx = payment.transaction && typeof payment.transaction === 'object' ? payment.transaction : null;
    const txid = tx && typeof tx.txid === 'string' ? tx.txid.trim() : '';
    if (!txid) {
      return json(
        {
          verified: false,
          open: true,
          reason: 'This Pi payment has no transaction yet. Finish or cancel it in Pi Wallet, then restore again.',
        },
        409
      );
    }
    const now = Date.now();
    const check = await validatePaymentAgainstQuote(env, payment, session, {
      paymentId,
      allowCreatedBeforeExpiry: true,
      requireVerified: true,
      allowQuoteSkuFallback: true,
      now,
    });
    if (!check.ok) {
      const cancelled = check.reason === 'Payment was canceled.';
      return json(
        {
          verified: false,
          ...(cancelled ? { cancelled: true } : {}),
          reason: check.reason + ' Paid features stay locked.',
        },
        check.status
      );
    }
    const sku = check.sku;
    const baseMs = check.paymentCreatedMs ?? check.quote.iat;
    const exp = baseMs + ENTITLEMENT_TTL_MS;
    if (exp <= now) {
      return json({ verified: false, reason: 'This pass has expired. Paid features stay locked.' }, 402);
    }
    const token = await issueEntitlement(env, { sku, paymentId, uid: session.uid, exp });
    if (!token) {
      return json({ verified: false, reason: 'Could not issue a verified unlock. Paid features stay locked.' }, 503);
    }
    const recorded = await recordUnlockAndResolve(env, session.uid, paymentId, sku, paymentReservationId(payment));
    if (!recorded.ok) {
      return json({ verified: false, reason: 'Could not record the unlock. Paid features stay locked.' }, 503);
    }
    return json({ verified: true, restored: true, sku, token, exp, attribution: 'Powered by PegPay', custody: 'non-custodial' });
  } catch {
    return json({ verified: false, reason: 'Purchase restore failed. Paid features stay locked.' }, 502);
  }
}

async function handleEntitlement(req, env) {
  if (req.method !== 'POST') return json({ skus: [], verified: false }, 405);
  const body = await readJsonBody(req);
  if (!entitlementSecret(env)) {
    return json({ skus: [], verified: false }, 503);
  }
  const session = await readSession(env, req, body);
  if (!session) {
    return json({ skus: [], verified: false }, 401);
  }
  const tokens = body && Array.isArray(body.tokens) ? body.tokens : [];
  const skus = [];
  const now = Date.now();
  for (const token of tokens) {
    const payload = await readEntitlement(env, token, now);
    if (payload && payload.uid === session.uid && !skus.includes(payload.sku)) {
      skus.push(payload.sku);
    }
  }
  return json({ skus, verified: skus.length > 0 });
}


async function handleCheckoutStatus(req, env) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json({ checkoutEnabled: false }, 405);
  const enabledFlag = paidUnlocksEnabled(env);
  const checkoutEnabled = checkoutActive(env);
  return json({
    checkoutEnabled,
    paidUnlocksEnabled: enabledFlag,
    reason: checkoutEnabled
      ? null
      : !enabledFlag
        ? 'Checkout is currently disabled until paid unlocks are enabled.'
        : 'Checkout is unavailable because payment verification is not configured.',
  });
}

/**
 * Report the status of a pending Pi payment.
 * The client deletes a pending record only when Pi confirms the payment was cancelled
 * and the signed-in account is the confirmed payer.
 * A payment Pi does not know (404), and a payment that is not approved and has no
 * transaction (which is also the state while approval is still pending), are archived
 * instead, so the payment ID stays recoverable. Neither is ever cleared.
 * When verification is not configured, or Pi cannot be reached, the status is unknown.
 */
async function handlePaymentStatus(req, env) {
  if (req.method !== 'POST') return json({ status: 'unknown', clear: false }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  if (!paymentId) return json({ status: 'unknown', clear: false, reason: 'Missing payment.' }, 400);
  if (!checkoutActive(env)) {
    return json(
      {
        status: 'unknown',
        clear: false,
        configured: false,
        reason: checkoutDisabledReason(env),
      },
      503
    );
  }
  const session = await readSession(env, req, body);
  if (!session) {
    return json({ status: 'unknown', clear: false, reason: 'Sign in with Pi to check this payment.' }, 401);
  }
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (result.status === 404) {
      return json({
        status: 'nonexistent',
        clear: false,
        archive: true,
        reason: 'Pi has no record of this payment right now. The payment ID is kept so you can restore it later.',
      });
    }
    if (!result.ok || !result.data || typeof result.data !== 'object') {
      return json({ status: 'unknown', clear: false, reason: 'Could not check this Pi payment. Paid features stay locked.' }, 502);
    }
    const payment = result.data;
    const payerUid = typeof payment.user_uid === 'string' ? payment.user_uid.trim() : '';
    const payer = payerUid ? { payerMatches: payerUid === session.uid } : {};
    const st = payment.status && typeof payment.status === 'object' ? payment.status : {};
    if (st.cancelled || st.user_cancelled) {
      // Only the confirmed payer may have the saved record deleted.
      const payerConfirmed = payerUid !== '' && payerUid === session.uid;
      return json({
        status: 'cancelled',
        clear: payerConfirmed,
        ...(payerConfirmed ? {} : { archive: true }),
        ...payer,
        reason: payerConfirmed
          ? 'This Pi payment was canceled. You can pay again.'
          : 'This Pi payment was canceled. The payment ID is kept until the payer is confirmed.',
      });
    }
    const tx = payment.transaction && typeof payment.transaction === 'object' ? payment.transaction : null;
    const txid = tx && typeof tx.txid === 'string' ? tx.txid.trim() : '';
    if (st.developer_approved === false && !txid && st.transaction_verified !== true && st.developer_completed !== true) {
      // This is also the state of a payment still waiting for approval, so never clear it.
      return json({
        status: 'awaiting_approval',
        clear: false,
        archive: true,
        ...payer,
        reason: 'This Pi payment is not approved yet. The payment ID is kept so you can restore it later.',
      });
    }
    if (!txid) {
      return json({ status: 'open', clear: false, ...payer, reason: 'This Pi payment is still open.' });
    }
    return json({ status: 'completed', clear: false, ...payer, reason: 'This Pi payment was completed. Restore it to unlock the pass.' });
  } catch {
    return json({ status: 'unknown', clear: false, reason: 'Could not check this Pi payment. Paid features stay locked.' }, 502);
  }
}

/**
 * Cancel an earlier unpaid Pi payment that is still awaiting approval before starting a new payment.
 * Only cancels when Pi confirms the signed-in user is the payer and the payment is unpaid and unapproved.
 */
async function handleCancelPayment(req, env) {
  if (req.method !== 'POST') return json({ cancelled: false, clear: false, error: 'Method not allowed' }, 405);
  const body = await readJsonBody(req);
  const paymentId = body && typeof body.paymentId === 'string' ? body.paymentId.trim() : '';
  if (!paymentId) return json({ cancelled: false, clear: false, error: 'Missing payment.' }, 400);
  if (!checkoutActive(env)) {
    return json({ cancelled: false, clear: false, error: checkoutDisabledReason(env) }, 503);
  }
  const session = await readSession(env, req, body);
  if (!session) {
    return json({ cancelled: false, clear: false, error: 'Sign in with Pi to cancel this payment.' }, 401);
  }
  try {
    const result = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId), 'GET');
    if (result.status === 404) {
      return json({
        cancelled: false,
        status: 'nonexistent',
        clear: false,
        reason: 'Pi has no record of this payment right now.',
      });
    }
    if (!result.ok || !result.data || typeof result.data !== 'object') {
      return json({ cancelled: false, status: 'unknown', clear: false, reason: 'Could not verify this Pi payment.' }, 502);
    }
    const payment = result.data;
    const payerUid = typeof payment.user_uid === 'string' ? payment.user_uid.trim() : '';
    if (payerUid && payerUid !== session.uid) {
      return json(
        { cancelled: false, clear: false, payerMatches: false, reason: 'This payment belongs to a different Pi account.' },
        403
      );
    }
    if (!payerUid) {
      return json({ cancelled: false, clear: false, reason: 'Could not confirm the payer of this Pi payment.' }, 409);
    }
    const st = payment.status && typeof payment.status === 'object' ? payment.status : {};
    if (st.cancelled || st.user_cancelled) {
      await markSlotResolvedForPayment(env, session.uid, paymentId);
      return json({
        cancelled: true,
        status: 'cancelled',
        clear: true,
        payerMatches: true,
        reason: 'This Pi payment was already canceled.',
      });
    }
    const tx = payment.transaction && typeof payment.transaction === 'object' ? payment.transaction : null;
    const txid = tx && typeof tx.txid === 'string' ? tx.txid.trim() : '';
    if (txid || st.transaction_verified === true || st.developer_completed === true) {
      return json(
        {
          cancelled: false,
          status: 'completed',
          clear: false,
          payerMatches: true,
          reason: 'This Pi payment was already completed. Restore it instead of paying again.',
        },
        409
      );
    }
    if (st.developer_approved === true) {
      return json(
        {
          cancelled: false,
          status: 'open',
          clear: false,
          payerMatches: true,
          reason: 'This Pi payment is already approved and open in Pi Wallet.',
        },
        409
      );
    }
    const cancelRes = await piPlatform(env, '/v2/payments/' + encodeURIComponent(paymentId) + '/cancel', 'POST');
    if (!cancelRes.ok) {
      return json(
        {
          cancelled: false,
          status: 'awaiting_approval',
          clear: false,
          payerMatches: true,
          reason: 'Could not cancel the earlier unpaid Pi payment.',
        },
        502
      );
    }
    await markSlotResolvedForPayment(env, session.uid, paymentId);
    return json({
      cancelled: true,
      status: 'cancelled',
      clear: true,
      payerMatches: true,
      reason: 'Earlier unpaid Pi payment was canceled.',
    });
  } catch {
    return json({ cancelled: false, status: 'unknown', clear: false, reason: 'Could not cancel this Pi payment.' }, 502);
  }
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
    let body = null;
    if (m === 'POST') {
      body = await readJsonBody(req);
      if (body && typeof body.sku === 'string') sku = body.sku;
    }
    if (!sku) sku = 'home_shelf_pass';
    if (!Object.prototype.hasOwnProperty.call(PEGPAY_SKUS, sku)) {
      return json({ error: 'Unknown SKU', skus: Object.keys(PEGPAY_SKUS) }, 400);
    }

    const rateInfo = await getPiUsdRate(env);
    const now = Date.now();
    const quote = buildQuote(sku, rateInfo, now);

    if (m === 'POST') {
      if (!checkoutActive(env)) {
        return json({ error: checkoutDisabledReason(env) }, 503);
      }
      const session = await readSession(env, req, body, now);
      if (!session) {
        return json({ error: 'Sign in with Pi to start checkout.' }, 401);
      }
      const quoteToken = await issueSignedQuote(env, quote, session.uid, now);
      if (!quoteToken) return json({ error: 'Signed quotes are not configured.' }, 503);
      return json({ ...quote, quoteToken });
    }

    if (checkoutActive(env)) {
      const session = await readSession(env, req, null, now);
      if (session) {
        const quoteToken = await issueSignedQuote(env, quote, session.uid, now);
        if (quoteToken) return json({ ...quote, quoteToken });
      }
    }
    return json(quote);
  }

  if (p === '/api/auth/pi') return handleAuthPi(req, env);
  if (p === '/api/pegpay/approve') return handleApprove(req, env);
  if (p === '/api/pegpay/complete') return handleComplete(req, env);
  if (p === '/api/pegpay/verify') return handleVerify(req, env);
  if (p === '/api/pegpay/entitlement') return handleEntitlement(req, env);
  if (p === '/api/pegpay/restore') return handleRestore(req, env);
  if (p === '/api/pegpay/payment-status') return handlePaymentStatus(req, env);
  if (p === '/api/pegpay/checkout-status') return handleCheckoutStatus(req, env);
  if (p === '/api/pegpay/cancel') return handleCancelPayment(req, env);
  if (p === '/api/pegpay/reserve') return handleReserve(req, env);
  if (p === '/api/pegpay/release-reservation') return handleReleaseReservation(req, env);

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
