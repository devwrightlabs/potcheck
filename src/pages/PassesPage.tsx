import { useEffect, useState } from 'react';
import { PEGPAY_PRODUCTS, fetchPegPayQuote, type PegPaySku } from '../utils/pegpay';
import {
  hasRestorablePayment,
  isPayBlockedByPendingPayment,
  loadPaymentNotice,
  archivePendingPayment,
  fetchCheckoutEnabled,
  pendingPaymentRecords,
  pendingStorageFailed,
  restorePurchases,
  setActivePaymentUser,
} from '../utils/piSdk';

export function PassesPage({
  unlocked,
  onCheckout,
  sessionToken,
  signedIn,
  userId,
  onRestored,
}: {
  unlocked: PegPaySku[];
  onCheckout: (sku: PegPaySku) => void;
  sessionToken: string | null;
  signedIn: boolean;
  userId: string | null;
  onRestored: () => void;
}) {
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [payBlocked, setPayBlocked] = useState(() => isPayBlockedByPendingPayment());
  const [restorable, setRestorable] = useState(() => hasRestorablePayment());
  const [notice, setNotice] = useState<string | null>(() => loadPaymentNotice());
  const [restoring, setRestoring] = useState(false);
  const [manualId, setManualId] = useState('');
  const [pendingRecords, setPendingRecords] = useState(() => pendingPaymentRecords());
  const [checkoutEnabled, setCheckoutEnabled] = useState(false);
  const [storageIssue, setStorageIssue] = useState(() => pendingStorageFailed());
  const [copiedId, setCopiedId] = useState<string | null>(null);

  function refreshPaymentState() {
    setPayBlocked(isPayBlockedByPendingPayment());
    setRestorable(hasRestorablePayment());
    setNotice(loadPaymentNotice());
    setPendingRecords(pendingPaymentRecords());
    setStorageIssue(pendingStorageFailed());
  }

  async function handleRestore(paymentId?: string) {
    setRestoring(true);
    try {
      const result = await restorePurchases(sessionToken, paymentId);
      if (result.restored) onRestored();
      refreshPaymentState();
      setNotice(result.message);
    } finally {
      setRestoring(false);
    }
  }

  async function copyPaymentId(paymentId: string) {
    try {
      await navigator.clipboard.writeText(paymentId);
      setCopiedId(paymentId);
    } catch {
      setCopiedId(null);
    }
  }

  useEffect(() => {
    setActivePaymentUser(userId);
    refreshPaymentState();
  }, [userId]);

  useEffect(() => {
    let cancelled = false;
    void fetchCheckoutEnabled().then((enabled) => {
      if (!cancelled) setCheckoutEnabled(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all(PEGPAY_PRODUCTS.map(async (p) => [p.sku, (await fetchPegPayQuote(p.sku)).piFormatted] as const)).then((rows) => {
      if (!cancelled) setPrices(Object.fromEntries(rows));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const home = unlocked.includes('home_shelf_pass') || unlocked.includes('sitter_season_pack');
  const season = unlocked.includes('sitter_season_pack');

  return (
    <div className="space-y-4">
      <section>
        <p className="text-xs font-bold uppercase tracking-wider text-[#1F4D3A]">One-time passes</p>
        <h1 className="mt-1 text-2xl font-bold">Keep the shelf without a subscription.</h1>
        <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">
          Free covers up to 8 plants, the Today list, 1 sitter link, and a single-shelf care sheet. Paid passes unlock only after a verified Pi payment.
        </p>
      </section>

      <section className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-lg font-bold">Restore a Pi payment</h2>
        <p className="mt-1 text-sm leading-relaxed text-[#4E6356]">
          Enter the Pi payment ID if this device lost it, or if you paid on another device. The server checks the payment with Pi and unlocks only the original payer.
        </p>
        <label className="mt-3 block text-xs font-bold text-[#1F4D3A]" htmlFor="manual-payment-id">
          Pi payment ID
        </label>
        <input
          id="manual-payment-id"
          value={manualId}
          onChange={(event) => setManualId(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          className="mt-1 min-h-[48px] w-full rounded-2xl border border-[#D5E0D2] bg-[#F4F7F1] px-3 text-sm"
        />
        <button
          type="button"
          disabled={restoring || !signedIn || !manualId.trim()}
          onClick={() => void handleRestore(manualId)}
          className="mt-3 inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl border border-[#1F4D3A] bg-white text-sm font-extrabold text-[#1F4D3A] disabled:opacity-60"
        >
          {restoring ? 'Restoring…' : 'Restore this payment ID'}
        </button>
        {!signedIn && <p className="mt-2 text-xs text-[#4E6356]">Sign in with Pi to restore a purchase.</p>}
      </section>

      {(notice || payBlocked || restorable || pendingRecords.length > 0 || storageIssue) && (
        <section className="rounded-3xl border border-[#E7C7B4] bg-[#FFF8F4] p-4" aria-live="polite">
          <p className="text-sm leading-relaxed text-[#8A3E22]" role="status">
            {notice || 'A Pi payment is waiting. Pay stays off until it is finished, canceled, or restored.'}
          </p>
          {storageIssue && (
            <p className="mt-2 text-sm leading-relaxed text-[#8A3E22]">
              This browser could not save the payment ID. Copy it now so you can restore the purchase later.
            </p>
          )}
          {pendingRecords.map((record) => {
            const paymentId = record.paymentId;
            return (
            <div key={paymentId} className="mt-3 rounded-2xl border border-[#E7C7B4] bg-white p-3">
              <p className="text-xs font-bold text-[#1F4D3A]">Payment ID</p>
              <input
                readOnly
                value={paymentId}
                aria-label="Copyable Pi payment ID"
                onFocus={(event) => event.currentTarget.select()}
                className="mt-1 min-h-[44px] w-full rounded-xl border border-[#D5E0D2] bg-[#F4F7F1] px-3 text-sm"
              />
              <button
                type="button"
                onClick={() => void copyPaymentId(paymentId)}
                className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#1F4D3A] bg-white text-sm font-extrabold text-[#1F4D3A]"
              >
                {copiedId === paymentId ? 'Copied' : 'Copy payment ID'}
              </button>
              {record.archived && (
                <p className="mt-2 text-xs leading-relaxed text-[#4E6356]">
                  Archived. This payment ID stays here so you can restore it later.
                </p>
              )}
              {!record.uid && (
                <p className="mt-2 text-xs leading-relaxed text-[#4E6356]">
                  This saved payment is not assigned to an account until the server confirms who paid.
                </p>
              )}
              {!record.archived && record.statusUnknown && (
                <button
                  type="button"
                  onClick={() => {
                    archivePendingPayment(paymentId);
                    refreshPaymentState();
                  }}
                  className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[#C4653A] bg-white text-sm font-extrabold text-[#C4653A]"
                >
                  Archive this payment and retry
                </button>
              )}
            </div>
            );
          })}
          {signedIn && (
            <button
              type="button"
              onClick={() => void handleRestore()}
              disabled={restoring}
              className="mt-3 inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl border border-[#1F4D3A] bg-white text-sm font-extrabold text-[#1F4D3A] disabled:opacity-60"
            >
              {restoring ? 'Restoring…' : 'Restore purchase'}
            </button>
          )}
        </section>
      )}

      <article className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
        <h2 className="text-lg font-bold">Free shelf</h2>
        <p className="mt-1 text-sm font-bold text-[#1F4D3A]">0.00 PI</p>
        <p className="mt-2 text-sm text-[#4E6356]">Up to 8 plants, Today list, 1 sitter link, single-shelf PDF.</p>
      </article>

      {PEGPAY_PRODUCTS.map((product) => {
        const owned = product.sku === 'home_shelf_pass' ? home : season;
        return (
          <article key={product.sku} className="rounded-3xl border border-[#D5E0D2] bg-white p-4">
            <p className="text-xs font-bold uppercase tracking-wider text-[#C4653A]">{product.badge}</p>
            <h2 className="mt-1 text-lg font-bold">{product.name}</h2>
            <p className="mt-1 text-2xl font-bold">{prices[product.sku] ?? 'Loading PI quote'}</p>
            <p className="mt-2 text-sm leading-relaxed text-[#4E6356]">{product.summary}</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-[#4E6356]">
              {product.highlights.map((h) => (
                <li key={h}>{h}</li>
              ))}
            </ul>
            <button
              type="button"
              disabled={owned || payBlocked || !checkoutEnabled}
              onClick={() => {
                if (!checkoutEnabled) return;
                if (isPayBlockedByPendingPayment()) {
                  refreshPaymentState();
                  return;
                }
                onCheckout(product.sku);
              }}
              className="mt-3 inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] text-sm font-extrabold text-white disabled:opacity-60"
            >
              {owned
                ? 'Unlocked'
                : !checkoutEnabled
                  ? 'Checkout unavailable'
                  : payBlocked
                    ? 'Pay unavailable while a Pi payment is open'
                    : `Pay ${prices[product.sku] ?? ''} with Pi`.replace('  ', ' ')}
            </button>
          </article>
        );
      })}

      {!checkoutEnabled && (
        <p className="text-center text-xs text-[#4E6356]">
          Paid checkout is unavailable because payment verification is not configured. Paid features stay locked.
        </p>
      )}
      <p className="text-center text-xs text-[#4E6356]">Powered by PegPay · Non-custodial · One-time, no auto-renew</p>
    </div>
  );
}
