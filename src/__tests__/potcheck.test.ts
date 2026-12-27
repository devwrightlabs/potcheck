import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  addPlant,
  applyCareReport,
  buildIcs,
  emptyShelf,
  formatDay,
  isFertilizeDue,
  isWaterDue,
  logCare,
  planTripCoverage,
  plantsDueTwice,
  previewCareReport,
  sanitizeShelfState,
  snoozeCare,
  undoWaterAll,
  waterAllDue,
  waterDueDate,
  fertilizeDueDate,
} from '../utils/care.ts';
import {
  decodeCareReport,
  decodeSitterPayload,
  encodeCareReport,
  encodeSitterPayload,
  parseCareTimestamp,
  plantsToSitterCards,
} from '../utils/shareLinks.ts';
import { createPegPayQuote, formatPiOnly, hasHomeShelf, hasSitterSeason, PEGPAY_PRODUCTS } from '../utils/pegpay.ts';
import { getPiInitConfig, isPiSandbox } from '../utils/piSdk.ts';
import worker from '../../pages/_worker.js';
import { createMemoryD1 } from './memory-d1.ts';

const today = '2026-12-27';
const TEST_NOW_MS = Date.parse('2026-12-27T12:00:00.000Z');

function shelfWithTwoDue() {
  let state = emptyShelf();
  state = addPlant(state, { name: 'Pothos', room: 'Kitchen', waterEveryDays: 7, fertilizeEveryDays: 30 });
  state = addPlant(state, { name: 'Fern', room: 'Kitchen', waterEveryDays: 3, fertilizeEveryDays: 21 });
  state = {
    ...state,
    plants: state.plants.map((p, i) => ({
      ...p,
      lastWateredAt: i === 0 ? '2026-12-18T09:00:00.000Z' : '2026-12-26T09:00:00.000Z',
      lastFertilizedAt: i === 0 ? '2026-11-20T09:00:00.000Z' : '2026-12-20T09:00:00.000Z',
    })),
  };
  return state;
}

describe('care schedule', () => {
  it('keeps watering and fertilizing due dates separate', () => {
    const state = shelfWithTwoDue();
    const pothos = state.plants[0];
    assert.equal(waterDueDate(pothos, today), '2026-12-25');
    assert.equal(fertilizeDueDate(pothos, today), '2026-12-20');
    assert.equal(isWaterDue(pothos, today), true);
    assert.equal(isFertilizeDue(pothos, today), true);
    const watered = logCare(state, pothos.id, 'water', '@owner', new Date('2026-12-27T10:00:00'));
    const after = watered.plants[0];
    assert.equal(after.lastWateredAt?.slice(0, 10), '2026-12-27');
    assert.equal(after.lastFertilizedAt?.slice(0, 10), '2026-11-20');
    assert.equal(watered.events[0].kind, 'water');
  });

  it('snoozes watering by 2 days without marking it watered', () => {
    const state = shelfWithTwoDue();
    const id = state.plants[0].id;
    const snoozed = snoozeCare(state, id, 'water', '@owner', new Date('2026-12-27T10:00:00'));
    assert.equal(snoozed.plants[0].waterSnoozeUntil, '2026-12-29');
    assert.equal(snoozed.plants[0].lastWateredAt?.slice(0, 10), '2026-12-18');
    assert.equal(isWaterDue(snoozed.plants[0], today), false);
    assert.equal(snoozed.events[0].note, 'Soil still damp');
  });

  it('waters every due plant and undoes within 5 minutes only', () => {
    const state = shelfWithTwoDue();
    const now = new Date('2026-12-27T10:00:00');
    const result = waterAllDue(state, '@owner', now);
    assert.equal(result.wateredIds.length, 1);
    assert.equal(result.state.plants[0].lastWateredAt?.slice(0, 10), '2026-12-27');
    const undone = undoWaterAll(result.state, now.getTime() + 4 * 60 * 1000);
    assert.equal(undone.plants[0].lastWateredAt?.slice(0, 10), '2026-12-18');
    assert.equal(undone.undo, null);

    const again = waterAllDue(state, '@owner', now);
    const late = undoWaterAll(again.state, now.getTime() + 5 * 60 * 1000 + 1);
    assert.equal(late.plants[0].lastWateredAt?.slice(0, 10), '2026-12-27');
  });
});

describe('trip coverage planner', () => {
  it('projects watering days across a trip and flags repeats', () => {
    const state = shelfWithTwoDue();
    const days = planTripCoverage(state.plants, '2026-12-27', '2027-01-05', today);
    const fernWaters = days.flatMap((d) => d.tasks.filter((t) => t.plantName === 'Fern' && t.kind === 'water'));
    assert.ok(fernWaters.length >= 2);
    assert.ok(plantsDueTwice(days, 'water').includes('Fern'));
    const ics = buildIcs(days);
    assert.match(ics, /BEGIN:VCALENDAR/);
    assert.match(ics, /Water|Fertilize/);
    assert.equal(addDays('2026-12-27', 2), '2026-12-29');
  });
});

describe('encoded sitter links and sitter report safety', () => {
  it('round-trips a sitter shelf and rejects damaged codes', () => {
    const state = shelfWithTwoDue();
    const encoded = encodeSitterPayload({
      v: 1,
      kind: 'sitter',
      label: 'Weekend sitter',
      expiresAt: '2027-01-03',
      createdAt: '2026-12-27T10:00:00.000Z',
      plants: plantsToSitterCards(state.plants),
    });
    const decoded = decodeSitterPayload(encoded);
    assert.ok(decoded);
    assert.equal(decoded?.plants.length, 2);
    assert.equal(decoded?.plants[0].name, 'Pothos');
    assert.equal(decodeSitterPayload('not-valid'), null);
    assert.equal(decodeSitterPayload(encoded.slice(0, 8)), null);

    const report = encodeCareReport({
      v: 1,
      kind: 'report',
      by: 'Sam',
      items: [{ plantId: state.plants[0].id, kind: 'water', action: 'done', at: '2026-12-26T09:00:00.000Z', by: 'Sam' }],
    });
    const decodedReport = decodeCareReport(report, TEST_NOW_MS);
    assert.equal(decodedReport?.items[0].by, 'Sam');
    assert.equal(decodeCareReport('%%%', TEST_NOW_MS), null);
  });

  it('rejects invalid timestamps, impossible calendar dates, and future dates in sitter reports', () => {
    const state = shelfWithTwoDue();
    const plantId = state.plants[0].id;

    assert.equal(parseCareTimestamp('not-a-date', TEST_NOW_MS), null);
    assert.equal(parseCareTimestamp('2026-02-31T09:00:00.000Z', TEST_NOW_MS), null);
    assert.equal(parseCareTimestamp('2026-12-28T09:00:00.000Z', TEST_NOW_MS), null);
    assert.equal(parseCareTimestamp('2019-01-01T00:00:00.000Z', TEST_NOW_MS), null);

    const badDateReport = encodeCareReport({
      v: 1,
      kind: 'report',
      by: 'Mallory',
      items: [{ plantId, kind: 'water', action: 'done', at: 'not-a-date', by: 'Mallory' }],
    });
    assert.equal(decodeCareReport(badDateReport, TEST_NOW_MS), null);

    const futureReport = encodeCareReport({
      v: 1,
      kind: 'report',
      by: 'Mallory',
      items: [{ plantId, kind: 'water', action: 'done', at: '2099-01-01T00:00:00.000Z', by: 'Mallory' }],
    });
    assert.equal(decodeCareReport(futureReport, TEST_NOW_MS), null);
  });

  it('never moves latest care date backward, ignores duplicates, and supports preview + Undo', () => {
    const state = shelfWithTwoDue();
    const pothos = state.plants[0]; // lastWateredAt = 2026-12-18T09:00:00.000Z
    const fern = state.plants[1]; // lastWateredAt = 2026-12-26T09:00:00.000Z

    const report = decodeCareReport(
      encodeCareReport({
        v: 1,
        kind: 'report',
        by: 'Sam',
        items: [
          // Newer than Pothos's 12-18 -> advances latest date
          { plantId: pothos.id, kind: 'water', action: 'done', at: '2026-12-26T15:00:00.000Z', by: 'Sam' },
          // Duplicate within the same report -> must be ignored
          { plantId: pothos.id, kind: 'water', action: 'done', at: '2026-12-26T15:00:00.000Z', by: 'Sam' },
          // Older than Fern's 12-26 -> must NOT move Fern's latest date backward
          { plantId: fern.id, kind: 'water', action: 'done', at: '2026-12-20T08:00:00.000Z', by: 'Sam' },
        ],
      }),
      TEST_NOW_MS
    );
    assert.ok(report);

    const preview = previewCareReport(state, report, TEST_NOW_MS);
    assert.equal(preview.applicable.length, 2);
    assert.equal(preview.skippedDuplicates, 1);
    assert.equal(preview.applicable[0].advancesLatestDate, true);
    assert.equal(preview.applicable[1].advancesLatestDate, false);

    const applied = applyCareReport(state, report, new Date(TEST_NOW_MS));
    assert.equal(applied.appliedCount, 2);
    assert.equal(applied.skippedDuplicates, 1);
    assert.equal(applied.state.plants[0].lastWateredAt, '2026-12-26T15:00:00.000Z');
    assert.equal(applied.state.plants[1].lastWateredAt, '2026-12-26T09:00:00.000Z'); // unchanged, never moved backward!
    assert.ok(applied.state.undo);

    // Re-importing the exact same report ignores all items as duplicates
    const secondImport = applyCareReport(applied.state, report, new Date(TEST_NOW_MS));
    assert.equal(secondImport.appliedCount, 0);
    assert.equal(secondImport.skippedDuplicates, 3);

    // Undo restores original shelf and removes imported events
    const undone = undoWaterAll(applied.state, TEST_NOW_MS + 60_000);
    assert.equal(undone.plants[0].lastWateredAt, '2026-12-18T09:00:00.000Z');
    assert.equal(undone.events.length, state.events.length);
    assert.equal(undone.undo, null);
  });

  it('sanitizes corrupted stored shelf data so invalid dates never throw', () => {
    const cleaned = sanitizeShelfState({
      version: 1,
      plants: [
        {
          id: 'p1',
          name: 'Monstera',
          room: 'Living room',
          waterEveryDays: 7,
          fertilizeEveryDays: null,
          lastWateredAt: 'not-a-valid-date',
          lastFertilizedAt: '2026-02-31',
          waterSnoozeUntil: 'garbage',
          fertilizeSnoozeUntil: null,
          notes: '',
          createdAt: 'bad',
        },
      ],
      events: [{ id: 'e1', plantId: 'p1', kind: 'water', action: 'done', at: 'nope', by: 'X' }],
    });
    assert.equal(cleaned.plants.length, 1);
    assert.equal(cleaned.plants[0].lastWateredAt, null);
    assert.equal(cleaned.plants[0].waterSnoozeUntil, null);
    assert.equal(cleaned.events.length, 0);
    assert.equal(waterDueDate(cleaned.plants[0], today), today);
    assert.equal(formatDay('not-a-date'), 'Unknown date');
  });
});

