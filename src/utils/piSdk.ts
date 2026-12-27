export interface PiInitConfig {
  version: '2.0';
  sandbox?: true;
}

export interface PiUser {
  uid: string;
  username: string;
}

export interface VerifiedPiAuth {
  user: PiUser;
  sessionToken: string | null;
}

export interface SandboxDetectContext {
  hostname?: string;
  referrer?: string;
  ancestorOrigins?: readonly string[] | ArrayLike<string>;
}

function isSandboxOrigin(raw: string | undefined | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname === 'sandbox.minepi.com';
  } catch {
    return false;
  }
}

export function isPiSandbox(ctx?: SandboxDetectContext): boolean {
  const hostname =
    ctx?.hostname ??
    (typeof window !== 'undefined' && window.location ? window.location.hostname : '');
  if (hostname === 'sandbox.minepi.com') return true;

  const referrer =
    ctx?.referrer ?? (typeof document !== 'undefined' ? document.referrer : '');
  if (isSandboxOrigin(referrer)) return true;

  const ancestors =
    ctx?.ancestorOrigins ??
    (typeof window !== 'undefined' && window.location ? window.location.ancestorOrigins : undefined);
  if (ancestors && typeof ancestors.length === 'number') {
    for (let i = 0; i < ancestors.length; i++) {
      if (isSandboxOrigin(ancestors[i])) return true;
    }
  }
  return false;
}

export function getPiInitConfig(ctx?: SandboxDetectContext): PiInitConfig {
  return isPiSandbox(ctx) ? { version: '2.0', sandbox: true } : { version: '2.0' };
}

let initialized = false;

export function initPiSdk(): boolean {
  if (typeof window === 'undefined') return false;
  const Pi = (window as unknown as { Pi?: { init?: (cfg: PiInitConfig) => void } }).Pi;
  if (!Pi || typeof Pi.init !== 'function') return false;
  if (!initialized) {
    Pi.init(getPiInitConfig());
    initialized = true;
  }
  return true;
}

export async function signInWithPi(): Promise<{ user: PiUser; accessToken: string; sessionToken: string | null }> {
  const Pi =
    typeof window !== 'undefined'
      ? (window as unknown as {
          Pi?: {
            authenticate?: (
              scopes: string[],
              onIncompletePaymentFound: (payment: unknown) => void
            ) => Promise<{ user: PiUser; accessToken: string }>;
          };
        }).Pi
      : null;

  if (!Pi || typeof Pi.authenticate !== 'function') {
    throw new Error(
      'Open PotCheck inside Pi Browser or Pi Developer Portal Sandbox to sign in with Pi.'
    );
  }

  initPiSdk();
  let incompletePayment: unknown = null;
  const auth = await Promise.race([
    Pi.authenticate(['username', 'payments'], (payment) => {
      incompletePayment = payment;
    }),
    new Promise<never>((_, reject) => {
      window.setTimeout(() => {
        reject(new Error('Pi sign-in did not finish. Open PotCheck inside Pi Browser and try Sign in with Pi again.'));
      }, 12000);
    }),
  ]);
  // Server-side verification: the Pages Worker checks the token with Pi Platform GET /v2/me and issues a signed session.
  // Never accept the client-side Pi user when verification is missing or unavailable.
  const verified = await verifyPiAccessToken(auth.accessToken);
  if (!verified.sessionToken || !verified.user.uid || !verified.user.username) {
    throw new Error('We could not verify your Pi sign-in. Please try signing in with Pi again.');
  }
  if (incompletePayment) {
    await recoverIncompletePayment(incompletePayment, verified.sessionToken);
  }
  return {
    user: verified.user,
    accessToken: auth.accessToken,
    sessionToken: verified.sessionToken,
  };
}

const RECOVERABLE_SKUS = new Set(['home_shelf_pass', 'sitter_season_pack']);

export const NO_TRANSACTION_MESSAGE =
  'Your Pi payment has no transaction yet. Finish or cancel it in Pi Wallet. Pay stays off until then, and you can restore the purchase afterwards.';
export const OPEN_PAYMENT_MESSAGE =
  'A Pi payment is still open. Finish or cancel it in Pi Wallet before starting another payment.';
export const RESTORE_AVAILABLE_MESSAGE =
  'A Pi payment was completed but the pass was not unlocked yet. Use Restore purchase on the Passes page. You will not need to pay again.';

