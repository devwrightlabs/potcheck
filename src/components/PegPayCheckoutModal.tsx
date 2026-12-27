import { useEffect, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import {
  PEGPAY_PRODUCTS,
  fetchSignedPegPayQuote,
  isQuoteExpired,
  verifyPaymentForUnlock,
  type PegPayQuote,
  type PegPaySku,
} from '../utils/pegpay';
import {
  OPEN_PAYMENT_MESSAGE,
  RESTORE_AVAILABLE_MESSAGE,
  forgetPendingPayment,
  initPiSdk,
  fetchCheckoutEnabled,
  isPayBlockedByPendingPayment,
  prepareForNewPayment,
  reserveCheckout,
  reconcileCurrentPendingPayments,
  reconcilePendingPayment,
  rememberPendingPayment,
  savePaymentNotice,
  setActivePaymentUser,
  type PiUser,
} from '../utils/piSdk';

interface Props {
  sku: PegPaySku | null;
  user: PiUser | null;
  sessionToken: string | null;
  onClose: () => void;
  onVerified: (result: { sku: PegPaySku; token: string; piPaid: string }) => void;
}

type PiPaymentApi = {
  createPayment?: (
    data: { amount: number; memo: string; metadata: Record<string, unknown> },
    callbacks: {
      onReadyForServerApproval: (paymentId: string) => void;
      onReadyForServerCompletion: (paymentId: string, txid: string) => void;
      onCancel: (paymentId: string) => void;
      onError: (error: Error) => void;
    }
  ) => void;
};

export function PegPayCheckoutModal({ sku, user, sessionToken, onClose, onVerified }: Props) {
  const product = PEGPAY_PRODUCTS.find((p) => p.sku === sku) ?? null;
  const [quote, setQuote] = useState<PegPayQuote | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [status, setStatus] = useState<'idle' | 'checking' | 'paying' | 'error'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [archivedWarning, setArchivedWarning] = useState<string | null>(null);
  const [blockedByPending, setBlockedByPending] = useState(false);
  const [checkoutEnabled, setCheckoutEnabled] = useState(false);

  useEffect(() => {
    if (!sku) return;
    setStatus('idle');
    setMessage(null);
    setArchivedWarning(null);
    setQuote(null);
    setActivePaymentUser(user?.uid ?? null);
    setBlockedByPending(isPayBlockedByPendingPayment());
    setCheckoutEnabled(false);
    void fetchCheckoutEnabled().then((enabled) => setCheckoutEnabled(enabled));
    if (!user || !sessionToken) {
      setStatus('error');
      setMessage('Sign in with Pi first so your pass is bound to your Pi account.');
      return;
    }
    let cancelled = false;
    fetchSignedPegPayQuote(sku, sessionToken).then((res) => {
      if (cancelled) return;
      if (res.quote && res.quote.quoteToken) {
        setQuote(res.quote);
      } else {
        setStatus('error');
        setMessage(res.error || 'Signed checkout quote is unavailable. Paid features stay locked.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [sku, user, sessionToken]);

  useEffect(() => {
    if (!sku) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [sku]);

  if (!sku || !product) return null;

  const expired = quote ? isQuoteExpired(quote, nowMs) : false;
  const secondsLeft = quote ? Math.max(0, Math.ceil((quote.expiresAtMs - nowMs) / 1000)) : 0;

  async function postAuthedJson(path: string, body: unknown, token: string) {
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return res.ok;
  }

  function handleRefreshQuote() {
    if (!sku || !sessionToken) return;
    setStatus('idle');
    setMessage(null);
    void fetchSignedPegPayQuote(sku, sessionToken).then((res) => {
      if (res.quote && res.quote.quoteToken) {
        setQuote(res.quote);
      } else {
        setStatus('error');
        setMessage(res.error || 'Signed checkout quote is unavailable. Paid features stay locked.');
      }
    });
  }

  async function handlePay(allowUnpaidArchivedConfirmation = false) {
    if (!checkoutEnabled) {
      setStatus('error');
      setMessage('Checkout is unavailable while paid unlocks are disabled. Paid features stay locked.');
      return;
    }
    if (isPayBlockedByPendingPayment()) {
      setBlockedByPending(true);
      setStatus('error');
      setMessage(OPEN_PAYMENT_MESSAGE);
      return;
    }
    if (!sku || !quote || !quote.quoteToken || !sessionToken || expired || status === 'paying' || status === 'checking') return;
    const Pi = (window as unknown as { Pi?: PiPaymentApi }).Pi;
    if (!Pi || typeof Pi.createPayment !== 'function') {
      setStatus('error');
      setMessage('Open PotCheck in Pi Browser to pay with Pi. Paid features stay locked until a payment is verified.');
      return;
    }
    setStatus('checking');
    setMessage(null);
    setArchivedWarning(null);
    const check = await prepareForNewPayment(sessionToken, { allowUnpaidArchivedConfirmation });
    if (!check.allowed) {
      setBlockedByPending(isPayBlockedByPendingPayment());
      if (check.restored && check.sku && check.token) {
        setStatus('idle');
        onVerified({ sku: check.sku as PegPaySku, token: check.token, piPaid: quote.piFormatted });
        return;
      }
      if (check.needsConfirmation) {
        setStatus('idle');
        setArchivedWarning(check.message || 'An earlier archived payment could not be canceled automatically.');
        return;
      }
      setStatus('error');
      setMessage(check.message || OPEN_PAYMENT_MESSAGE);
      return;
    }
    const reservation = await reserveCheckout(sessionToken, sku);
    if (!reservation.reserved || !reservation.reservationId) {
      setBlockedByPending(true);
      setStatus('error');
      setMessage(reservation.message || 'Could not reserve checkout. Pay stays off so you are not charged twice.');
      return;
    }
    const reservationId = reservation.reservationId;
    initPiSdk();
    setStatus('paying');
    setMessage(null);
    const currentSku = sku;
    const currentQuote = quote;
    const currentSession = sessionToken;
    try {
      Pi.createPayment(
        {
          amount: currentQuote.piAmount,
          memo: `PotCheck: ${product?.name ?? 'Pass'}`,
          metadata: {
            app: 'potcheck',
            sku: currentSku,
            quoteId: currentQuote.quoteId,
            quoteToken: currentQuote.quoteToken,
            reservationId,
          },
        },
        {
          onReadyForServerApproval: (paymentId) => {
            rememberPendingPayment({ paymentId, txid: '', sku: currentSku, state: 'open' });
            void (async () => {
              try {
                const res = await fetch('/api/pegpay/approve', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: 'Bearer ' + currentSession,
                  },
                  body: JSON.stringify({ paymentId, reservationId }),
                });
                const data = (await res.json().catch(() => null)) as { approved?: boolean; error?: string } | null;
                if (!res.ok || data?.approved !== true) {
                  // Keep the pending record unless the server confirms the payment was canceled.
                  await reconcilePendingPayment(paymentId, currentSession);
                  setBlockedByPending(isPayBlockedByPendingPayment());
                  setStatus('error');
                  setMessage(
                    (data?.error || 'Payment approval failed. Paid features stay locked.') +
                      ' Payment ID: ' +
                      paymentId +
                      '. If this payment was canceled, use Restore purchase on the Passes page to clear it.'
                  );
                }
              } catch {
                await reconcilePendingPayment(paymentId, currentSession);
                setBlockedByPending(isPayBlockedByPendingPayment());
                setStatus('error');
                setMessage('Payment approval failed. Paid features stay locked. Payment ID: ' + paymentId);
              }
            })();
          },
          onReadyForServerCompletion: (paymentId, txid) => {
            // Record before completion so a failed unlock can be restored without paying again.
            rememberPendingPayment({ paymentId, txid, sku: currentSku, state: 'awaiting_restore' });
            void (async () => {
              await postAuthedJson('/api/pegpay/complete', { paymentId, txid }, currentSession);
              const result = await verifyPaymentForUnlock({
                paymentId,
                txid,
                sku: currentSku,
                sessionToken: currentSession,
              });
              if (result.verified && result.token && result.sku) {
                forgetPendingPayment(paymentId);
                savePaymentNotice(null);
                onVerified({ sku: result.sku, token: result.token, piPaid: currentQuote.piFormatted });
                return;
              }
              savePaymentNotice(RESTORE_AVAILABLE_MESSAGE);
              setBlockedByPending(true);
              setStatus('error');
              setMessage(
                (result.reason || 'Payment was not verified. Paid features stay locked.') +
                  ' Use Restore purchase on the Passes page. You will not need to pay again.'
              );
            })();
          },
          onCancel: (paymentId) => {
            void (async () => {
              if (paymentId) await reconcilePendingPayment(paymentId, currentSession);
              setBlockedByPending(isPayBlockedByPendingPayment());
              setStatus('error');
              setMessage(
                isPayBlockedByPendingPayment()
                  ? 'Payment canceled in Pi Wallet, but the server has not confirmed it yet. Pay stays off until Restore purchase confirms the cancellation.'
                  : 'Payment canceled. Paid features stay locked.'
              );
            })();
          },
          onError: (err) => {
            void (async () => {
              await reconcileCurrentPendingPayments(currentSession);
              setBlockedByPending(isPayBlockedByPendingPayment());
              setStatus('error');
              setMessage(err?.message || 'Pi Wallet could not complete the payment. Paid features stay locked.');
            })();
          },
        }
      );
    } catch {
      setStatus('error');
      setMessage('Pi Wallet could not start checkout. Paid features stay locked.');
    }
  }

  return (
    <div className="no-print fixed inset-0 z-50 flex items-end justify-center bg-[#1C2B22]/55 p-3 sm:items-center" role="dialog" aria-modal="true" aria-labelledby="pegpay-modal-title">
      <div className="w-full max-w-[406px] rounded-3xl border border-[#D5E0D2] bg-[#F4F7F1] p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#1F4D3A]/10 px-2.5 py-1 text-xs font-bold text-[#1F4D3A]">
              Powered by PegPay
            </span>
            <h2 id="pegpay-modal-title" className="mt-2 text-xl font-bold">{product.name}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close checkout" className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[#D5E0D2] bg-white">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 rounded-2xl border border-[#D5E0D2] bg-white p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-[#4E6356]">
            <span>One-time Pi total</span>
            <span>{quote ? (expired ? 'Quote expired' : `Rate locked ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`) : sessionToken ? 'Loading quote' : 'Sign in required'}</span>
          </div>
          <p className="mt-2 text-3xl font-bold">{quote ? quote.piFormatted : '…'}</p>
          <p className="mt-2 text-xs leading-relaxed text-[#4E6356]">
            Non-custodial Pi payment through the public PegPay checkout. Nothing unlocks until the payment is verified.
          </p>
          {expired && sku && sessionToken && (
            <button
              type="button"
              onClick={handleRefreshQuote}
              className="mt-3 inline-flex min-h-[44px] items-center rounded-xl bg-[#1F4D3A] px-4 text-xs font-bold text-white"
            >
              Refresh quote
            </button>
          )}
        </div>

        {archivedWarning && (
          <div className="mt-3 rounded-2xl border border-[#E7C7B4] bg-[#FFF8F4] px-3 py-3 text-sm text-[#8A3E22]" role="alert">
            <p>{archivedWarning}</p>
          </div>
        )}

        {message && (
          <p className="mt-3 rounded-2xl border border-[#E7C7B4] bg-[#FFF8F4] px-3 py-3 text-sm text-[#8A3E22]" role="alert">
            {message}
          </p>
        )}

        <button
          type="button"
          disabled={!checkoutEnabled || !quote || !quote.quoteToken || !sessionToken || expired || status === 'paying' || status === 'checking' || blockedByPending}
          onClick={() => void handlePay(false)}
          className="mt-4 inline-flex min-h-[50px] w-full items-center justify-center gap-2 rounded-2xl bg-[#1F4D3A] px-5 text-sm font-extrabold text-white disabled:opacity-50"
        >
          <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          {!checkoutEnabled
            ? 'Checkout unavailable'
            : status === 'checking'
              ? 'Checking earlier payments…'
              : status === 'paying'
                ? 'Waiting for verified payment…'
                : quote
                  ? `Pay ${quote.piFormatted} with Pi`
                  : sessionToken
                    ? 'Loading quote'
                    : 'Sign in with Pi first'}
        </button>
        <p className="mt-2.5 text-center text-xs text-[#4E6356]">Powered by PegPay</p>
      </div>
    </div>
  );
}
