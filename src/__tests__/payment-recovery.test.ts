import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../pages/_worker.js';
import { createMemoryD1 } from './memory-d1.ts';

type Payment = Record<string, unknown>;
type PiOpts = { incomplete?: () => Payment[]; incompleteFails?: boolean; cancelFails?: boolean };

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

async function withPi(payments: Record<string, Payment>, opts: PiOpts, fn: () => Promise<void>) {
  const orig = globalThis.fetch;
  const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://api.minepi.com/v2/me') {
      const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
      const uid = auth.replace('Bearer ', '') === 'tok-b' ? 'user-b' : 'user-a';
      return jsonRes({ uid, username: uid });
    }
    if (url === 'https://api.minepi.com/v2/payments/incomplete_server_payments') {
      if (opts.incompleteFails) return jsonRes({}, 502);
      const list = opts.incomplete
        ? opts.incomplete()
        : Object.values(payments).filter((p) => {
            const st = (p.status || {}) as Record<string, unknown>;
            const tx = p.transaction as { txid?: string } | null;
            return !(st.cancelled || st.user_cancelled || st.developer_completed || (tx && tx.txid));
          });
      return jsonRes({ incomplete_server_payments: list });
    }
    const cancel = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)\/cancel$/);
    if (cancel) {
      const p = payments[decodeURIComponent(cancel[1])];
      if (!p || opts.cancelFails) return jsonRes({}, p ? 400 : 404);
      p.status = { ...(p.status as Record<string, unknown>), cancelled: true };
      return jsonRes(p);
    }
    const approve = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)\/approve$/);
    if (approve) {
      const p = payments[decodeURIComponent(approve[1])];
      if (!p) return jsonRes({}, 404);
      p.status = { ...(p.status as Record<string, unknown>), developer_approved: true };
      return jsonRes(p);
    }
    const get = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)$/);
    if (get) {
      const p = payments[decodeURIComponent(get[1])];
      return p ? jsonRes(p) : jsonRes({}, 404);
    }
    return jsonRes({ unexpected: url }, 500);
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
  const res = await worker.fetch(new Request('https://potcheck.test' + path, { method: 'POST', headers, body: JSON.stringify(body) }), env);
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: res.status, data };
}

async function sessionFor(env: Record<string, unknown>, token = 'tok-a') {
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
    metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken, ...(reservationId ? { reservationId } : {}) },
    transaction: null,
    status,
    ...extra,
  };
}

const awaiting = { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false };
const done = { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false, user_cancelled: false };
const ELEVEN_MIN = 11 * 60 * 1000;

type Slot = { reservation_id: string; payment_id: string | null; state: string; created_at: number };
function slotOf(db: ReturnType<typeof createMemoryD1>, uid = 'user-a') {
  return db._db.prepare('SELECT reservation_id, payment_id, state, created_at FROM payment_slots WHERE uid = ?').get(uid) as Slot | undefined;
}
function ageSlot(db: ReturnType<typeof createMemoryD1>, ms: number, uid = 'user-a') {
  db._db.prepare('UPDATE payment_slots SET created_at = created_at - ? WHERE uid = ?').run(ms, uid);
}