const PENDING_KEY = 'potcheck.pending.payments';
const NOTICE_KEY = 'potcheck.payment.notice';

export interface PendingPayment {
  paymentId: string;
  txid: string;
  sku: string;
  /** open: no transaction yet or still in the wallet. awaiting_restore: completed (or completion attempted) but not unlocked. */
  state: 'open' | 'awaiting_restore';
}

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadPendingPayments(): PendingPayment[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(PENDING_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter((item) => typeof item.paymentId === 'string' && item.paymentId)
      .map((item) => ({
        paymentId: String(item.paymentId),
        txid: typeof item.txid === 'string' ? item.txid : '',
        sku: typeof item.sku === 'string' ? item.sku : '',
        state: item.state === 'open' ? 'open' : 'awaiting_restore',
      }));
  } catch {
    return [];
  }
}

function writePendingPayments(list: PendingPayment[]): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(PENDING_KEY, JSON.stringify(list));
  } catch {
    // Storage unavailable. The server can still restore by payment id if the user retries in this session.
  }
}

export function rememberPendingPayment(entry: PendingPayment): void {
  if (!entry.paymentId) return;
  const list = loadPendingPayments().filter((item) => item.paymentId !== entry.paymentId);
  list.push(entry);
  writePendingPayments(list);
}

export function forgetPendingPayment(paymentId: string): void {
  writePendingPayments(loadPendingPayments().filter((item) => item.paymentId !== paymentId));
}

/** True while a Pi payment is open or a completed payment is still waiting to be restored. */
export function isPayBlockedByPendingPayment(): boolean {
  return loadPendingPayments().length > 0;
}

export function hasOpenPiPayment(): boolean {
  return loadPendingPayments().some((item) => item.state === 'open');
}

export function hasRestorablePayment(): boolean {
  return loadPendingPayments().some((item) => item.state === 'awaiting_restore');
}

export function loadPaymentNotice(): string | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(NOTICE_KEY);
    return raw && raw.trim() ? raw : null;
  } catch {
    return null;
  }
}

export function savePaymentNotice(message: string | null): void {
  const store = storage();
  if (!store) return;
  try {
    if (message) store.setItem(NOTICE_KEY, message);
    else store.removeItem(NOTICE_KEY);
  } catch {
    // ignore
  }
}

function storeEntitlementToken(token: string): void {
  const store = storage();
  if (!store) return;
  const existingRaw = store.getItem('potcheck.entitlement.tokens');
  let existing: string[] = [];
  try {
    const parsed = existingRaw ? (JSON.parse(existingRaw) as unknown) : [];
    if (Array.isArray(parsed)) existing = parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    existing = [];
  }
  if (!existing.includes(token)) {
    store.setItem('potcheck.entitlement.tokens', JSON.stringify([...existing, token]));
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function authHeaders(sessionToken: string) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: 'Bearer ' + sessionToken,
  };
}

export interface RestoreResult {
  restored: boolean;
  sku?: string;
  token?: string;
  message: string;
}

/**
 * Restore purchases whose unlock was not saved (for example verification failed after the Pi payment was completed).
 * The server re-verifies each payment with Pi and only issues an unlock to the original payer.
 */
export async function restorePurchases(sessionToken: string | null): Promise<RestoreResult> {
  if (!sessionToken) {
    return { restored: false, message: 'Sign in with Pi to restore your purchase.' };
  }
  const pending = loadPendingPayments();
  if (pending.length === 0) {
    return { restored: false, message: 'No purchase is waiting to be restored on this device.' };
  }
  let restoredAny = false;
  let lastSku: string | undefined;
  let lastToken: string | undefined;
  let message = 'No purchase could be restored yet. Paid features stay locked.';
  for (const item of pending) {
    try {
      const res = await fetch('/api/pegpay/restore', {
        method: 'POST',
        headers: authHeaders(sessionToken),
        body: JSON.stringify({ paymentId: item.paymentId }),
      });
      const data = (await res.json().catch(() => null)) as
        | { verified?: boolean; sku?: string; token?: string; reason?: string; open?: boolean }
        | null;
      if (res.ok && data?.verified === true && typeof data.token === 'string' && data.token && typeof data.sku === 'string') {
        storeEntitlementToken(data.token);
        forgetPendingPayment(item.paymentId);
        restoredAny = true;
        lastSku = data.sku;
        lastToken = data.token;
        continue;
      }
      if (data?.open === true || res.status === 409) {
        rememberPendingPayment({ ...item, state: 'open' });
        message = NO_TRANSACTION_MESSAGE;
        continue;
      }
      if (res.status === 403) {
        // Not the original payer. Keep the record for the payer, but never unlock this account.
        message = 'This payment belongs to a different Pi account. Paid features stay locked.';
        continue;
      }
      message = (data?.reason || 'Purchase could not be restored yet. Paid features stay locked.');
    } catch {
      message = 'Could not reach the restore service. Try Restore purchase again. Paid features stay locked.';
    }
  }
  if (restoredAny) {
    savePaymentNotice(null);
    return { restored: true, sku: lastSku, token: lastToken, message: 'Purchase restored. Your pass is unlocked.' };
  }
  savePaymentNotice(message);
  return { restored: false, message };
}

