import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  addPlant,
  buildIcs,
  emptyShelf,
  isFertilizeDue,
  isWaterDue,
  logCare,
  planTripCoverage,
  plantsDueTwice,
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
  plantsToSitterCards,
} from '../utils/shareLinks.ts';
import { createPegPayQuote, formatPiOnly, hasHomeShelf, hasSitterSeason, PEGPAY_PRODUCTS } from '../utils/pegpay.ts';
import { getPiInitConfig, isPiSandbox } from '../utils/piSdk.ts';
import worker from '../../pages/_worker.js';

const today = '2026-12-27';

function shelfWithTwoDue() {
  let state = emptyShelf();
  state = addPlant(state, { name: 'Pothos', room: 'Kitchen', waterEveryDays: 7, fertilizeEveryDays: 30 });
  state = addPlant(state, { name: 'Fern', room: 'Kitchen', waterEveryDays: 3, fertilizeEveryDays: 21 });
  state = {
    ...state,
    plants: state.plants.map((p, i) => ({
      ...p,
      lastWateredAt: i === 0 ? '2026-12-18T09:00:00' : '2026-12-26T09:00:00',
      lastFertilizedAt: i === 0 ? '2026-11-20T09:00:00' : '2026-12-20T09:00:00',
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

describe('encoded sitter links', () => {
  it('round-trips a sitter shelf and rejects damaged codes', () => {
    const state = shelfWithTwoDue();
    const encoded = encodeSitterPayload({
      v: 1,
      kind: 'sitter',
      label: 'Weekend sitter',
      expiresAt: '2027-01-03',
      createdAt: '2026-12-27T10:00:00',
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
      items: [{ plantId: state.plants[0].id, kind: 'water', action: 'done', at: '2026-12-28T09:00:00', by: 'Sam' }],
    });
    const decodedReport = decodeCareReport(report);
    assert.equal(decodedReport?.items[0].by, 'Sam');
    assert.equal(decodeCareReport('%%%'), null);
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

describe('worker fail-closed payments and headers', () => {
  const assets = {
    fetch: async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === '/index.html' || url.pathname === '/') {
        return new Response('<html>PotCheck</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } });
    },
  };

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

  it('refuses to verify payment when Pi API key is absent', async () => {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paymentId: 'pay_1', sku: 'home_shelf_pass', piAmount: 50 }),
      }),
      { ASSETS: assets }
    );
    assert.equal(res.status, 503);
    const data = await res.json();
    assert.equal(data.verified, false);
  });

  it('does not unlock from a forged entitlement token', async () => {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/pegpay/entitlement', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tokens: ['forged.token'] }),
      }),
      { ASSETS: assets, PI_API_KEY: 'test-secret' }
    );
    const data = await res.json();
    assert.deepEqual(data.skus, []);
  });

  it('rejects email login fields', async () => {
    const res = await worker.fetch(
      new Request('https://potcheck.test/api/auth/pi', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.c', password: 'x' }),
      }),
      {}
    );
    assert.equal(res.status, 400);
  });
});
