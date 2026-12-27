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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Finish an incomplete Pi payment found during sign-in.
 * Uses the signed session. Never unlocks locally unless /api/pegpay/verify returns a verified token.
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
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: 'Bearer ' + sessionToken,
  };
  try {
    if (txid) {
      await fetch('/api/pegpay/complete', {
        method: 'POST',
        headers,
        body: JSON.stringify({ paymentId, txid }),
      });
      if (RECOVERABLE_SKUS.has(sku)) {
        const res = await fetch('/api/pegpay/verify', {
          method: 'POST',
          headers,
          body: JSON.stringify({ paymentId, txid, sku }),
        });
        const data = (await res.json().catch(() => null)) as { verified?: boolean; token?: string } | null;
        if (res.ok && data?.verified === true && typeof data.token === 'string' && data.token) {
          const existingRaw = window.localStorage.getItem('potcheck.entitlement.tokens');
          let existing: string[] = [];
          try {
            const parsed = existingRaw ? (JSON.parse(existingRaw) as unknown) : [];
            if (Array.isArray(parsed)) existing = parsed.filter((item): item is string => typeof item === 'string');
          } catch {
            existing = [];
          }
          if (!existing.includes(data.token)) {
            window.localStorage.setItem('potcheck.entitlement.tokens', JSON.stringify([...existing, data.token]));
          }
        }
      }
      return;
    }
    await fetch('/api/pegpay/approve', {
      method: 'POST',
      headers,
      body: JSON.stringify({ paymentId }),
    });
  } catch {
    // Incomplete-payment recovery failed. Paid features stay locked.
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