describe('pegpay display and entitlements', () => {
  it('formats pass prices in Pi only', () => {
    for (const product of PEGPAY_PRODUCTS) {
      const label = formatPiOnly(product.usdCents);
      assert.match(label, / PI$/);
      assert.equal(label.includes('$'), false);
      assert.equal(label.includes('USD'), false);
      assert.equal(label.includes('π'), false);
    }
    const quote = createPegPayQuote('home_shelf_pass', 0.05, 1_700_000_000_000);
    assert.equal(quote.piFormatted.includes('$'), false);
    assert.ok(quote.piAmount > 0);
  });

  it('does not treat missing skus as unlocked', () => {
    assert.equal(hasHomeShelf([]), false);
    assert.equal(hasSitterSeason([]), false);
    assert.equal(hasHomeShelf(['sitter_season_pack']), true);
  });

  it('detects Pi sandbox only for sandbox.minepi.com', () => {
    assert.equal(isPiSandbox({ hostname: 'sandbox.minepi.com' }), true);
    assert.equal(isPiSandbox({ hostname: 'potcheck.example' }), false);
    assert.deepEqual(getPiInitConfig({ hostname: 'sandbox.minepi.com' }), { version: '2.0', sandbox: true });
  });
});

describe('worker fail-closed payments, signed quotes, sessions, and headers', () => {
  const assets = {
    fetch: async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === '/index.html' || url.pathname === '/') {
        return new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
    },
  };

  const pegpayBinding = {
    fetch: async () =>
      new Response(JSON.stringify({ piUsdRate: 0.05 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  };

  const fullEnv = {
    ASSETS: assets,
    PEGPAY: pegpayBinding,
    PI_API_KEY: 'pi-live-key-not-entitlement-secret',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };

  async function withMockFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return handler(url, init);
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function signInTestUser(uid: string, username: string) {
    let sessionToken = '';
    await withMockFetch(
      (url) => {
        if (url === 'https://api.minepi.com/v2/me') {
          return new Response(JSON.stringify({ uid, username }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('unexpected', { status: 500 });
      },
      async () => {
        const res = await worker.fetch(
          new Request('https://potcheck.test/api/auth/pi', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accessToken: 'tok-' + uid }),
          }),
          fullEnv
        );
        assert.equal(res.status, 200);
        const data = (await res.json()) as { verified: boolean; sessionToken: string; user: { uid: string } };
        assert.equal(data.verified, true);
        assert.equal(data.user.uid, uid);
        assert.ok(data.sessionToken);
        sessionToken = data.sessionToken;
      }
    );
    return sessionToken;
  }

  async function getSignedQuote(sessionToken: string, sku = 'home_shelf_pass') {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionToken },
        body: JSON.stringify({ sku }),
      }),
      fullEnv
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { quoteId: string; sku: string; piAmount: number; quoteToken: string };
  }

  it('sets PiNet CSP and 404 noindex', async () => {
    const home = await worker.fetch(new Request('https://potcheck.test/'), { ASSETS: assets });
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-security-policy') || '', /frame-ancestors 'self' https:\/\/\*\.pinet\.com/);
    assert.equal(home.headers.get('x-robots-tag'), null);
    assert.equal(home.headers.get('x-frame-options'), null);

    const missing = await worker.fetch(new Request('https://potcheck.test/no-such-page'), { ASSETS: assets });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('x-robots-tag'), 'noindex, nofollow');
  });

  it('fails closed when ENTITLEMENT_SECRET is missing even if PI_API_KEY is set', async () => {
    const envMissingEntitlementSecret = { ASSETS: assets, PEGPAY: pegpayBinding, PI_API_KEY: 'pi-only-secret' };

    const authRes = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken: 'tok-1' }),
      }),
      envMissingEntitlementSecret
    );
    assert.equal(authRes.status, 503);

    const quoteRes = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sku: 'home_shelf_pass' }),
      }),
      envMissingEntitlementSecret
    );
    assert.equal(quoteRes.status, 503);

    const verifyRes = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paymentId: 'pay_1', sku: 'home_shelf_pass' }),
      }),
      envMissingEntitlementSecret
    );
    assert.equal(verifyRes.status, 503);
    assert.equal(((await verifyRes.json()) as { verified: boolean }).verified, false);

    const entRes = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/entitlement', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tokens: ['forged.token'] }),
      }),
      envMissingEntitlementSecret
    );
    assert.equal(entRes.status, 503);
    assert.deepEqual(((await entRes.json()) as { skus: string[] }).skus, []);
  });

  it('refuses to verify payment when Pi API key is absent', async () => {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paymentId: 'pay_1', sku: 'home_shelf_pass' }),
      }),
      { ASSETS: assets, ENTITLEMENT_SECRET: 'only-entitlement' }
    );
    assert.equal(res.status, 503);
    const data = (await res.json()) as { verified: boolean };
    assert.equal(data.verified, false);
  });

  it('does not unlock from a forged entitlement token', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/entitlement', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
        body: JSON.stringify({ tokens: ['forged.token'] }),
      }),
      fullEnv
    );
    const data = (await res.json()) as { skus: string[] };
    assert.deepEqual(data.skus, []);
  });

  it('rejects email login fields', async () => {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.c', password: 'x' }),
      }),
      fullEnv
    );
    assert.equal(res.status, 400);
  });

  it('rejects underpayment (e.g. 0.01 PI) and missing amount on approve, complete, and verify', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const quote = await getSignedQuote(sessionA, 'home_shelf_pass'); // 2.99 / 0.05 = 59.80 PI
    assert.equal(quote.piAmount, 59.8);

    for (const badAmount of [0.01, undefined, null, 0, 59.79]) {
      let forwarded = false;
      await withMockFetch(
        (url, init) => {
          if (init?.method === 'POST') forwarded = true;
          if (url === 'https://api.minepi.com/v2/payments/pay_underpaid') {
            return new Response(
              JSON.stringify({
                identifier: 'pay_underpaid',
                user_uid: 'uid_a',
                amount: badAmount,
                metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
                status: { transaction_verified: true, developer_completed: true, cancelled: false },
                created_at: new Date().toISOString(),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response('ok', { status: 200 });
        },
        async () => {
          const approveRes = await worker.fetch(
            new Request('https://potcheck.test/api/pegpay/approve', {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
              body: JSON.stringify({ paymentId: 'pay_underpaid' }),
            }),
            fullEnv
          );
          assert.equal(approveRes.status, 402);
          assert.equal(forwarded, false);

          const completeRes = await worker.fetch(
            new Request('https://potcheck.test/api/pegpay/complete', {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
              body: JSON.stringify({ paymentId: 'pay_underpaid', txid: 'tx_1' }),
            }),
            fullEnv
          );
          assert.equal(completeRes.status, 402);
          assert.equal(forwarded, false);

          // Even when client omits piAmount entirely, underpayment MUST be rejected
          const verifyRes = await worker.fetch(
            new Request('https://potcheck.test/api/pegpay/verify', {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
              body: JSON.stringify({ paymentId: 'pay_underpaid', sku: 'home_shelf_pass' }),
            }),
            fullEnv
          );
          assert.equal(verifyRes.status, 402);
          const verifyData = (await verifyRes.json()) as { verified: boolean; token?: string };
          assert.equal(verifyData.verified, false);
          assert.equal(verifyData.token, undefined);
        }
      );
    }
  });

  it('rejects payment missing SKU in metadata on approve, complete, and verify', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const quote = await getSignedQuote(sessionA, 'home_shelf_pass');
    let forwarded = false;

    await withMockFetch(
      (url, init) => {
        if (init?.method === 'POST') forwarded = true;
        if (url === 'https://api.minepi.com/v2/payments/pay_nosku') {
          return new Response(
            JSON.stringify({
              identifier: 'pay_nosku',
              user_uid: 'uid_a',
              amount: quote.piAmount,
              metadata: { app: 'potcheck', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
              status: { transaction_verified: true, developer_completed: true, cancelled: false },
              created_at: new Date().toISOString(),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('ok', { status: 200 });
      },
      async () => {
        const approveRes = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_nosku' }),
          }),
          fullEnv
        );
        assert.equal(approveRes.status, 402);
        assert.equal(forwarded, false);

        const verifyRes = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_nosku', sku: 'home_shelf_pass' }),
          }),
          fullEnv
        );
        assert.equal(verifyRes.status, 402);
        assert.equal(((await verifyRes.json()) as { verified: boolean }).verified, false);
      }
    );
  });

  it('blocks another user from approving, completing, verifying, or using someone else’s entitlement', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const sessionB = await signInTestUser('uid_b', 'bob');
    const quoteA = await getSignedQuote(sessionA, 'home_shelf_pass');
    const createdAt = '2026-12-27T01:00:00.000Z';

    let tokenA = '';
    await withMockFetch(
      (url) => {
        if (url === 'https://api.minepi.com/v2/payments/pay_alice') {
          return new Response(
            JSON.stringify({
              identifier: 'pay_alice',
              user_uid: 'uid_a',
              amount: quoteA.piAmount,
              metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quoteA.quoteId, quoteToken: quoteA.quoteToken },
              status: { transaction_verified: true, developer_completed: true, cancelled: false },
              created_at: createdAt,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      async () => {
        // Bob tries to approve Alice's payment -> 403
        const bobApprove = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionB },
            body: JSON.stringify({ paymentId: 'pay_alice' }),
          }),
          fullEnv
        );
        assert.equal(bobApprove.status, 403);

        // Bob tries to verify Alice's payment -> 403
        const bobVerify = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionB },
            body: JSON.stringify({ paymentId: 'pay_alice', sku: 'home_shelf_pass' }),
          }),
          fullEnv
        );
        assert.equal(bobVerify.status, 403);
        assert.equal(((await bobVerify.json()) as { verified: boolean }).verified, false);

        // Alice verifies her own payment -> 200 + bound token
        const aliceVerify = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_alice', sku: 'home_shelf_pass' }),
          }),
          fullEnv
        );
        assert.equal(aliceVerify.status, 200);
        const aliceData = (await aliceVerify.json()) as { verified: boolean; token: string; exp: number };
        assert.equal(aliceData.verified, true);
        assert.ok(aliceData.token);
        tokenA = aliceData.token;

        // Alice's token unlocks for Alice
        const aliceEnt = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/entitlement', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ tokens: [tokenA] }),
          }),
          fullEnv
        );
        assert.deepEqual(((await aliceEnt.json()) as { skus: string[] }).skus, ['home_shelf_pass']);

        // Bob CANNOT use Alice's entitlement token
        const bobEnt = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/entitlement', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionB },
            body: JSON.stringify({ tokens: [tokenA] }),
          }),
          fullEnv
        );
        assert.deepEqual(((await bobEnt.json()) as { skus: string[] }).skus, []);
      }
    );
  });

  it('preserves original expiry when the same user retries verification (repeated redemption)', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const quoteA = await getSignedQuote(sessionA, 'sitter_season_pack');
    const createdAt = new Date().toISOString();

    await withMockFetch(
      (url) => {
        if (url === 'https://api.minepi.com/v2/payments/pay_retry') {
          return new Response(
            JSON.stringify({
              identifier: 'pay_retry',
              user_uid: 'uid_a',
              amount: quoteA.piAmount,
              metadata: { app: 'potcheck', sku: 'sitter_season_pack', quoteId: quoteA.quoteId, quoteToken: quoteA.quoteToken },
              status: { transaction_verified: true, developer_completed: true, cancelled: false },
              created_at: createdAt,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      async () => {
        const first = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_retry', sku: 'sitter_season_pack' }),
          }),
          fullEnv
        );
        assert.equal(first.status, 200);
        const firstData = (await first.json()) as { verified: boolean; token: string; exp: number };

        // Wait a short beat and redeem again
        await new Promise((r) => setTimeout(r, 25));

        const second = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_retry', sku: 'sitter_season_pack' }),
          }),
          fullEnv
        );
        assert.equal(second.status, 200);
        const secondData = (await second.json()) as { verified: boolean; token: string; exp: number };

        assert.equal(secondData.verified, true);
        assert.equal(secondData.exp, firstData.exp);
        assert.equal(secondData.token, firstData.token);
      }
    );
  });

  it('does not unlock when Pi reports developer_completed without transaction_verified', async () => {
    const sessionA = await signInTestUser('uid_a', 'alice');
    const quote = await getSignedQuote(sessionA, 'home_shelf_pass');
    await withMockFetch(
      (url) => {
        if (url === 'https://api.minepi.com/v2/payments/pay_dev_completed') {
          return new Response(
            JSON.stringify({
              identifier: 'pay_dev_completed',
              user_uid: 'uid_a',
              amount: quote.piAmount,
              metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
              status: { transaction_verified: false, developer_completed: true, cancelled: false },
              created_at: new Date().toISOString(),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('unexpected', { status: 500 });
      },
      async () => {
        const res = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionA },
            body: JSON.stringify({ paymentId: 'pay_dev_completed', sku: 'home_shelf_pass' }),
          }),
          fullEnv
        );
        assert.equal(res.status, 402);
        const data = (await res.json()) as { verified: boolean; token?: string };
        assert.equal(data.verified, false);
        assert.equal(data.token, undefined);
      }
    );
  });
});