describe('payment recovery: stuck reservations, restore, and server-side incomplete payments', () => {
  it('keeps a fresh reservation with no payment ID blocked while another tab may be in Pi Wallet', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, { incomplete: () => [] }, async () => {
      const session = await sessionFor(env);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(first.status, 200);
      const second = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(second.status, 409);
      assert.equal(slotOf(db)?.reservation_id, first.data?.reservationId);
      assert.equal(slotOf(db)?.state, 'reserved');
    });
  });

  it('releases an abandoned reservation with no payment ID once Pi confirms no payment is outstanding', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, { incomplete: () => [] }, async () => {
      const session = await sessionFor(env);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(first.status, 200);
      ageSlot(db, ELEVEN_MIN);
      const retry = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(retry.status, 200);
      assert.equal(retry.data?.reserved, true);
      assert.notEqual(retry.data?.reservationId, first.data?.reservationId);
    });
  });

  it('does not release an abandoned reservation when Pi cannot be checked', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, { incompleteFails: true }, async () => {
      const session = await sessionFor(env);
      db._db
        .prepare("INSERT INTO payment_slots (uid, reservation_id, payment_id, sku, state, created_at, updated_at) VALUES ('user-a', 'rid-stuck', NULL, 'home_shelf_pass', 'reserved', ?, ?)")
        .run(Date.now() - ELEVEN_MIN, Date.now() - ELEVEN_MIN);
      const retry = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(retry.status, 409);
      assert.equal(slotOf(db)?.reservation_id, 'rid-stuck');
      assert.equal(slotOf(db)?.state, 'reserved');
    });
  });

  it('adopts the outstanding Pi payment for an abandoned reservation instead of releasing it', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    let outstanding: Payment[] = [];
    await withPi(payments, { incomplete: () => outstanding, cancelFails: true }, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      payments.pay_lost = payment('pay_lost', 'user-a', quote, rid, awaiting);
      outstanding = [payments.pay_lost];
      ageSlot(db, ELEVEN_MIN);
      const retry = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(retry.status, 409);
      assert.equal(retry.data?.blocked, true);
      assert.equal(slotOf(db)?.payment_id, 'pay_lost');
      assert.notEqual(slotOf(db)?.state, 'resolved');
    });
  });

  it('release-reservation releases only after Pi confirms nothing is outstanding', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    let outstanding: Payment[] = [];
    await withPi(payments, { incomplete: () => outstanding }, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      const first = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      payments.pay_open = payment('pay_open', 'user-a', quote, rid, awaiting);
      outstanding = [payments.pay_open];
      const refused = await post('/api/pegpay/release-reservation', env, session, { reservationId: rid });
      assert.equal(refused.status, 200);
      assert.equal(refused.data?.released, false);
      assert.equal(slotOf(db)?.payment_id, 'pay_open');
    });

    const db2 = createMemoryD1();
    const env2 = envWithDb(db2);
    await withPi({}, { incomplete: () => [] }, async () => {
      const session = await sessionFor(env2);
      const first = await post('/api/pegpay/reserve', env2, session, { sku: 'home_shelf_pass' });
      const rid = String(first.data?.reservationId);
      const released = await post('/api/pegpay/release-reservation', env2, session, { reservationId: rid });
      assert.equal(released.status, 200);
      assert.equal(released.data?.released, true);
      const next = await post('/api/pegpay/reserve', env2, session, { sku: 'home_shelf_pass' });
      assert.equal(next.status, 200);
    });
  });

  it('restoring an older payment does not release a newer reservation that has no payment ID yet', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, {}, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      const old = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const oldRid = String(old.data?.reservationId);
      payments.pay_old = payment('pay_old', 'user-a', quote, oldRid, done, { transaction: { txid: 'tx_old', verified: true } });
      const oldApprove = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_old', reservationId: oldRid });
      assert.equal(oldApprove.data?.approved, true);
      const oldVerify = await post('/api/pegpay/verify', env, session, { paymentId: 'pay_old', sku: 'home_shelf_pass' });
      assert.equal(oldVerify.status, 200);
      assert.equal(slotOf(db)?.state, 'resolved');

      const newer = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(newer.status, 200);
      const newRid = String(newer.data?.reservationId);

      const restore = await post('/api/pegpay/restore', env, session, { paymentId: 'pay_old' });
      assert.equal(restore.status, 200);
      assert.equal(restore.data?.verified, true);
      const slot = slotOf(db);
      assert.equal(slot?.reservation_id, newRid);
      assert.equal(slot?.state, 'reserved');
      assert.equal(slot?.payment_id, null);

      payments.pay_new = payment('pay_new', 'user-a', quote, newRid, awaiting);
      const approve = await post('/api/pegpay/approve', env, session, { paymentId: 'pay_new', reservationId: newRid });
      assert.equal(approve.status, 200);
      assert.equal(approve.data?.approved, true);
      assert.equal(slotOf(db)?.payment_id, 'pay_new');
    });
  });

  it('restoring the payment tied to a reservation with no payment ID resolves that reservation', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, {}, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      const r = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      const rid = String(r.data?.reservationId);
      payments.pay_same = payment('pay_same', 'user-a', quote, rid, done, { transaction: { txid: 'tx_same', verified: true } });
      const restore = await post('/api/pegpay/restore', env, session, { paymentId: 'pay_same' });
      assert.equal(restore.status, 200);
      assert.equal(slotOf(db)?.state, 'resolved');
    });
  });

  it('blocks a reservation when Pi has an incomplete payment the device no longer sends', async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, { cancelFails: true }, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      payments.pay_archived = payment('pay_archived', 'user-a', quote, null, awaiting);
      const reserve = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(reserve.status, 409);
      assert.equal(reserve.data?.reserved, false);
      assert.equal(slotOf(db)?.payment_id, 'pay_archived');
    });
  });

  it("does not adopt another Pi account's incomplete payment", async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    const payments: Record<string, Payment> = {};
    await withPi(payments, {}, async () => {
      const session = await sessionFor(env);
      const quote = await quoteFor(env, session);
      payments.pay_other = payment('pay_other', 'user-b', quote, null, awaiting);
      const reserve = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(reserve.status, 200);
    });
  });

  it("fails closed on reserve when Pi's incomplete payments cannot be checked", async () => {
    const db = createMemoryD1();
    const env = envWithDb(db);
    await withPi({}, { incompleteFails: true }, async () => {
      const session = await sessionFor(env);
      const reserve = await post('/api/pegpay/reserve', env, session, { sku: 'home_shelf_pass' });
      assert.equal(reserve.status, 409);
      assert.equal(reserve.data?.reserved, false);
      assert.equal(slotOf(db), undefined);
    });
  });
});