/**
 * Finish an incomplete Pi payment found during sign-in.
 * Uses the signed session. Never unlocks locally unless /api/pegpay/verify returns a verified token.
 * Records the payment before completing it so a failed unlock can be restored later without paying again.
 * Failures stay locked and do not undo a successful sign-in.
 */
export async function recoverIncompletePayment(payment: unknown, sessionToken: string): Promise<void> {
  if (!sessionToken) return;
  const record = asRecord(payment);
  if (!record) return;
  const paymentId = typeof record.identifier === 'string' ? record.identifier.trim() : '';
  if (!paymentId) return;
  const tx = asRecord(record.transaction);
  const txid = tx && typeof tx.txid === 'string' ? tx.txid.trim() : '';
  const metadata = asRecord(record.metadata);
  const sku = metadata && typeof metadata.sku === 'string' ? metadata.sku.trim() : '';
  const headers = authHeaders(sessionToken);
  try {
    if (!txid) {
      rememberPendingPayment({ paymentId, txid: '', sku, state: 'open' });
      savePaymentNotice(NO_TRANSACTION_MESSAGE);
      await fetch('/api/pegpay/approve', {
        method: 'POST',
        headers,
        body: JSON.stringify({ paymentId }),
      });
      return;
    }
    // Keep a recoverable record before completion, so the payment can be restored if it stops being incomplete.
    rememberPendingPayment({ paymentId, txid, sku, state: 'awaiting_restore' });
    await fetch('/api/pegpay/complete', {
      method: 'POST',
      headers,
      body: JSON.stringify({ paymentId, txid }),
    });
    if (!RECOVERABLE_SKUS.has(sku)) {
      savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
      return;
    }
    const res = await fetch('/api/pegpay/verify', {
      method: 'POST',
      headers,
      body: JSON.stringify({ paymentId, txid, sku }),
    });
    const data = (await res.json().catch(() => null)) as { verified?: boolean; token?: string } | null;
    if (res.ok && data?.verified === true && typeof data.token === 'string' && data.token) {
      storeEntitlementToken(data.token);
      forgetPendingPayment(paymentId);
      savePaymentNotice(null);
      return;
    }
    savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
  } catch {
    // Incomplete-payment recovery failed. Paid features stay locked; the pending record allows a restore.
    if (txid) savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
  }
}

/**
 * POST the Pi accessToken to /api/auth/pi for server-side verification and a signed session token.
 * Throws when verification is unavailable (network failure, 404, or 405), the server rejects the token (401),
 * signing is unconfigured (503), or verification fails (502). Never falls back to the client-side Pi user.
 */
export async function verifyPiAccessToken(accessToken: string): Promise<VerifiedPiAuth> {
  let res: Response;
  try {
    res = await fetch('/api/auth/pi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ accessToken }),
    });
  } catch {
    throw new Error('We could not verify your Pi sign-in. Please try signing in with Pi again.');
  }
  if (res.status === 404 || res.status === 405) {
    throw new Error('Pi sign-in verification is unavailable. Please try signing in with Pi again.');
  }
  const data = (await res.json().catch(() => null)) as
    | { verified?: boolean; user?: { uid?: string; username?: string }; sessionToken?: string; error?: string }
    | null;
  if (res.ok && data?.verified && data.user?.uid && data.user?.username && typeof data.sessionToken === 'string' && data.sessionToken) {
    return {
      user: { uid: data.user.uid, username: data.user.username },
      sessionToken: data.sessionToken,
    };
  }
  throw new Error(data?.error || 'We could not verify your Pi sign-in. Please try signing in with Pi again.');
}
