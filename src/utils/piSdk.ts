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
  /** Pi uid of the account that started the payment. Empty means not yet bound to an account. */
  uid: string;
  /** open: no transaction yet or still in the wallet. awaiting_restore: completed (or completion attempted) but not unlocked. */
  state: 'open' | 'awaiting_restore';
  /** Set aside by the user when the server could not determine the payment status. Does not block Pay. The ID stays available for manual restore. */
  archived?: boolean;
  /** Accounts the server confirmed are not the payer of an unassigned legacy record. */
  excludedUids?: string[];
  /** True after a status check could not determine the payment status. */
  statusUnknown?: boolean;
}

let memoryPending: PendingPayment[] | null = null;
let memoryNotice: string | null | undefined;
let storageFailed = false;
let activeUid: string | null = null;

function storage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    storageFailed = true;
    return null;
  }
}

function normalizePending(parsed: unknown): PendingPayment[] {
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.paymentId === 'string' && item.paymentId)
    .map((item) => ({
      paymentId: String(item.paymentId),
      txid: typeof item.txid === 'string' ? item.txid : '',
      sku: typeof item.sku === 'string' ? item.sku : '',
      uid: typeof item.uid === 'string' ? item.uid : '',
      state: item.state === 'open' ? 'open' : 'awaiting_restore',
      ...(item.archived === true ? { archived: true } : {}),
      ...(item.statusUnknown === true ? { statusUnknown: true } : {}),
      ...(Array.isArray(item.excludedUids)
        ? { excludedUids: item.excludedUids.filter((uid): uid is string => typeof uid === 'string' && Boolean(uid)) }
        : {}),
    }));
}

function readStoredPending(): PendingPayment[] | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(PENDING_KEY);
    return normalizePending(raw ? (JSON.parse(raw) as unknown) : []);
  } catch {
    storageFailed = true;
    return null;
  }
}

function allPendingPayments(): PendingPayment[] {
  const stored = readStoredPending();
  if (storageFailed && memoryPending) return memoryPending.map((item) => ({ ...item }));
  if (stored) return stored.map((item) => ({ ...item }));
  if (memoryPending) return memoryPending.map((item) => ({ ...item }));
  return [];
}

function belongsToActiveUser(item: PendingPayment): boolean {
  // Legacy records with no uid stay unassigned until the server confirms the payer.
  // They remain visible to each signed-in account so the original payer can still find them.
  if (activeUid && item.excludedUids?.includes(activeUid)) return false;
  if (!activeUid) return !item.uid;
  return !item.uid || item.uid === activeUid;
}

export function resetPendingPaymentMemory(): void {
  memoryPending = null;
  memoryNotice = undefined;
  storageFailed = false;
  activeUid = null;
}

export function setActivePaymentUser(uid: string | null): void {
  // Do not bind unassigned legacy records to whichever account signs in first.
  activeUid = uid && uid.trim() ? uid.trim() : null;
}

export function pendingStorageFailed(): boolean {
  return storageFailed;
}

export function loadPendingPayments(): PendingPayment[] {
  return allPendingPayments().filter(belongsToActiveUser);
}

export function pendingPaymentIds(): string[] {
  return loadPendingPayments().map((item) => item.paymentId);
}

export function pendingPaymentRecords(): PendingPayment[] {
  return loadPendingPayments();
}

function writePendingPayments(list: PendingPayment[]): void {
  memoryPending = list.map((item) => ({ ...item }));
  const store = storage();
  if (!store) {
    storageFailed = true;
    return;
  }
  try {
    store.setItem(PENDING_KEY, JSON.stringify(list));
    storageFailed = false;
  } catch {
    storageFailed = true;
  }
}

export function rememberPendingPayment(entry: Omit<PendingPayment, 'uid'> & { uid?: string }): void {
  if (!entry.paymentId) return;
  const uid = (entry.uid || activeUid || '').trim();
  const previous = allPendingPayments().find((item) => item.paymentId === entry.paymentId);
  const all = allPendingPayments().filter((item) => item.paymentId !== entry.paymentId);
  all.push({
    paymentId: entry.paymentId,
    txid: entry.txid,
    sku: entry.sku,
    // An existing unassigned legacy record stays unassigned until the server confirms the payer.
    uid: previous ? previous.uid : uid,
    state: entry.state,
    ...(previous?.archived ? { archived: true } : {}),
    ...(previous?.excludedUids ? { excludedUids: previous.excludedUids } : {}),
  });
  writePendingPayments(all);
}