describe('Pi sign-in fails closed and incomplete payments are recovered', () => {
  it('rejects sign-in verification when /api/auth/pi is missing, method-blocked, or unreachable', async () => {
    const { verifyPiAccessToken } = await import('../utils/piSdk.ts');
    const orig = globalThis.fetch;
    try {
      for (const status of [404, 405]) {
        globalThis.fetch = (async () => new Response('missing', { status })) as typeof fetch;
        await assert.rejects(() => verifyPiAccessToken('tok'), /unavailable|could not verify/i);
      }
      globalThis.fetch = (async () => {
        throw new Error('network down');
      }) as typeof fetch;
      await assert.rejects(() => verifyPiAccessToken('tok'), /could not verify/i);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it('does not accept the client-side Pi user when server verification is unavailable', async () => {
    const { signInWithPi } = await import('../utils/piSdk.ts');
    const origFetch = globalThis.fetch;
    const g = globalThis as unknown as { window?: unknown; Pi?: unknown };
    const previousWindow = g.window;
    g.window = {
      location: { hostname: 'potcheck.test' },
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      Pi: {
        init: () => {},
        authenticate: async () => ({
          user: { uid: 'client-uid', username: 'client-user' },
          accessToken: 'client-token',
        }),
      },
    };
    try {
      globalThis.fetch = (async () => new Response('missing', { status: 404 })) as typeof fetch;
      await assert.rejects(() => signInWithPi(), /unavailable|could not verify/i);
    } finally {
      globalThis.fetch = origFetch;
      if (previousWindow === undefined) delete g.window;
      else g.window = previousWindow;
    }
  });

  it('recovers an incomplete payment through complete and verify after a signed session', async () => {
    const { recoverIncompletePayment } = await import('../utils/piSdk.ts');
    const calls: string[] = [];
    const orig = globalThis.fetch;
    const store = new Map<string, string>();
    const g = globalThis as unknown as { window?: { localStorage: Storage } };
    const previousWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => store.clear(),
        key: () => null,
        length: 0,
      } as Storage,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === '/api/pegpay/verify') {
        return new Response(JSON.stringify({ verified: true, token: 'entitlement-token', sku: 'home_shelf_pass' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ completed: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await recoverIncompletePayment(
        {
          identifier: 'pay_incomplete',
          transaction: { txid: 'tx_incomplete' },
          metadata: { sku: 'home_shelf_pass' },
        },
        'signed-session'
      );
      assert.deepEqual(calls, ['/api/pegpay/complete', '/api/pegpay/verify']);
      assert.deepEqual(JSON.parse(store.get('potcheck.entitlement.tokens') || '[]'), ['entitlement-token']);
    } finally {
      globalThis.fetch = orig;
      if (previousWindow === undefined) delete g.window;
      else g.window = previousWindow;
    }
  });

  it('does not store an entitlement when incomplete-payment verification is not verified', async () => {
    const { recoverIncompletePayment } = await import('../utils/piSdk.ts');
    const orig = globalThis.fetch;
    const store = new Map<string, string>();
    const g = globalThis as unknown as { window?: { localStorage: Storage } };
    const previousWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => store.clear(),
        key: () => null,
        length: 0,
      } as Storage,
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/pegpay/verify') {
        return new Response(JSON.stringify({ verified: false, reason: 'locked' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ completed: false }), { status: 503 });
    }) as typeof fetch;
    try {
      await recoverIncompletePayment(
        { identifier: 'pay_incomplete', transaction: { txid: 'tx_incomplete' }, metadata: { sku: 'home_shelf_pass' } },
        'signed-session'
      );
      assert.equal(store.has('potcheck.entitlement.tokens'), false);
    } finally {
      globalThis.fetch = orig;
      if (previousWindow === undefined) delete g.window;
      else g.window = previousWindow;
    }
  });
});

describe('restore purchase after a completed payment was not unlocked', () => {
  const assets = {
    fetch: async () => new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  const env = {
    ASSETS: assets,
    PEGPAY: {
      fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };

  function memoryStorage() {
    const store = new Map<string, string>();
    return {
      store,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => store.clear(),
        key: () => null,
        length: 0,
      } as Storage,
    };
  }

  async function withWindow<T>(fn: (store: Map<string, string>) => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    const mem = memoryStorage();
    g.window = { localStorage: mem.localStorage };
    try {
      return await fn(mem.store);
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
  }

  /** Routes client /api calls into the worker and Pi Platform calls into the mocked Pi ledger. */
  async function withPiLedger(
    ledger: { payments: Record<string, Record<string, unknown>>; users: Record<string, { uid: string; username: string }>; completed: string[] },
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.minepi.com/v2/me') {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || (init?.headers as Record<string, string>)?.authorization || '');
        const user = ledger.users[auth.replace('Bearer ', '')];
        return user
          ? new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 401 });
      }
      const m = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)(\/(approve|complete))?$/);
      if (m) {
        const payment = ledger.payments[decodeURIComponent(m[1])];
        if (!payment) return new Response('{}', { status: 404 });
        if (m[3] === 'complete') {
          ledger.completed.push(decodeURIComponent(m[1]));
          (payment.status as Record<string, unknown>).developer_completed = true;
        }
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/')) {
        return worker.fetch(new Request('https://potcheck.test' + url, init), env);
      }
      return new Response('unexpected ' + url, { status: 500 });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function sessionFor(accessToken: string) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return ((await res.json()) as { sessionToken: string }).sessionToken;
  }

  async function quoteFor(sessionToken: string, sku = 'home_shelf_pass') {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionToken },
        body: JSON.stringify({ sku }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { quoteId: string; piAmount: number; quoteToken: string };
  }

  async function unlockedSkus(sessionToken: string) {
    const g = globalThis as unknown as { window?: { localStorage: Storage } };
    const tokens = JSON.parse(g.window!.localStorage.getItem('potcheck.entitlement.tokens') || '[]') as string[];
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/entitlement', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionToken },
        body: JSON.stringify({ tokens }),
      }),
      env
    );
    return ((await res.json()) as { skus: string[] }).skus;
  }

  it('restores the unlock for the original payer after verification fails following completion', async () => {
    const { recoverIncompletePayment, restorePurchases, loadPendingPayments, isPayBlockedByPendingPayment } = await import('../utils/piSdk.ts');
    await withWindow(async (store) => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
        completed: [] as string[],
      };
      await withPiLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        const quote = await quoteFor(session);
        ledger.payments.pay_restore = {
          identifier: 'pay_restore',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          transaction: { txid: 'tx_restore', verified: true },
          status: { developer_approved: true, transaction_verified: false, developer_completed: false },
        };

        // Verification fails right after the payment is completed (transaction not yet verified on Pi).
        await recoverIncompletePayment(
          { identifier: 'pay_restore', transaction: { txid: 'tx_restore' }, metadata: { sku: 'home_shelf_pass' } },
          session
        );
        assert.deepEqual(ledger.completed, ['pay_restore']);
        assert.equal(store.has('potcheck.entitlement.tokens'), false);
        assert.equal(loadPendingPayments()[0]?.paymentId, 'pay_restore');
        assert.equal(isPayBlockedByPendingPayment(), true);

        // Later Pi marks the transaction verified. The payment is no longer incomplete, so restore is the only path.
        (ledger.payments.pay_restore.status as Record<string, unknown>).transaction_verified = true;
        const result = await restorePurchases(session);
        assert.equal(result.restored, true);
        assert.equal(result.sku, 'home_shelf_pass');
        assert.deepEqual(await unlockedSkus(session), ['home_shelf_pass']);
        assert.equal(loadPendingPayments().length, 0);
        assert.equal(isPayBlockedByPendingPayment(), false);
        // Restore never completes or charges again.
        assert.deepEqual(ledger.completed, ['pay_restore']);
      });
    });
  });

  it('restores when the payment metadata has no known SKU but carries the signed quote', async () => {
    const { recoverIncompletePayment, restorePurchases } = await import('../utils/piSdk.ts');
    await withWindow(async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
        completed: [] as string[],
      };
      await withPiLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        const quote = await quoteFor(session, 'sitter_season_pack');
        ledger.payments.pay_nosku = {
          identifier: 'pay_nosku',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          transaction: { txid: 'tx_nosku', verified: true },
          status: { developer_approved: true, transaction_verified: true, developer_completed: false },
        };
        await recoverIncompletePayment({ identifier: 'pay_nosku', transaction: { txid: 'tx_nosku' }, metadata: {} }, session);
        const result = await restorePurchases(session);
        assert.equal(result.restored, true);
        assert.equal(result.sku, 'sitter_season_pack');
        assert.deepEqual(await unlockedSkus(session), ['sitter_season_pack']);
      });
    });
  });

  it('does not let another user restore the original payer\'s purchase', async () => {
    const { recoverIncompletePayment, restorePurchases, loadPendingPayments } = await import('../utils/piSdk.ts');
    await withWindow(async (store) => {
      const ledger = {
        users: {
          'tok-payer': { uid: 'payer-1', username: 'payer' },
          'tok-other': { uid: 'other-2', username: 'other' },
        },
        payments: {} as Record<string, Record<string, unknown>>,
        completed: [] as string[],
      };
      await withPiLedger(ledger, async () => {
        const payer = await sessionFor('tok-payer');
        const other = await sessionFor('tok-other');
        const quote = await quoteFor(payer);
        ledger.payments.pay_shared = {
          identifier: 'pay_shared',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          transaction: { txid: 'tx_shared', verified: true },
          status: { developer_approved: true, transaction_verified: false, developer_completed: false },
        };
        await recoverIncompletePayment(
          { identifier: 'pay_shared', transaction: { txid: 'tx_shared' }, metadata: { sku: 'home_shelf_pass' } },
          payer
        );
        (ledger.payments.pay_shared.status as Record<string, unknown>).transaction_verified = true;

        const otherResult = await restorePurchases(other);
        assert.equal(otherResult.restored, false);
        assert.match(otherResult.message, /different Pi account/);
        assert.equal(store.has('potcheck.entitlement.tokens'), false);
        assert.deepEqual(await unlockedSkus(other), []);
        assert.equal(loadPendingPayments().length, 1);

        const direct = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + other },
            body: JSON.stringify({ paymentId: 'pay_shared', sku: 'home_shelf_pass' }),
          }),
          env
        );
        assert.equal(direct.status, 403);
        assert.equal(((await direct.json()) as { token?: string }).token, undefined);

        const payerResult = await restorePurchases(payer);
        assert.equal(payerResult.restored, true);
        assert.deepEqual(await unlockedSkus(payer), ['home_shelf_pass']);
      });
    });
  });

  it('keeps an incomplete payment with no transaction open, blocks Pay, and tells the user', async () => {
    const { recoverIncompletePayment, restorePurchases, hasOpenPiPayment, isPayBlockedByPendingPayment, loadPaymentNotice, NO_TRANSACTION_MESSAGE } =
      await import('../utils/piSdk.ts');
    await withWindow(async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
        completed: [] as string[],
      };
      await withPiLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        const quote = await quoteFor(session);
        ledger.payments.pay_notx = {
          identifier: 'pay_notx',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          status: { developer_approved: false, transaction_verified: false, developer_completed: false },
        };
        await recoverIncompletePayment({ identifier: 'pay_notx', metadata: { sku: 'home_shelf_pass' } }, session);
        assert.equal(hasOpenPiPayment(), true);
        assert.equal(isPayBlockedByPendingPayment(), true);
        assert.equal(loadPaymentNotice(), NO_TRANSACTION_MESSAGE);
        assert.match(NO_TRANSACTION_MESSAGE, /no transaction yet/);
        assert.deepEqual(ledger.completed, []);

        const result = await restorePurchases(session);
        assert.equal(result.restored, false);
        assert.match(result.message, /not approved yet/);
        // Not approved with no transaction is also the awaiting-approval state, so the ID is archived, not deleted.
        const sdk = await import('../utils/piSdk.ts');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_notx']);
        assert.equal(sdk.pendingPaymentRecords()[0]?.archived, true);
        assert.equal(isPayBlockedByPendingPayment(), false);
      });
    });
  });

  it('mocked end-to-end: one Pi payment unlocks only the payer', async () => {
    const { rememberPendingPayment, forgetPendingPayment, restorePurchases } = await import('../utils/piSdk.ts');
    await withWindow(async () => {
      const ledger = {
        users: {
          'tok-payer': { uid: 'payer-1', username: 'payer' },
          'tok-other': { uid: 'other-2', username: 'other' },
        },
        payments: {} as Record<string, Record<string, unknown>>,
        completed: [] as string[],
      };
      await withPiLedger(ledger, async () => {
        const payer = await sessionFor('tok-payer');
        const other = await sessionFor('tok-other');
        const quote = await quoteFor(payer);
        // Checkout: approval, wallet transaction, completion.
        ledger.payments.pay_e2e = {
          identifier: 'pay_e2e',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          transaction: { txid: 'tx_e2e', verified: true },
          status: { developer_approved: true, transaction_verified: true, developer_completed: false },
        };
        rememberPendingPayment({ paymentId: 'pay_e2e', txid: 'tx_e2e', sku: 'home_shelf_pass', state: 'awaiting_restore' });
        const complete = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/complete', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + payer },
            body: JSON.stringify({ paymentId: 'pay_e2e', txid: 'tx_e2e' }),
          }),
          env
        );
        assert.equal(complete.status, 200);
        const verify = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + payer },
            body: JSON.stringify({ paymentId: 'pay_e2e', txid: 'tx_e2e', sku: 'home_shelf_pass' }),
          }),
          env
        );
        assert.equal(verify.status, 200);
        const verified = (await verify.json()) as { verified: boolean; token: string };
        assert.equal(verified.verified, true);
        const g = globalThis as unknown as { window: { localStorage: Storage } };
        g.window.localStorage.setItem('potcheck.entitlement.tokens', JSON.stringify([verified.token]));
        forgetPendingPayment('pay_e2e');
        assert.deepEqual(await unlockedSkus(payer), ['home_shelf_pass']);

        // The same entitlement token presented by another signed-in user unlocks nothing.
        assert.deepEqual(await unlockedSkus(other), []);
        rememberPendingPayment({ paymentId: 'pay_e2e', txid: 'tx_e2e', sku: 'home_shelf_pass', state: 'awaiting_restore' });
        const otherRestore = await restorePurchases(other);
        assert.equal(otherRestore.restored, false);
        assert.deepEqual(await unlockedSkus(other), []);
        assert.deepEqual(ledger.completed, ['pay_e2e']);
      });
    });
  });
});

