// Public PegPay quote pattern. Prices are USD-pegged internally and displayed in Pi only.
export const REFERENCE_PI_USD = 0.05703;

export type PegPaySku = 'home_shelf_pass' | 'sitter_season_pack';

export interface PegPayProduct {
  sku: PegPaySku;
  name: string;
  badge: string;
  usdCents: number;
  summary: string;
  highlights: string[];
}

export const PEGPAY_PRODUCTS: PegPayProduct[] = [
  {
    sku: 'home_shelf_pass',
    name: 'Home Shelf Pass',
    badge: 'One-time',
    usdCents: 299,
    summary: 'Unlimited plants, full care history, and the full printable care sheet.',
    highlights: [
      'Unlimited plants across every room',
      'Full watering and fertilizing history',
      'Full-shelf printable PDF care sheet',
    ],
  },
  {
    sku: 'sitter_season_pack',
    name: 'Sitter Season Pack',
    badge: 'One-time',
    usdCents: 499,
    summary: 'Everything in Home Shelf Pass, plus unlimited sitter links, a sitter booklet, and trip calendar export.',
    highlights: [
      'Everything in Home Shelf Pass',
      'Unlimited zero-login sitter links',
      'Printable room-by-room sitter booklet',
      'Trip calendar export for the days you are away',
    ],
  },
];

export interface PegPayQuote {
  quoteId: string;
  sku: PegPaySku;
  piAmount: number;
  piFormatted: string;
  ratePiUsd: number;
  expiresAtMs: number;
  rateSource: 'pegpay' | 'reference';
  quoteToken?: string;
}

export function usdCentsToPi(usdCents: number, ratePiUsd = REFERENCE_PI_USD): number {
  if (usdCents <= 0 || ratePiUsd <= 0) return 0;
  return Number(((usdCents / 100) / ratePiUsd).toFixed(2));
}

export function formatPiOnly(usdCents: number, ratePiUsd = REFERENCE_PI_USD): string {
  return `${usdCentsToPi(usdCents, ratePiUsd).toFixed(2)} PI`;
}

export function createPegPayQuote(sku: PegPaySku, ratePiUsd = REFERENCE_PI_USD, nowMs = Date.now()): PegPayQuote {
  const product = PEGPAY_PRODUCTS.find((p) => p.sku === sku);
  if (!product) throw new Error('Unknown pass');
  const piAmount = usdCentsToPi(product.usdCents, ratePiUsd);
  return {
    quoteId: 'PGQ-' + Math.abs((nowMs % 899999) + 100000).toString(36).toUpperCase(),
    sku,
    piAmount,
    piFormatted: `${piAmount.toFixed(2)} PI`,
    ratePiUsd,
    expiresAtMs: nowMs + 5 * 60 * 1000,
    rateSource: 'reference',
  };
}

export function isQuoteExpired(quote: PegPayQuote, nowMs = Date.now()): boolean {
  return nowMs >= quote.expiresAtMs;
}