export function forgetPendingPayment(paymentId: string): void {
  writePendingPayments(allPendingPayments().filter((item) => item.paymentId !== paymentId));
}

/** True while this account has an open Pi payment or a completed payment still waiting to be restored.
 * Archived records and unassigned legacy records do not block Pay. */
export function isPayBlockedByPendingPayment(): boolean {
  return loadPendingPayments().some((item) => {
    if (item.archived) return false;
    if (!item.uid) return !activeUid;
    return item.uid === activeUid;
  });
}

export function hasOpenPiPayment(): boolean {
  return loadPendingPayments().some((item) => !item.archived && item.state === 'open');
}

export function hasRestorablePayment(): boolean {
  return loadPendingPayments().some((item) => item.state === 'awaiting_restore');
}

function updatePending(paymentId: string, patch: (item: PendingPayment) => PendingPayment): void {
  writePendingPayments(allPendingPayments().map((item) => (item.paymentId === paymentId ? patch(item) : item)));
}

/** Bind an unassigned legacy record only after the server confirms the signed-in account is the payer. */
function bindPendingToConfirmedPayer(paymentId: string): void {
  if (!activeUid) return;
  updatePending(paymentId, (item) => (item.uid ? item : { ...item, uid: activeUid as string }));
}

/** The server confirmed this account is not the payer. Leave the record unassigned for the original payer. */
function excludeActiveUserFromPending(paymentId: string): void {
  if (!activeUid) return;
  const uid = activeUid;
  updatePending(paymentId, (item) => {
    if (item.uid) return item;
    const excluded = item.excludedUids ?? [];
    return excluded.includes(uid) ? item : { ...item, excludedUids: [...excluded, uid] };
  });
}

function markStatusUnknown(paymentId: string, unknown: boolean): void {
  updatePending(paymentId, (item) => {
    if (unknown) return { ...item, statusUnknown: true };
    const next = { ...item };
    delete next.statusUnknown;
    return next;
  });
}

/** Archive a pending record whose status could not be determined, so Pay can be retried. Keeps the ID for manual restore. */
export function archivePendingPayment(paymentId: string): boolean {
  const item = allPendingPayments().find((entry) => entry.paymentId === paymentId);
  if (!item || !belongsToActiveUser(item) || item.statusUnknown !== true) return false;
  updatePending(paymentId, (entry) => ({ ...entry, archived: true }));
  return true;
}

export async function fetchCheckoutEnabled(): Promise<boolean> {
  try {
    const res = await fetch('/api/pegpay/checkout-status', { headers: { Accept: 'application/json' } });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { checkoutEnabled?: boolean } | null;
    return data?.checkoutEnabled === true;
  } catch {
    return false;
  }
}