describe('pending payment recovery, storage failure, and per-user scope', () => {
  const assets = {
    fetch: async () => new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  const env = {
    ASSETS: assets,
    PEGPAY: {
      fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };

  function memoryStorage(failWrites = false) {
    const store = new Map<string, string>();
    return {
      store,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (failWrites) throw new Error('storage unavailable');
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
        key: () => null,
        length: 0,
      } as Storage,
    };
  }

  async function withWindow<T>(failWrites: boolean, fn: () => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    const mem = memoryStorage(failWrites);
    g.window = { localStorage: mem.localStorage };
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
  }

  async function withPiLedger(
    ledger: { payments: Record<string, Record<string, unknown>>; users: Record<string, { uid: string; username: string }> },
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.minepi.com/v2/me') {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || (init?.headers as Record<string, string>)?.authorization || '');
        const user = ledger.users[auth.replace('Bearer ', '')];
        return user
          ? new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 401 });
      }
      const m = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)(\/(approve|complete))?$/);
      if (m) {
        const payment = ledger.payments[decodeURIComponent(m[1])];
        if (!payment) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/')) {
        return worker.fetch(new Request('https://potcheck.test' + url, init), env);
      }
      return new Response('unexpected ' + url, { status: 500 });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function sessionFor(accessToken: string) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return ((await res.json()) as { sessionToken: string }).sessionToken;
  }

  async function quoteFor(sessionToken: string) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/quote', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionToken },
        body: JSON.stringify({ sku: 'home_shelf_pass' }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { quoteId: string; piAmount: number; quoteToken: string };
  }

  it('keeps the payment ID in memory and exposes it when storage writes fail', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(true, async () => {
      sdk.setActivePaymentUser('payer-1');
      sdk.rememberPendingPayment({ paymentId: 'pay_storage', txid: 'tx_storage', sku: 'home_shelf_pass', state: 'awaiting_restore' });
      assert.equal(sdk.pendingStorageFailed(), true);
      assert.deepEqual(sdk.pendingPaymentIds(), ['pay_storage']);
      assert.equal(sdk.isPayBlockedByPendingPayment(), true);
    });
  });

  it('clears a cancelled payment only after the server confirms cancellation', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(false, async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
      };
      await withPiLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        sdk.setActivePaymentUser('payer-1');
        ledger.payments.pay_cancel = {
          identifier: 'pay_cancel',
          user_uid: 'payer-1',
          amount: 1,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass' },
          status: { cancelled: true, user_cancelled: true, transaction_verified: false },
        };
        sdk.rememberPendingPayment({ paymentId: 'pay_cancel', txid: '', sku: 'home_shelf_pass', state: 'open' });
        assert.equal(sdk.isPayBlockedByPendingPayment(), true);
        const result = await sdk.restorePurchases(session);
        assert.equal(result.restored, false);
        assert.match(result.message, /canceled/);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);
        assert.deepEqual(sdk.pendingPaymentIds(), []);
      });
    });
  });

  it('keeps the pending record after a failed approval when the payment is not approved yet', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(false, async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
      };
      await withPiLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        sdk.setActivePaymentUser('payer-1');
        ledger.payments.pay_approve_fail = {
          identifier: 'pay_approve_fail',
          user_uid: 'payer-1',
          amount: 1,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass' },
          status: { developer_approved: false, cancelled: false, transaction_verified: false },
        };
        sdk.rememberPendingPayment({ paymentId: 'pay_approve_fail', txid: '', sku: 'home_shelf_pass', state: 'open' });
        const outcome = await sdk.reconcilePendingPayment('pay_approve_fail', session);
        assert.equal(outcome, 'kept');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_approve_fail']);
        assert.equal(sdk.pendingPaymentRecords()[0]?.archived, true);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);
      });
    });
  });

  it('keeps a completed payment whose unlock failed, and restores it by payment ID', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(false, async () => {
      const ledger = {
        users: {
          'tok-payer': { uid: 'payer-1', username: 'payer' },
          'tok-other': { uid: 'other-2', username: 'other' },
        },
        payments: {} as Record<string, Record<string, unknown>>,
      };
      await withPiLedger(ledger, async () => {
        const payer = await sessionFor('tok-payer');
        const other = await sessionFor('tok-other');
        const quote = await quoteFor(payer);
        sdk.setActivePaymentUser('payer-1');
        ledger.payments.pay_unlock_fail = {
          identifier: 'pay_unlock_fail',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteId: quote.quoteId, quoteToken: quote.quoteToken },
          transaction: { txid: 'tx_unlock_fail', verified: true },
          status: { developer_approved: true, transaction_verified: false, developer_completed: true, cancelled: false },
        };
        sdk.rememberPendingPayment({ paymentId: 'pay_unlock_fail', txid: 'tx_unlock_fail', sku: 'home_shelf_pass', state: 'awaiting_restore' });
        const kept = await sdk.reconcilePendingPayment('pay_unlock_fail', payer);
        assert.equal(kept, 'kept');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_unlock_fail']);
        assert.equal(sdk.isPayBlockedByPendingPayment(), true);

        sdk.setActivePaymentUser('other-2');
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);
        assert.deepEqual(sdk.pendingPaymentIds(), []);
        const otherRestore = await sdk.restorePurchases(other, 'pay_unlock_fail');
        assert.equal(otherRestore.restored, false);

        sdk.setActivePaymentUser('payer-1');
        const stillKept = await sdk.restorePurchases(payer, 'pay_unlock_fail');
        assert.equal(stillKept.restored, false);
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_unlock_fail']);

        (ledger.payments.pay_unlock_fail.status as Record<string, unknown>).transaction_verified = true;
        sdk.forgetPendingPayment('pay_unlock_fail');
        const manual = await sdk.restorePurchases(payer, 'pay_unlock_fail');
        assert.equal(manual.restored, true);
        assert.equal(manual.sku, 'home_shelf_pass');
      });
    });
  });
});