export async function fetchPegPayQuote(sku: PegPaySku): Promise<PegPayQuote> {
  const local = createPegPayQuote(sku);
  try {
    const res = await fetch(`/api/pegpay/quote?sku=${encodeURIComponent(sku)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return local;
    const data = (await res.json()) as Partial<PegPayQuote>;
    const piAmount = typeof data.piAmount === 'number' ? data.piAmount : Number(data.piAmount);
    if (!Number.isFinite(piAmount) || piAmount <= 0) return local;
    return {
      ...local,
      quoteId: typeof data.quoteId === 'string' && data.quoteId ? data.quoteId : local.quoteId,
      piAmount,
      piFormatted: `${piAmount.toFixed(2)} PI`,
      ratePiUsd: typeof data.ratePiUsd === 'number' && data.ratePiUsd > 0 ? data.ratePiUsd : local.ratePiUsd,
      expiresAtMs:
        typeof data.expiresAtMs === 'number' && data.expiresAtMs > Date.now()
          ? data.expiresAtMs
          : local.expiresAtMs,
      rateSource: data.rateSource === 'pegpay' ? 'pegpay' : 'reference',
      quoteToken: typeof data.quoteToken === 'string' && data.quoteToken ? data.quoteToken : undefined,
    };
  } catch {
    return local;
  }
}

export async function fetchSignedPegPayQuote(
  sku: PegPaySku,
  sessionToken: string
): Promise<{ quote: PegPayQuote | null; error?: string }> {
  if (!sessionToken) {
    return { quote: null, error: 'Sign in with Pi before starting checkout.' };
  }
  try {
    const res = await fetch('/api/pegpay/quote', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ sku }),
      signal: AbortSignal.timeout(4500),
    });
    const data = (await res.json().catch(() => null)) as (Partial<PegPayQuote> & { error?: string }) | null;
    if (!res.ok || !data || typeof data.quoteToken !== 'string' || !data.quoteToken) {
      return {
        quote: null,
        error: data?.error || 'Signed checkout quote is unavailable. Paid features stay locked.',
      };
    }
    const piAmount = typeof data.piAmount === 'number' ? data.piAmount : Number(data.piAmount);
    if (!Number.isFinite(piAmount) || piAmount <= 0 || typeof data.quoteId !== 'string') {
      return { quote: null, error: 'Signed checkout quote was invalid.' };
    }
    return {
      quote: {
        quoteId: data.quoteId,
        sku,
        piAmount,
        piFormatted: `${piAmount.toFixed(2)} PI`,
        ratePiUsd: typeof data.ratePiUsd === 'number' && data.ratePiUsd > 0 ? data.ratePiUsd : REFERENCE_PI_USD,
        expiresAtMs:
          typeof data.expiresAtMs === 'number' && data.expiresAtMs > Date.now()
            ? data.expiresAtMs
            : Date.now() + 5 * 60 * 1000,
        rateSource: data.rateSource === 'pegpay' ? 'pegpay' : 'reference',
        quoteToken: data.quoteToken,
      },
    };
  } catch {
    return { quote: null, error: 'Could not reach PegPay quote service. Paid features stay locked.' };
  }
}

export interface VerifiedUnlock {
  verified: boolean;
  sku?: PegPaySku;
  token?: string;
  exp?: number;
  reason?: string;
}

/** Ask the worker to verify a Pi payment against its signed quote. Anything other than verified:true stays locked. */
export async function verifyPaymentForUnlock(input: {
  paymentId: string;
  txid?: string;
  sku: PegPaySku;
  sessionToken: string;
}): Promise<VerifiedUnlock> {
  if (!input.sessionToken) {
    return { verified: false, reason: 'Sign in with Pi to verify your payment. Paid features stay locked.' };
  }
  try {
    const res = await fetch('/api/pegpay/verify', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${input.sessionToken}`,
      },
      body: JSON.stringify({ paymentId: input.paymentId, txid: input.txid, sku: input.sku }),
    });
    const data = (await res.json().catch(() => null)) as VerifiedUnlock | null;
    if (!res.ok || !data || data.verified !== true || !data.token || data.sku !== input.sku) {
      return { verified: false, reason: data?.reason || 'Payment was not verified. Paid features stay locked.' };
    }
    return { verified: true, sku: data.sku, token: data.token, exp: data.exp };
  } catch {
    return { verified: false, reason: 'Payment verification is unavailable. Paid features stay locked.' };
  }
}

export async function checkEntitlementTokens(tokens: string[], sessionToken: string | null): Promise<PegPaySku[]> {
  if (!sessionToken || tokens.length === 0) return [];
  try {
    const res = await fetch('/api/pegpay/entitlement', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({ tokens }),
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { skus?: unknown } | null;
    if (!data || !Array.isArray(data.skus)) return [];
    return data.skus.filter((s): s is PegPaySku => s === 'home_shelf_pass' || s === 'sitter_season_pack');
  } catch {
    return [];
  }
}

export function hasHomeShelf(skus: PegPaySku[]): boolean {
  return skus.includes('home_shelf_pass') || skus.includes('sitter_season_pack');
}

export function hasSitterSeason(skus: PegPaySku[]): boolean {
  return skus.includes('sitter_season_pack');
}