export function loadPaymentNotice(): string | null {
  if (memoryNotice !== undefined) return memoryNotice;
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
  memoryNotice = message && message.trim() ? message : null;
  const store = storage();
  if (!store) {
    storageFailed = true;
    return;
  }
  try {
    if (message) store.setItem(NOTICE_KEY, message);
    else store.removeItem(NOTICE_KEY);
  } catch {
    storageFailed = true;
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
export async function restorePurchases(sessionToken: string | null, paymentId?: string): Promise<RestoreResult> {
  if (!sessionToken) {
    return { restored: false, message: 'Sign in with Pi to restore your purchase.' };
  }
  const manualId = typeof paymentId === 'string' ? paymentId.trim() : '';
  const pending = manualId
    ? [{ paymentId: manualId, txid: '', sku: '', uid: activeUid || '', state: 'awaiting_restore' as const }]
    : loadPendingPayments();
  if (pending.length === 0) {
    return { restored: false, message: 'No purchase is waiting to be restored on this device. Enter a Pi payment ID to restore on another device.' };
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
        | { verified?: boolean; sku?: string; token?: string; reason?: string; open?: boolean; cancelled?: boolean }
        | null;
      if (res.ok && data?.verified === true && typeof data.token === 'string' && data.token && typeof data.sku === 'string') {
        storeEntitlementToken(data.token);
        forgetPendingPayment(item.paymentId);
        restoredAny = true;
        lastSku = data.sku;
        lastToken = data.token;
        continue;
      }
      if (data?.cancelled === true) {
        // Restore does not say who paid, so confirm the payer through the status check before deleting.
        try {
          const checked = await readPaymentStatus(item.paymentId, sessionToken);
          const status = typeof checked.data?.status === 'string' ? checked.data.status : 'unknown';
          if (checked.http === 200 && mayDeletePending(checked.data)) {
            forgetPendingPayment(item.paymentId);
            message = 'This Pi payment was canceled. You can pay again.';
            continue;
          }
          if (checked.http === 200 && shouldArchivePending(checked.data, status)) {
            applyPayerConfirmation(item.paymentId, checked.data);
            archiveKeptPending(item.paymentId);
            message = 'This Pi payment was canceled. The payment ID is kept so you can restore it later.';
            continue;
          }
        } catch {
          // Keep the record when the payer cannot be confirmed.
        }
        message = 'This Pi payment was canceled. The payment ID is kept so you can restore it later.';
        continue;
      }
      if (res.status === 403) {
        excludeActiveUserFromPending(item.paymentId);
        message = 'This payment belongs to a different Pi account. Paid features stay locked.';
        continue;
      }
      try {
        const checked = await readPaymentStatus(item.paymentId, sessionToken);
        const status = typeof checked.data?.status === 'string' ? checked.data.status : 'unknown';
        if (checked.http === 200 && mayDeletePending(checked.data)) {
          forgetPendingPayment(item.paymentId);
          message = checked.data?.reason || 'This Pi payment was canceled. You can pay again.';
          continue;
        }
        if (checked.http === 200 && shouldArchivePending(checked.data, status)) {
          applyPayerConfirmation(item.paymentId, checked.data);
          archiveKeptPending(item.paymentId);
          message = checked.data?.reason || 'The payment ID is kept so you can restore it later.';
          continue;
        }
        if (checked.http === 200 && status !== 'unknown') {
          applyPayerConfirmation(item.paymentId, checked.data);
          markStatusUnknown(item.paymentId, false);
        } else {
          markStatusUnknown(item.paymentId, true);
        }
      } catch {
        markStatusUnknown(item.paymentId, true);
      }
      if (data?.open === true || res.status === 409) {
        rememberPendingPayment({ ...item, state: 'open' });
        message = NO_TRANSACTION_MESSAGE;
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

type PaymentStatusReport = {
  status?: string;
  clear?: boolean;
  archive?: boolean;
  payerMatches?: boolean;
  reason?: string;
};

/** Delete a saved record only when Pi confirmed cancellation and the signed-in account is the confirmed payer. */
function mayDeletePending(data: PaymentStatusReport | null): boolean {
  return Boolean(data && data.clear === true && data.status === 'cancelled' && data.payerMatches === true);
}

/** Statuses that must keep the payment ID: archive the record instead of deleting it. */
function shouldArchivePending(data: PaymentStatusReport | null, status: string): boolean {
  if (!data) return false;
  if (data.archive === true) return true;
  if (status === 'nonexistent' || status === 'never_approved' || status === 'awaiting_approval') return true;
  // A clear signal without a confirmed payer (for example another account's legacy record) is archived, never deleted.
  return data.clear === true && data.payerMatches !== true;
}

/** Archive a record the server says must be kept, so the payment ID stays available for restore. */
function archiveKeptPending(paymentId: string): void {
  markStatusUnknown(paymentId, true);
  archivePendingPayment(paymentId);
}

async function readPaymentStatus(paymentId: string, sessionToken: string): Promise<{ http: number; data: PaymentStatusReport | null }> {
  const res = await fetch('/api/pegpay/payment-status', {
    method: 'POST',
    headers: authHeaders(sessionToken),
    body: JSON.stringify({ paymentId }),
  });
  const data = (await res.json().catch(() => null)) as PaymentStatusReport | null;
  return { http: res.status, data };
}

function applyPayerConfirmation(paymentId: string, data: PaymentStatusReport | null): void {
  if (!data || typeof data.payerMatches !== 'boolean') return;
  if (data.payerMatches) bindPendingToConfirmedPayer(paymentId);
  else excludeActiveUserFromPending(paymentId);
}

/**
 * Ask the server whether a pending payment was canceled, never approved, or does not exist.
 * Clears the local record only for those confirmed statuses.
 * If the status cannot be determined, the record stays and can be archived, and its ID stays available for manual restore.
 * A completed payment is restored only when the server verifies it for the original payer.
 */
export async function reconcilePendingPayment(paymentId: string, sessionToken: string | null): Promise<'cleared' | 'kept' | 'restored'> {
  if (!paymentId || !sessionToken) return 'kept';
  try {
    const { http, data } = await readPaymentStatus(paymentId, sessionToken);
    const status = typeof data?.status === 'string' ? data.status : 'unknown';
    if (http === 200 && mayDeletePending(data)) {
      forgetPendingPayment(paymentId);
      return 'cleared';
    }
    if (http === 200 && shouldArchivePending(data, status)) {
      applyPayerConfirmation(paymentId, data);
      archiveKeptPending(paymentId);
      return 'kept';
    }
    if (http === 403) {
      excludeActiveUserFromPending(paymentId);
      markStatusUnknown(paymentId, true);
      return 'kept';
    }
    if (http !== 200 || status === 'unknown') {
      markStatusUnknown(paymentId, true);
      return 'kept';
    }
    applyPayerConfirmation(paymentId, data);
    markStatusUnknown(paymentId, false);
    if (status === 'completed' && data?.payerMatches !== false) {
      const restored = await restorePurchases(sessionToken, paymentId);
      if (restored.restored) return 'restored';
    }
    return 'kept';
  } catch {
    markStatusUnknown(paymentId, true);
    return 'kept';
  }
}

export async function reconcileCurrentPendingPayments(sessionToken: string | null): Promise<void> {
  for (const item of loadPendingPayments()) {
    await reconcilePendingPayment(item.paymentId, sessionToken);
  }
}

function unarchivePendingPayment(paymentId: string, state: 'open' | 'awaiting_restore'): void {
  updatePending(paymentId, (item) => {
    const next: PendingPayment = { ...item, state };
    delete next.archived;
    delete next.statusUnknown;
    return next;
  });
}

type CancelPaymentReport = {
  cancelled?: boolean;
  status?: string;
  clear?: boolean;
  payerMatches?: boolean;
  reason?: string;
  error?: string;
};

async function cancelUnpaidPayment(
  paymentId: string,
  sessionToken: string
): Promise<{ http: number; data: CancelPaymentReport | null }> {
  const res = await fetch('/api/pegpay/cancel', {
    method: 'POST',
    headers: authHeaders(sessionToken),
    body: JSON.stringify({ paymentId }),
  });
  const data = (await res.json().catch(() => null)) as CancelPaymentReport | null;
  return { http: res.status, data };
}

export interface PrePaymentCheckResult {
  allowed: boolean;
  reason?: 'open_payment' | 'unauthenticated' | 'already_completed' | 'verification_failed' | 'archived_unpaid_warning';
  needsConfirmation?: boolean;
  restored?: boolean;
  sku?: string;
  token?: string;
  paymentId?: string;
  message?: string;
}

/**
 * Recheck all archived payments for the active user on the server before starting a new Pi payment.
 * - Completed archived payment: un-archives it, attempts restore, and prevents a second payment.
 * - Open archived payment: un-archives it and prevents a second payment.
 * - Awaiting approval: attempts server-side cancel; if cancelled, clears it, otherwise warns the user clearly.
 * - Nonexistent (Pi 404): warns the user clearly before allowing a new payment while keeping the ID archived.
 * - Any server/network/unknown status error: fails closed and prevents starting a new payment.
 */
export async function prepareForNewPayment(
  sessionToken: string | null,
  _opts?: { allowUnpaidArchivedConfirmation?: boolean }
): Promise<PrePaymentCheckResult> {
  if (isPayBlockedByPendingPayment()) {
    return { allowed: false, reason: 'open_payment', message: OPEN_PAYMENT_MESSAGE };
  }
  const archived = loadPendingPayments().filter((item) => item.archived);
  if (archived.length === 0) {
    return { allowed: true };
  }
  if (!sessionToken) {
    return {
      allowed: false,
      reason: 'unauthenticated',
      message: 'Sign in with Pi so we can verify your earlier archived payment before starting a new one.',
    };
  }

  const warnings: Array<{ paymentId: string; detail: string }> = [];

  for (const item of archived) {
    let checked: { http: number; data: PaymentStatusReport | null };
    try {
      checked = await readPaymentStatus(item.paymentId, sessionToken);
    } catch {
      markStatusUnknown(item.paymentId, true);
      return {
        allowed: false,
        reason: 'verification_failed',
        paymentId: item.paymentId,
        message:
          'Could not verify the status of earlier archived payment ' +
          item.paymentId +
          '. Pay is paused so you are not charged twice.',
      };
    }

    if (checked.http === 403 || checked.data?.payerMatches === false) {
      excludeActiveUserFromPending(item.paymentId);
      continue;
    }

    const status = typeof checked.data?.status === 'string' ? checked.data.status : 'unknown';
    if (checked.http !== 200 || status === 'unknown') {
      markStatusUnknown(item.paymentId, true);
      return {
        allowed: false,
        reason: 'verification_failed',
        paymentId: item.paymentId,
        message:
          (checked.data?.reason || 'Could not verify the status of earlier archived payment ' + item.paymentId + '.') +
          ' Pay is paused so you are not charged twice.',
      };
    }

    applyPayerConfirmation(item.paymentId, checked.data);

    if (status === 'completed') {
      unarchivePendingPayment(item.paymentId, 'awaiting_restore');
      const restored = await restorePurchases(sessionToken, item.paymentId);
      if (restored.restored) {
        return {
          allowed: false,
          reason: 'already_completed',
          restored: true,
          sku: restored.sku,
          token: restored.token,
          paymentId: item.paymentId,
          message:
            'Your earlier Pi payment (' +
            item.paymentId +
            ') already completed and your pass has been restored. You do not need to pay again.',
        };
      }
      savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
      return {
        allowed: false,
        reason: 'already_completed',
        restored: false,
        paymentId: item.paymentId,
        message:
          'Your earlier Pi payment (' +
          item.paymentId +
          ') was completed. Use Restore purchase on the Passes page instead of paying again.',
      };
    }

    if (status === 'open') {
      unarchivePendingPayment(item.paymentId, 'open');
      savePaymentNotice(OPEN_PAYMENT_MESSAGE);
      return {
        allowed: false,
        reason: 'open_payment',
        paymentId: item.paymentId,
        message: OPEN_PAYMENT_MESSAGE,
      };
    }

    if (status === 'cancelled') {
      if (mayDeletePending(checked.data)) {
        forgetPendingPayment(item.paymentId);
      }
      continue;
    }

    if (status === 'awaiting_approval') {
      try {
        const cancelled = await cancelUnpaidPayment(item.paymentId, sessionToken);
        if (cancelled.http === 503) {
          return {
            allowed: false,
            reason: 'verification_failed',
            paymentId: item.paymentId,
            message: cancelled.data?.error || 'Checkout is currently disabled. Paid features stay locked.',
          };
        }
        if (cancelled.http === 403 || cancelled.data?.payerMatches === false) {
          excludeActiveUserFromPending(item.paymentId);
          continue;
        }
        if (
          cancelled.http === 200 &&
          cancelled.data?.cancelled === true &&
          cancelled.data?.clear === true &&
          cancelled.data?.payerMatches === true
        ) {
          forgetPendingPayment(item.paymentId);
          continue;
        }
        if (cancelled.http === 409 && cancelled.data?.status === 'completed') {
          unarchivePendingPayment(item.paymentId, 'awaiting_restore');
          const restored = await restorePurchases(sessionToken, item.paymentId);
          if (restored.restored) {
            return {
              allowed: false,
              reason: 'already_completed',
              restored: true,
              sku: restored.sku,
              token: restored.token,
              paymentId: item.paymentId,
              message:
                'Your earlier Pi payment (' +
                item.paymentId +
                ') already completed and your pass has been restored. You do not need to pay again.',
            };
          }
          savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
          return {
            allowed: false,
            reason: 'already_completed',
            restored: false,
            paymentId: item.paymentId,
            message:
              'Your earlier Pi payment (' +
              item.paymentId +
              ') was completed. Use Restore purchase on the Passes page instead of paying again.',
          };
        }
        if (cancelled.http === 409 && cancelled.data?.status === 'open') {
          unarchivePendingPayment(item.paymentId, 'open');
          savePaymentNotice(OPEN_PAYMENT_MESSAGE);
          return {
            allowed: false,
            reason: 'open_payment',
            paymentId: item.paymentId,
            message: OPEN_PAYMENT_MESSAGE,
          };
        }
      } catch {
        // Fall through to warning the user clearly below.
      }
      warnings.push({
        paymentId: item.paymentId,
        detail:
          'Earlier unpaid payment ' +
          item.paymentId +
          ' is still awaiting approval and could not be canceled automatically.',
      });
      continue;
    }

    if (status === 'nonexistent') {
      warnings.push({
        paymentId: item.paymentId,
        detail: 'Earlier archived payment ' + item.paymentId + ' is not found on Pi right now.',
      });
      continue;
    }

    markStatusUnknown(item.paymentId, true);
    return {
      allowed: false,
      reason: 'verification_failed',
      paymentId: item.paymentId,
      message:
        'Could not confirm the status of earlier archived payment ' +
        item.paymentId +
        '. Pay is paused so you are not charged twice.',
    };
  }

  if (warnings.length > 0) {
    // An earlier payment that is still awaiting approval, or that Pi cannot find, is not resolved.
    // Never offer to start a new payment while it is unresolved.
    return {
      allowed: false,
      needsConfirmation: false,
      reason: 'archived_unpaid_warning',
      paymentId: warnings[0].paymentId,
      message:
        warnings.map((w) => w.detail).join(' ') +
        ' Pay stays off until that earlier payment is confirmed canceled or completed. If it completes later, restore it on the Passes page.',
    };
  }

  return { allowed: true };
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

const RESERVATION_KEY = 'potcheck.checkoutReservation';

export function rememberCheckoutReservation(reservationId: string): void {
  try {
    sessionStorage.setItem(RESERVATION_KEY, reservationId);
  } catch {
    // Approval still sends the reservation stored in payment metadata.
  }
}

export function readCheckoutReservation(): string {
  try {
    return sessionStorage.getItem(RESERVATION_KEY) || '';
  } catch {
    return '';
  }
}

/**
 * Ask the server to reserve the single checkout slot for this Pi account before Pi.createPayment.
 * Fails closed on any error. Saved payment IDs are sent so the server can adopt unresolved earlier payments.
 */
export async function reserveCheckout(
  sessionToken: string,
  sku: string
): Promise<{ reserved: boolean; reservationId?: string; message?: string }> {
  try {
    const res = await fetch('/api/pegpay/reserve', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + sessionToken,
      },
      body: JSON.stringify({ sku, priorPaymentIds: pendingPaymentIds() }),
    });
    const data = (await res.json().catch(() => null)) as { reserved?: boolean; reservationId?: string; error?: string } | null;
    if (!res.ok || !data || data.reserved !== true || typeof data.reservationId !== 'string' || !data.reservationId) {
      return {
        reserved: false,
        message: (data && data.error) || 'Could not reserve checkout. Pay stays off so you are not charged twice.',
      };
    }
    rememberCheckoutReservation(data.reservationId);
    return { reserved: true, reservationId: data.reservationId };
  } catch {
    return { reserved: false, message: 'Could not reserve checkout. Pay stays off so you are not charged twice.' };
  }
}

/** Release a reservation only when Pi Wallet never produced a payment ID. */
export async function releaseCheckoutReservation(sessionToken: string, reservationId: string): Promise<void> {
  if (!sessionToken || !reservationId) return;
  try {
    await fetch('/api/pegpay/release-reservation', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + sessionToken,
      },
      body: JSON.stringify({ reservationId }),
    });
  } catch {
    // Leave the reservation in place; the server keeps blocking a second checkout.
  }
}
