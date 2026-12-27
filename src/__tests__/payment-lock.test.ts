import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../pages/_worker.js';
import { createMemoryD1 } from './memory-d1.ts';

type Payment = Record<string, unknown>;

function envWithDb(db: unknown) {
  return {
    ASSETS: { fetch: async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }) },
    PEGPAY: {
      fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: db,
  };
}

type PiOpts = {
  cancelFails?: boolean;
  missing?: Set<string>;
  /** Payments Pi lists as incomplete. Defaults to payments that are neither cancelled nor completed. */
  incomplete?: () => Payment[];
  incompleteFails?: boolean;
};

function defaultIncomplete(payments: Record<string, Payment>): Payment[] {
  return Object.values(payments).filter((p) => {
    const st = (p.status || {}) as Record<string, unknown>;
    const tx = p.transaction as { txid?: string } | null;
    return !(st.cancelled || st.user_cancelled || st.developer_completed || (tx && tx.txid));
  });
}

async function withPi(
  payments: Record<string, Payment>,
  opts: PiOpts,
  fn: () => Promise<void>
) {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://api.minepi.com/v2/me') {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
      const token = auth.replace('Bearer ', '');
      const uid = token === 'tok-b' ? 'user-b' : 'user-a';
      return new Response(JSON.stringify({ uid, username: uid }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://api.minepi.com/v2/payments/incomplete_server_payments') {
      if (opts.incompleteFails) return new Response('{}', { status: 502 });
      const list = opts.incomplete ? opts.incomplete() : defaultIncomplete(payments);
      return new Response(JSON.stringify({ incomplete_server_payments: list }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const cancel = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)\/cancel$/);
    if (cancel) {
      const pid = decodeURIComponent(cancel[1]);
      if (opts.cancelFails) return new Response('{}', { status: 400 });
      const payment = payments[pid];
      if (!payment) return new Response('{}', { status: 404 });
      payment.status = { ...(payment.status as Record<string, unknown>), cancelled: true };
      return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const approve = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)\/approve$/);
    if (approve) {
      const pid = decodeURIComponent(approve[1]);
      const payment = payments[pid];
      if (!payment) return new Response('{}', { status: 404 });
      payment.status = { ...(payment.status as Record<string, unknown>), developer_approved: true };
      (payment as { approvedCalls?: number }).approvedCalls = (((payment as { approvedCalls?: number }).approvedCalls) || 0) + 1;
      return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const get = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)$/);
    if (get) {
      const pid = decodeURIComponent(get[1]);
      if (opts.missing?.has(pid) || !payments[pid]) return new Response('{}', { status: 404 });
      return new Response(JSON.stringify(payments[pid]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('unexpected ' + url, { status: 500 });
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

async function post(path: string, env: Record<string, unknown>, session: string | null, body: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (session) headers.authorization = 'Bearer ' + session;
  const res = await worker.fetch(
    new Request('https://potcheck.test' + path, { method: 'POST', headers, body: JSON.stringify(body) }),
    env
  );
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, data };
}

async function sessionFor(env: Record<string, unknown>, token: string) {
  const res = await post('/api/auth/pi', env, null, { accessToken: token });
  return String(res.data?.sessionToken || '');
}

async function quoteFor(env: Record<string, unknown>, session: string) {
  const res = await post('/api/pegpay/quote', env, session, { sku: 'home_shelf_pass' });
  assert.equal(res.status, 200);
  return res.data as { piAmount: number; quoteId: string; quoteToken: string };
}

function payment(id: string, uid: string, quote: { piAmount: number; quoteId: string; quoteToken: string }, reservationId: string | null, status: Record<string, unknown>, extra: Payment = {}): Payment {
  return {
    identifier: id,
    user_uid: uid,
    amount: quote.piAmount,
    created_at: new Date().toISOString(),
    metadata: {
      app: 'potcheck',
      sku: 'home_shelf_pass',
      quoteId: quote.quoteId,
      quoteToken: quote.quoteToken,
      ...(reservationId ? { reservationId } : {}),
    },
    transaction: null,
    status,
    ...extra,
  };
}

const awaiting = { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false };

describe('server lock: one pending payment per user', () => {
  it('blocks a new reservation while an earlier payment is awaiting approval and cannot be cancelled', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, { cancelFails: true }, async () => {
      const session = await sessionFor(env, 'tok-a');
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(first.status, 200);
      const rid = String(first.data?.reservationId);
      payments.pay_wait = payment('pay_wait', 'user-a', quote, rid, awaiting);
      const approved = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_wait', reservationId: rid });
      assert.equal(approved.status, 200);
      assert.equal(approved.data?.approved, true);

      const second = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(second.status, 409);
      assert.equal(second.data?.reserved, false);
      assert.equal(second.data?.blocked, true);
      assert.ok(second.data?.status === 'awaiting_approval' || second.data?.status === 'open');
    });
  });

  it('blocks a new reservation when Pi returns 404 for the earlier payment', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    const missing = new Set<string>();
    await withPi(payments, { missing }, async () => {
      const session = await sessionFor(env, 'tok-a');
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      payments.pay_gone = payment('pay_gone', 'user-a', quote, rid, awaiting);
      const approved = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_gone', reservationId: rid });
      assert.equal(approved.data?.approved, true);
      missing.add('pay_gone');
      const second = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(second.status, 409);
      assert.equal(second.data?.status, 'nonexistent');
    });
  });

  it('allows a new reservation only after the earlier payment is confirmed cancelled', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, {}, async () => {
      const session = await sessionFor(env, 'tok-a');
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      payments.pay_cancel = payment('pay_cancel', 'user-a', quote, rid, awaiting);
      const approved = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_cancel', reservationId: rid });
      assert.equal(approved.data?.approved, true);
      // Still open after approval: a new checkout stays blocked.
      const blocked = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(blocked.status, 409);
      payments.pay_cancel.status = { ...(payments.pay_cancel.status as Record<string, unknown>), cancelled: true, developer_approved: false };
      const second = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(second.status, 200);
      assert.equal(second.data?.reserved, true);
      assert.notEqual(second.data?.reservationId, rid);
    });
  });

  it('lets only one of two concurrent reservations succeed', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, {}, async () => {
      const session = await sessionFor(env, 'tok-a');
      const [a, b] = await Promise.all([
        post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' }),
        post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' }),
      ]);
      const ok = [a, b].filter((r) => r.status === 200 && r.data?.reserved === true);
      const blocked = [a, b].filter((r) => r.status === 409);
      assert.equal(ok.length, 1);
      assert.equal(blocked.length, 1);
    });
  });

  it('approves only one of two concurrent payments for the same user', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, { cancelFails: true }, async () => {
      const session = await sessionFor(env, 'tok-a');
      const quote = await quoteFor(env, session);
      payments.pay_one = payment('pay_one', 'user-a', quote, null, awaiting);
      payments.pay_two = payment('pay_two', 'user-a', quote, null, awaiting);
      const [a, b] = await Promise.all([
        post('/api/pegpay/approve', env, session, { paymentId: 'pay_one' }),
        post('/api/pegpay/approve', env, session, { paymentId: 'pay_two' }),
      ]);
      const approved = [a, b].filter((r) => r.status === 200 && r.data?.approved === true);
      const refused = [a, b].filter((r) => r.data?.approved !== true);
      assert.equal(approved.length, 1);
      assert.equal(refused.length, 1);
      assert.equal(refused[0].status, 409);
      const calls = Number((payments.pay_one as { approvedCalls?: number }).approvedCalls || 0) + Number((payments.pay_two as { approvedCalls?: number }).approvedCalls || 0);
      assert.equal(calls, 1);
    });
  });

  it('records the unlock and resolves the lock atomically when verification succeeds, then allows a later checkout', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, { cancelFails: true }, async () => {
      const session = await sessionFor(env, 'tok-a');
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      payments.pay_done = payment('pay_done', 'user-a', quote, rid, {
        developer_approved: true,
        transaction_verified: true,
        developer_completed: true,
        cancelled: false,
      }, { transaction: { txid: 'tx_done', verified: true } });
      const approved = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_done', reservationId: rid });
      assert.equal(approved.data?.approved, true);
      const verify = await post('/api/pegpay/verify', env, session, { paymentId: 'pay_done', sku: 'home_shelf_pass' });
      assert.equal(verify.status, 200);
      assert.equal(verify.data?.verified, true);
      const unlock = db._db.prepare('SELECT uid, sku FROM payment_unlocks WHERE payment_id = ?').get('pay_done') as { uid: string; sku: string };
      assert.equal(unlock.uid, 'user-a');
      assert.equal(unlock.sku, 'home_shelf_pass');
      const slot = db._db.prepare('SELECT state FROM payment_slots WHERE uid = ?').get('user-a') as { state: string };
      assert.equal(slot.state, 'resolved');
      const next = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(next.status, 200);
    });
  });

  it('fails closed on reserve and approve when checkout is enabled but PAYMENTS_DB is missing', async () => {
    const env = envWithDb(undefined);
    delete (env as { PAYMENTS_DB?: unknown }).PAYMENTS_DB;
    await withPi({}, {}, async () => {
      const session = await sessionFor(env, 'tok-a');
      const reserve = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(reserve.status, 503);
      const approve = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_x' });
      assert.equal(approve.status, 503);
    });
  });

  it('does not block a different Pi account', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, {}, async () => {
      const a = await sessionFor(env, 'tok-a');
      const b = await sessionFor(env, 'tok-b');
      const ra = await post('/api/pegpay/reserve', env, a, { sku: 'home_shelf_pass' });
      const rb = await post('/api/pegpay/reserve', env, b, { sku: 'home_shelf_pass' });
      assert.equal(ra.status, 200);
      assert.equal(rb.status, 200);
    });
  });
});