describe('pending status checks, archived retries, and legacy records', () => {
  const assets = {
    fetch: async () => new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  const configuredEnv = {
    ASSETS: assets,
    PEGPAY: {
      fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };
  const unconfiguredEnv = {
    ASSETS: assets,
    PEGPAY: configuredEnv.PEGPAY,
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
  };

  function memoryStorage() {
    const store = new Map<string, string>();
    return {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    } as Storage;
  }

  async function withWindow<T>(fn: () => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    g.window = { localStorage: memoryStorage() };
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
  }

  async function withLedger(
    env: Record<string, unknown>,
    ledger: { payments: Record<string, Record<string, unknown>>; users: Record<string, { uid: string; username: string }> },
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.minepi.com/v2/me') {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const user = ledger.users[auth.replace('Bearer ', '')];
        return user
          ? new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 401 });
      }
      const m = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)$/);
      if (m) {
        const payment = ledger.payments[decodeURIComponent(m[1])];
        if (!payment) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/')) {
        return worker.fetch(new Request('https://potcheck.test' + url, init), env);
      }
      return new Response('unexpected ' + url, { status: 500 });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function sessionFor(accessToken: string, env: Record<string, unknown>) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return ((await res.json()) as { sessionToken: string }).sessionToken;
  }

  it('disables starting checkout while payment verification is not configured', async () => {
    const status = await worker.fetch(new Request('https://potcheck.test/api/pegpay/checkout-status'), unconfiguredEnv);
    assert.equal(status.status, 200);
    assert.equal(((await status.json()) as { checkoutEnabled: boolean }).checkoutEnabled, false);

    const enabled = await worker.fetch(new Request('https://potcheck.test/api/pegpay/checkout-status'), configuredEnv);
    assert.equal(((await enabled.json()) as { checkoutEnabled: boolean }).checkoutEnabled, true);

    const sdk = await import('../utils/piSdk.ts');
    await withLedger(unconfiguredEnv, { users: {}, payments: {} }, async () => {
      assert.equal(await sdk.fetchCheckoutEnabled(), false);
    });
    await withLedger(configuredEnv, { users: {}, payments: {} }, async () => {
      assert.equal(await sdk.fetchCheckoutEnabled(), true);
    });
  });

  it('archives a pending record, keeping its ID, when Pi returns 404 for the payment', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
      };
      await withLedger(configuredEnv, ledger, async () => {
        const session = await sessionFor('tok-payer', configuredEnv);
        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_missing', txid: '', sku: 'home_shelf_pass', state: 'open' });
        assert.equal(sdk.isPayBlockedByPendingPayment(), true);
        const outcome = await sdk.reconcilePendingPayment('pay_missing', session);
        assert.equal(outcome, 'kept');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_missing']);
        assert.equal(sdk.pendingPaymentRecords()[0]?.archived, true);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);
      });
    });
  });

  it('keeps a pending record when status is 503, and lets the user archive it while keeping the ID', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async () => {
      const ledger = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'payer' } },
        payments: {} as Record<string, Record<string, unknown>>,
      };
      await withLedger(unconfiguredEnv, ledger, async () => {
        const session = await sessionFor('tok-payer', unconfiguredEnv);
        const statusRes = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/payment-status', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + session },
            body: JSON.stringify({ paymentId: 'pay_unknown' }),
          }),
          unconfiguredEnv
        );
        assert.equal(statusRes.status, 503);
        assert.equal(((await statusRes.json()) as { status: string; clear: boolean }).clear, false);

        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_unknown', txid: '', sku: 'home_shelf_pass', state: 'open' });
        const outcome = await sdk.reconcilePendingPayment('pay_unknown', session);
        assert.equal(outcome, 'kept');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_unknown']);
        assert.equal(sdk.isPayBlockedByPendingPayment(), true);
        assert.equal(sdk.pendingPaymentRecords()[0]?.statusUnknown, true);

        assert.equal(sdk.archivePendingPayment('pay_unknown'), true);
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_unknown']);
        assert.equal(sdk.pendingPaymentRecords()[0]?.archived, true);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);
      });
    });
  });

  it('leaves legacy records unassigned until the server confirms the payer, across two accounts on one device', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async () => {
      const store = (globalThis as unknown as { window: { localStorage: Storage } }).window.localStorage;
      store.setItem(
        'potcheck.pending.payments',
        JSON.stringify([{ paymentId: 'pay_legacy', txid: '', sku: 'home_shelf_pass', state: 'open' }])
      );
      const ledger = {
        users: {
          'tok-other': { uid: 'other-2', username: 'other' },
          'tok-payer': { uid: 'payer-1', username: 'payer' },
        },
        payments: {
          pay_legacy: {
            identifier: 'pay_legacy',
            user_uid: 'payer-1',
            amount: 1,
            created_at: new Date().toISOString(),
            metadata: { app: 'potcheck', sku: 'home_shelf_pass' },
            status: { developer_approved: true, cancelled: false, transaction_verified: false },
          },
        } as Record<string, Record<string, unknown>>,
      };
      await withLedger(configuredEnv, ledger, async () => {
        const other = await sessionFor('tok-other', configuredEnv);
        const payer = await sessionFor('tok-payer', configuredEnv);

        sdk.setActivePaymentUser('other-2');
        const storedAfterOtherSignIn = JSON.parse(store.getItem('potcheck.pending.payments') || '[]') as { uid?: string }[];
        assert.equal(storedAfterOtherSignIn[0]?.uid || '', '');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_legacy']);

        const otherOutcome = await sdk.reconcilePendingPayment('pay_legacy', other);
        assert.equal(otherOutcome, 'kept');
        const afterOther = JSON.parse(store.getItem('potcheck.pending.payments') || '[]') as { uid?: string }[];
        assert.equal(afterOther[0]?.uid || '', '');
        assert.deepEqual(sdk.pendingPaymentIds(), []);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);

        sdk.setActivePaymentUser('payer-1');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_legacy']);
        const payerOutcome = await sdk.reconcilePendingPayment('pay_legacy', payer);
        assert.equal(payerOutcome, 'kept');
        const afterPayer = JSON.parse(store.getItem('potcheck.pending.payments') || '[]') as { uid?: string }[];
        assert.equal(afterPayer[0]?.uid, 'payer-1');
        assert.equal(sdk.isPayBlockedByPendingPayment(), true);
      });
    });
  });
});

