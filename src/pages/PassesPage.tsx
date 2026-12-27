import { useEffect, useState } from 'react';
import { PEGPAY_PRODUCTS, fetchPegPayQuote, type PegPaySku } from '../utils/pegpay';
import {
  hasRestorablePayment,
  isPayBlockedByPendingPayment,
  loadPaymentNotice,
  restorePurchases,
} from '../utils/piSdk';

export function PassesPage({
  unlocked,
  onCheckout,
  sessionToken,
  signedIn,
  onRestored,
}: {
  unlocked: PegPaySku[];
  onCheckout: (sku: PegPaySku) => void;
  sessionToken: string | null;
  signedIn: boolean;
  onRestored: () => void;
}) {
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [payBlocked, setPayBlocked] = useState(() => isPayBlockedByPendingPayment());
  const [restorable, setRestorable] = useState(() => hasRestorablePayment());
  const [notice, setNotice] = useState<string | null>(() => loadPaymentNotice());
  const [restoring, setRestoring] = useState(false);

  function refreshPaymentState() {
    setPayBlocked(isPayBlockedByPendingPayment());
    setRestorable(hasRestorablePayment());
    setNotice(loadPaymentNotice());
  }

  async function handleRestore() {
    setRestoring(true);
    try {
      const result = await restorePurchases(sessionToken);
      if (result.restored) onRestored();
      refreshPaymentState();
      setNotice(result.message);
    } finally {
      setRestoring(false);
    }
  }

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

      {(notice || payBlocked || restorable) && (
        <section className="rounded-3xl border border-[#E7C7B4] bg-[#FFF8F4] p-4" aria-live="polite">
          <p className="text-sm leading-relaxed text-[#8A3E22]" role="status">
            {notice || 'A Pi payment is waiting. Pay stays off until it is finished, canceled, or restored.'}
          </p>
          {signedIn && (
            <button
              type="button"
              onClick={handleRestore}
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
              disabled={owned || payBlocked}
              onClick={() => {
                if (isPayBlockedByPendingPayment()) {
                  refreshPaymentState();
                  return;
                }
                onCheckout(product.sku);
              }}
              className="mt-3 inline-flex min-h-[48px] w-full items-center justify-center rounded-2xl bg-[#1F4D3A] text-sm font-extrabold text-white disabled:opacity-60"
            >
              {owned ? 'Unlocked' : payBlocked ? 'Pay unavailable while a Pi payment is open' : `Pay ${prices[product.sku] ?? ''} with Pi`.replace('  ', ' ')}
            </button>
          </article>
        );
      })}

      <p className="text-center text-xs text-[#4E6356]">Powered by PegPay · Non-custodial · One-time, no auto-renew</p>
    </div>
  );
}