describe('payment IDs survive awaiting approval, other accounts, and Pi 404', () => {
  const assets = {
    fetch: async () => new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  const env = {
    ASSETS: assets,
    PEGPAY: {
      fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };

  type Stored = { paymentId: string; uid?: string; archived?: boolean };

  async function withWindow<T>(fn: (store: Map<string, string>) => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    const store = new Map<string, string>();
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      } as Storage,
    };
    try {
      return await fn(store);
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
  }

  function storedIds(store: Map<string, string>): Stored[] {
    return JSON.parse(store.get('potcheck.pending.payments') || '[]') as Stored[];
  }

  async function withLedger(
    ledger: { payments: Record<string, Record<string, unknown>>; users: Record<string, { uid: string; username: string }> },
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.minepi.com/v2/me') {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const user = ledger.users[auth.replace('Bearer ', '')];
        return user
          ? new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 401 });
      }
      const m = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)$/);
      if (m) {
        const payment = ledger.payments[decodeURIComponent(m[1])];
        if (!payment) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/')) {
        return worker.fetch(new Request('https://potcheck.test' + url, init), env);
      }
      return new Response('unexpected ' + url, { status: 500 });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function sessionFor(accessToken: string) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken }),
      }),
      env
    );
    assert.equal(res.status, 200);
    return ((await res.json()) as { sessionToken: string }).sessionToken;
  }

  async function statusFor(sessionToken: string, paymentId: string) {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/payment-status', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionToken },
        body: JSON.stringify({ paymentId }),
      }),
      env
    );
    return {
      http: res.status,
      data: (await res.json()) as { status: string; clear: boolean; archive?: boolean; payerMatches?: boolean },
    };
  }

  const users = {
    'tok-payer': { uid: 'payer-1', username: 'payer' },
    'tok-other': { uid: 'other-2', username: 'other' },
  };

  it('keeps the saved payment ID of a payment still awaiting approval', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      const ledger = {
        users,
        payments: {
          pay_waiting: {
            identifier: 'pay_waiting',
            user_uid: 'payer-1',
            amount: 1,
            created_at: new Date().toISOString(),
            metadata: { app: 'potcheck', sku: 'home_shelf_pass' },
            status: { developer_approved: false, cancelled: false, transaction_verified: false, developer_completed: false },
          },
        } as Record<string, Record<string, unknown>>,
      };
      await withLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        const report = await statusFor(session, 'pay_waiting');
        assert.equal(report.http, 200);
        assert.equal(report.data.status, 'awaiting_approval');
        assert.equal(report.data.clear, false);
        assert.equal(report.data.archive, true);

        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_waiting', txid: '', sku: 'home_shelf_pass', state: 'open' });
        assert.equal(await sdk.reconcilePendingPayment('pay_waiting', session), 'kept');
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_waiting']);
        assert.equal(storedIds(store)[0]?.archived, true);

        const restored = await sdk.restorePurchases(session);
        assert.equal(restored.restored, false);
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_waiting']);
      });
    });
  });

  it("does not let another signed-in account delete a legacy record, even when Pi reports it cancelled", async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      store.set(
        'potcheck.pending.payments',
        JSON.stringify([{ paymentId: 'pay_legacy_cancelled', txid: '', sku: 'home_shelf_pass', state: 'open' }])
      );
      const ledger = {
        users,
        payments: {
          pay_legacy_cancelled: {
            identifier: 'pay_legacy_cancelled',
            user_uid: 'payer-1',
            amount: 1,
            created_at: new Date().toISOString(),
            metadata: { app: 'potcheck', sku: 'home_shelf_pass' },
            status: { developer_approved: false, cancelled: true, user_cancelled: true, transaction_verified: false },
          },
        } as Record<string, Record<string, unknown>>,
      };
      await withLedger(ledger, async () => {
        const other = await sessionFor('tok-other');
        const payer = await sessionFor('tok-payer');

        const otherReport = await statusFor(other, 'pay_legacy_cancelled');
        assert.equal(otherReport.data.status, 'cancelled');
        assert.equal(otherReport.data.payerMatches, false);
        assert.equal(otherReport.data.clear, false);

        sdk.setActivePaymentUser('other-2');
        assert.equal(await sdk.reconcilePendingPayment('pay_legacy_cancelled', other), 'kept');
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_legacy_cancelled']);
        assert.equal(storedIds(store)[0]?.uid || '', '');

        const otherRestore = await sdk.restorePurchases(other);
        assert.equal(otherRestore.restored, false);
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_legacy_cancelled']);

        sdk.setActivePaymentUser('payer-1');
        assert.deepEqual(sdk.pendingPaymentIds(), ['pay_legacy_cancelled']);
        const payerReport = await statusFor(payer, 'pay_legacy_cancelled');
        assert.equal(payerReport.data.payerMatches, true);
        assert.equal(payerReport.data.clear, true);
      });
    });
  });

  it('archives, and does not delete, the saved payment ID when Pi returns 404', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      const ledger = { users, payments: {} as Record<string, Record<string, unknown>> };
      await withLedger(ledger, async () => {
        const session = await sessionFor('tok-payer');
        const report = await statusFor(session, 'pay_gone');
        assert.equal(report.http, 200);
        assert.equal(report.data.status, 'nonexistent');
        assert.equal(report.data.clear, false);
        assert.equal(report.data.archive, true);

        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_gone', txid: '', sku: 'home_shelf_pass', state: 'open' });
        assert.equal(await sdk.reconcilePendingPayment('pay_gone', session), 'kept');
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_gone']);
        assert.equal(storedIds(store)[0]?.archived, true);

        const restored = await sdk.restorePurchases(session);
        assert.equal(restored.restored, false);
        assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_gone']);
      });
    });
  });

  it('does not delete a cancelled record when the server says clear without confirming the payer', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      sdk.setActivePaymentUser('payer-1');
      sdk.rememberPendingPayment({ paymentId: 'pay_old_server', txid: '', sku: 'home_shelf_pass', state: 'open' });
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/pegpay/payment-status') {
          return new Response(JSON.stringify({ status: 'cancelled', clear: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === '/api/pegpay/restore') {
          return new Response(JSON.stringify({ verified: false, reason: 'Payment was not verified.' }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch;
      try {
        assert.equal(await sdk.reconcilePendingPayment('pay_old_server', 'session'), 'kept');
      } finally {
        globalThis.fetch = orig;
      }
      assert.deepEqual(storedIds(store).map((r) => r.paymentId), ['pay_old_server']);
    });
  });
});

describe('server-side paid unlocks flag and archived payment recheck before new payment', () => {
  const assets = {
    fetch: async () => new Response('<!doctype html><html><body>ok</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
  };
  const pegpay = {
    fetch: async () => new Response(JSON.stringify({ piUsdRate: 0.05 }), { status: 200, headers: { 'content-type': 'application/json' } }),
  };
  const secretsOnlyEnv = {
    ASSETS: assets,
    PEGPAY: pegpay,
    PI_API_KEY: 'pi-test-key',
    ENTITLEMENT_SECRET: 'dedicated-entitlement-secret-32bytes',
  };
  const enabledEnv = {
    ...secretsOnlyEnv,
    PAID_UNLOCKS_ENABLED: 'true',
    PAYMENTS_DB: createMemoryD1(),
  };

  async function withWindow<T>(fn: (store: Map<string, string>) => Promise<T>): Promise<T> {
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    const store = new Map<string, string>();
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      } as Storage,
    };
    try {
      return await fn(store);
    } finally {
      if (prev === undefined) delete g.window;
      else g.window = prev;
    }
  }

  function storedRecords(store: Map<string, string>): Array<{ paymentId: string; archived?: boolean; state?: string }> {
    return JSON.parse(store.get('potcheck.pending.payments') || '[]') as Array<{
      paymentId: string;
      archived?: boolean;
      state?: string;
    }>;
  }

  async function withMockedPi(
    env: Record<string, unknown>,
    opts: {
      users: Record<string, { uid: string; username: string }>;
      payments: Record<string, Record<string, unknown>>;
      cancelFails?: boolean;
      status502?: boolean;
      onCancel?: (paymentId: string) => void;
    },
    fn: () => Promise<void>
  ) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.minepi.com/v2/me') {
        const auth = String((init?.headers as Record<string, string>)?.Authorization || '');
        const user = opts.users[auth.replace('Bearer ', '')];
        return user
          ? new Response(JSON.stringify(user), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 401 });
      }
      const cancelMatch = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)\/cancel$/);
      if (cancelMatch && init?.method === 'POST') {
        const pid = decodeURIComponent(cancelMatch[1]);
        opts.onCancel?.(pid);
        if (opts.cancelFails) {
          return new Response('{}', { status: 502 });
        }
        const payment = opts.payments[pid];
        if (!payment) return new Response('{}', { status: 404 });
        payment.status = { ...(payment.status as Record<string, unknown>), cancelled: true };
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const payMatch = url.match(/^https:\/\/api\.minepi\.com\/v2\/payments\/([^/]+)$/);
      if (payMatch) {
        if (opts.status502) return new Response('{}', { status: 502 });
        const payment = opts.payments[decodeURIComponent(payMatch[1])];
        if (!payment) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify(payment), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.startsWith('/api/')) {
        return worker.fetch(new Request('https://potcheck.test' + url, init), env);
      }
      return new Response('unexpected ' + url, { status: 500 });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = orig;
    }
  }

  async function sessionFor(accessToken: string, env: Record<string, unknown>): Promise<string> {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accessToken }),
      }),
      env
    );
    const data = (await res.json()) as { sessionToken: string };
    return data.sessionToken;
  }

  it('does not enable checkout or payment endpoints when both secrets are set without PAID_UNLOCKS_ENABLED=true', async () => {
    const sdk = await import('../utils/piSdk.ts');
    const disabledVariants = [
      secretsOnlyEnv,
      { ...secretsOnlyEnv, PAID_UNLOCKS_ENABLED: 'false' },
      { ...secretsOnlyEnv, PAID_UNLOCKS_ENABLED: '1' },
      { ...secretsOnlyEnv, PAID_UNLOCKS_ENABLED: '' },
    ];

    for (const disabledEnv of disabledVariants) {
      const statusRes = await worker.fetch(new Request('https://potcheck.test/api/pegpay/checkout-status'), disabledEnv);
      assert.equal(statusRes.status, 200);
      const statusData = (await statusRes.json()) as { checkoutEnabled: boolean; paidUnlocksEnabled: boolean };
      assert.equal(statusData.checkoutEnabled, false);
      assert.equal(statusData.paidUnlocksEnabled, false);

      await withMockedPi(disabledEnv, { users: { 'tok-payer': { uid: 'payer-1', username: 'alice' } }, payments: {} }, async () => {
        assert.equal(await sdk.fetchCheckoutEnabled(), false);
        const session = await sessionFor('tok-payer', disabledEnv);
        const headers = { 'content-type': 'application/json', Authorization: 'Bearer ' + session };

        // GET /api/pegpay/quote returns display price only, never a signed quoteToken
        const getQuoteRes = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/quote?sku=home_shelf_pass', { headers: { Authorization: 'Bearer ' + session } }),
          disabledEnv
        );
        assert.equal(getQuoteRes.status, 200);
        const getQuoteData = (await getQuoteRes.json()) as { quoteToken?: string };
        assert.equal(getQuoteData.quoteToken, undefined);

        // All checkout & payment POST endpoints fail closed with 503
        const postQuote = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/quote', { method: 'POST', headers, body: JSON.stringify({ sku: 'home_shelf_pass' }) }),
          disabledEnv
        );
        assert.equal(postQuote.status, 503);

        const approve = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/approve', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1' }) }),
          disabledEnv
        );
        assert.equal(approve.status, 503);

        const complete = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/complete', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1', txid: 'tx_1' }) }),
          disabledEnv
        );
        assert.equal(complete.status, 503);

        const verify = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/verify', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1', sku: 'home_shelf_pass' }) }),
          disabledEnv
        );
        assert.equal(verify.status, 503);

        const restore = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/restore', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1' }) }),
          disabledEnv
        );
        assert.equal(restore.status, 503);

        const paymentStatus = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/payment-status', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1' }) }),
          disabledEnv
        );
        assert.equal(paymentStatus.status, 503);
        const psData = (await paymentStatus.json()) as { clear: boolean };
        assert.equal(psData.clear, false);

        const cancel = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/cancel', { method: 'POST', headers, body: JSON.stringify({ paymentId: 'pay_1' }) }),
          disabledEnv
        );
        assert.equal(cancel.status, 503);
      });
    }

    // Only setting PAID_UNLOCKS_ENABLED=true alongside both secrets enables checkout
    const enabledStatus = await worker.fetch(new Request('https://potcheck.test/api/pegpay/checkout-status'), enabledEnv);
    assert.equal(((await enabledStatus.json()) as { checkoutEnabled: boolean }).checkoutEnabled, true);
  });

  it('prevents a second payment when an archived payment later completes', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      const ledger: { users: Record<string, { uid: string; username: string }>; payments: Record<string, Record<string, unknown>> } = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'alice' } },
        payments: {},
      };
      await withMockedPi(enabledEnv, ledger, async () => {
        const session = await sessionFor('tok-payer', enabledEnv);
        // Get a real signed quote so later completion can be restored & verified
        const quoteRes = await worker.fetch(
          new Request('https://potcheck.test/api/pegpay/quote', {
            method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + session },
            body: JSON.stringify({ sku: 'home_shelf_pass' }),
          }),
          enabledEnv
        );
        const quote = (await quoteRes.json()) as { piAmount: number; quoteToken: string };

        // Step 1: payment starts awaiting approval and gets archived
        ledger.payments.pay_archived_complete = {
          identifier: 'pay_archived_complete',
          user_uid: 'payer-1',
          amount: quote.piAmount,
          created_at: new Date().toISOString(),
          metadata: { app: 'potcheck', sku: 'home_shelf_pass', quoteToken: quote.quoteToken },
          status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
          transaction: null,
        };
        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_archived_complete', txid: '', sku: 'home_shelf_pass', state: 'open' });
        assert.equal(await sdk.reconcilePendingPayment('pay_archived_complete', session), 'kept');
        assert.equal(storedRecords(store)[0]?.archived, true);
        assert.equal(sdk.isPayBlockedByPendingPayment(), false);

        // Step 2: the archived payment later completes on Pi
        ledger.payments.pay_archived_complete.status = {
          developer_approved: true,
          transaction_verified: true,
          developer_completed: true,
          cancelled: false,
          user_cancelled: false,
        };
        ledger.payments.pay_archived_complete.transaction = { txid: 'tx_later_done', verified: true };

        // Step 3: before starting a new payment, rechecking detects completion and prevents a second payment (even with confirmation flag)
        const preflight = await sdk.prepareForNewPayment(session, { allowUnpaidArchivedConfirmation: true });
        assert.equal(preflight.allowed, false);
        assert.equal(preflight.reason, 'already_completed');
        assert.equal(preflight.restored, true);
        assert.equal(preflight.sku, 'home_shelf_pass');
        assert.ok(preflight.token);
        assert.equal(JSON.parse(store.get('potcheck.entitlement.tokens') || '[]').length, 1);
      });
    });
  });

  it('cancels an archived awaiting-approval payment on the server before allowing a new payment, or warns if cancel fails', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      let cancelCalls = 0;
      const ledger: { users: Record<string, { uid: string; username: string }>; payments: Record<string, Record<string, unknown>> } = {
        users: { 'tok-payer': { uid: 'payer-1', username: 'alice' } },
        payments: {
          pay_wait: {
            identifier: 'pay_wait',
            user_uid: 'payer-1',
            status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
            transaction: null,
          },
        },
      };

      // Case A: cancel succeeds -> cleared and allowed
      await withMockedPi(enabledEnv, { ...ledger, onCancel: () => { cancelCalls += 1; } }, async () => {
        const session = await sessionFor('tok-payer', enabledEnv);
        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_wait', txid: '', sku: 'home_shelf_pass', state: 'open' });
        await sdk.reconcilePendingPayment('pay_wait', session);
        assert.equal(storedRecords(store)[0]?.archived, true);

        const preflight = await sdk.prepareForNewPayment(session);
        assert.equal(cancelCalls, 1);
        assert.equal(preflight.allowed, true);
        assert.equal(storedRecords(store).length, 0);
      });

      // Case B: cancel fails -> blocks a new payment, even if the user confirms
      sdk.resetPendingPaymentMemory();
      ledger.payments.pay_wait2 = {
        identifier: 'pay_wait2',
        user_uid: 'payer-1',
        status: { developer_approved: false, transaction_verified: false, developer_completed: false, cancelled: false, user_cancelled: false },
        transaction: null,
      };
      await withMockedPi(enabledEnv, { ...ledger, cancelFails: true }, async () => {
        const session = await sessionFor('tok-payer', enabledEnv);
        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_wait2', txid: '', sku: 'home_shelf_pass', state: 'open' });
        await sdk.reconcilePendingPayment('pay_wait2', session);
        assert.equal(storedRecords(store)[0]?.archived, true);

        const firstCheck = await sdk.prepareForNewPayment(session);
        assert.equal(firstCheck.allowed, false);
        assert.notEqual(firstCheck.needsConfirmation, true);
        assert.equal(firstCheck.reason, 'archived_unpaid_warning');
        assert.equal(storedRecords(store)[0]?.paymentId, 'pay_wait2');

        // Confirmation no longer overrides an unresolved earlier payment.
        const confirmedCheck = await sdk.prepareForNewPayment(session, { allowUnpaidArchivedConfirmation: true });
        assert.equal(confirmedCheck.allowed, false);
        assert.equal(storedRecords(store)[0]?.paymentId, 'pay_wait2');
      });
    });
  });

  it('warns on archived 404 payments and fails closed when the server cannot verify archived payment status', async () => {
    const sdk = await import('../utils/piSdk.ts');
    sdk.resetPendingPaymentMemory();
    await withWindow(async (store) => {
      const users = { 'tok-payer': { uid: 'payer-1', username: 'alice' } };

      // Archived 404 payment -> blocks a new payment
      await withMockedPi(enabledEnv, { users, payments: {} }, async () => {
        const session = await sessionFor('tok-payer', enabledEnv);
        sdk.setActivePaymentUser('payer-1');
        sdk.rememberPendingPayment({ paymentId: 'pay_404', txid: '', sku: 'home_shelf_pass', state: 'open' });
        await sdk.reconcilePendingPayment('pay_404', session);
        assert.equal(storedRecords(store)[0]?.archived, true);

        const warn = await sdk.prepareForNewPayment(session);
        assert.equal(warn.allowed, false);
        assert.notEqual(warn.needsConfirmation, true);
        assert.equal(warn.reason, 'archived_unpaid_warning');

        // A Pi 404 is not a confirmed cancellation, so confirmation cannot start a new payment.
        const confirmed = await sdk.prepareForNewPayment(session, { allowUnpaidArchivedConfirmation: true });
        assert.equal(confirmed.allowed, false);
        assert.equal(storedRecords(store)[0]?.paymentId, 'pay_404');
      });

      // Server cannot verify status (502) -> fails closed even if allowUnpaidArchivedConfirmation is true
      await withMockedPi(enabledEnv, { users, payments: {}, status502: true }, async () => {
        const session = await sessionFor('tok-payer', enabledEnv);
        const failClosed = await sdk.prepareForNewPayment(session, { allowUnpaidArchivedConfirmation: true });
        assert.equal(failClosed.allowed, false);
        assert.equal(failClosed.reason, 'verification_failed');
        assert.notEqual(failClosed.needsConfirmation, true);
      });
    });
  });
});
