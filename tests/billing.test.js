import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBillingQueue, resolveEffectiveMaxItems, sanitizeRequestId } from '../src/billing.js';
import { BillingError, PaymentRequiredError, ValidationError } from '../src/errors.js';

describe('Serialized fail-closed billing queue', () => {
  it('validates Standby preconditions (onCharge and sanitized x-actor-request-id)', () => {
    assert.equal(sanitizeRequestId('req_123:abc-4.5'), 'req_123:abc-4.5');
    assert.equal(sanitizeRequestId('bad id with spaces'), undefined);
    assert.equal(sanitizeRequestId('bad$id!'), undefined);
    assert.equal(sanitizeRequestId(''), undefined);

    assert.throws(
      () => createBillingQueue({ isStandby: true, requestId: 'req-1' }),
      BillingError,
    );
    assert.throws(
      () =>
        createBillingQueue({
          isStandby: true,
          requestId: 'invalid id!',
          onCharge: async () => ({ chargedCount: 1 }),
        }),
      ValidationError,
    );
    assert.throws(
      () =>
        createBillingQueue({
          isStandby: true,
          onCharge: async () => ({ chargedCount: 1 }),
        }),
      ValidationError,
    );
  });

  it('serializes concurrent charge calls with unique idempotencyKey and requestId', async () => {
    const events = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const queue = createBillingQueue({
      maxItems: 10,
      requestId: 'req-abc',
      scope: 'rest',
      onCharge: async (ctx) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        events.push(ctx);
        inFlight -= 1;
        return { chargedCount: ctx.count, eventChargeLimitReached: false };
      },
    });

    const results = await Promise.all([
      queue.chargeProducts(4, 'store-a.com'),
      queue.chargeProducts(4, 'store-b.com'),
      queue.chargeProducts(4, 'store-c.com'),
    ]);

    assert.equal(maxInFlight, 1, 'Billing queue must serialize charge calls');
    assert.equal(
      results.reduce((s, r) => s + r.deliverableCount, 0),
      10,
      'Must never overshoot maxItems',
    );
    const keys = events.map((e) => e.idempotencyKey);
    assert.equal(new Set(keys).size, keys.length, 'Every idempotencyKey must be unique');
    for (const ev of events) {
      assert.equal(ev.requestId, 'req-abc');
      assert.match(ev.idempotencyKey, /req-abc:rest:product-record:\d+/);
    }
  });

  it('fails closed on missing, undefined, or non-finite chargedCount responses', async () => {
    for (const badRes of [undefined, null, {}, { chargedCount: NaN }, { chargedCount: '5' }]) {
      const q = createBillingQueue({
        maxItems: 10,
        onCharge: async () => badRes,
      });
      await assert.rejects(() => q.chargeProducts(3, 'shop.com'), BillingError);
      assert.equal(q.getStats().productsCharged, 0);
      assert.equal(q.getStats().productsDelivered, 0);
      assert.equal(q.hasFatalError(), true);
    }
  });

  it('sets actorStartCharged only after confirmed success and propagates thrown errors', async () => {
    const q = createBillingQueue({
      maxItems: 10,
      onCharge: async () => {
        throw new Error('network down');
      },
    });
    await assert.rejects(() => q.chargeActorStart(), BillingError);
    assert.equal(q.getStats().actorStartCharged, false);
    assert.equal(q.isChargeLimitReached(), true);
  });

  it('prevents uncharged leaks when eventChargeLimitReached is true or chargedCount is partial/zero', async () => {
    let calls = 0;
    const queue = createBillingQueue({
      maxItems: 100,
      onCharge: async ({ count }) => {
        calls += 1;
        if (calls === 1) return { chargedCount: Math.min(2, count), eventChargeLimitReached: true };
        return { chargedCount: count, eventChargeLimitReached: false };
      },
    });

    const r1 = await queue.chargeProducts(5, 'shop.com');
    assert.equal(r1.deliverableCount, 2);
    assert.equal(r1.chargeLimitReached, true);

    const r2 = await queue.chargeProducts(5, 'shop2.com');
    assert.equal(r2.deliverableCount, 0);
    assert.equal(calls, 1, 'Must not call onCharge again after limit latch');

    const stats = queue.getStats();
    assert.equal(stats.productsCharged, 2);
    assert.equal(stats.productsDelivered, 2);
    assert.equal(stats.droppedUncharged, 8);
  });

  it('tracks unbilled sitemap stubs on a separate cap (never starving billable records) and handles NaN maxItems', async () => {
    const nanQ = createBillingQueue({ maxItems: NaN });
    assert.ok(Number.isFinite(nanQ.getStats().maxItems) && nanQ.getStats().maxItems > 0);

    let calls = 0;
    let metaCalls = 0;
    const queue = createBillingQueue({
      maxItems: 5,
      requestId: 'req-meta',
      onCharge: async (ctx) => {
        calls += 1;
        if (ctx.eventName === 'store-meta') {
          metaCalls += 1;
          return metaCalls === 1
            ? { chargedCount: 1, eventChargeLimitReached: false }
            : { chargedCount: 0, eventChargeLimitReached: true };
        }
        if (ctx.eventName === 'product-record') {
          return { chargedCount: ctx.count, eventChargeLimitReached: false };
        }
        return { chargedCount: 0, eventChargeLimitReached: true };
      },
    });

    const unbilled = await queue.reserveUnbilled(5);
    assert.equal(unbilled.deliverableCount, 5);
    assert.equal(calls, 0, 'reserveUnbilled must never invoke onCharge');
    assert.equal(queue.getStats().unbilledSitemapStubs, 5);
    assert.equal(queue.getRemainingBudget(), 5, 'Unbilled stubs must NOT starve billable maxItems budget');

    const billed = await queue.chargeProducts(5, 'real-store.com');
    assert.equal(billed.deliverableCount, 5);
    assert.equal(queue.getStats().productsCharged, 5);

    const metaOk = await queue.chargeStoreMeta('allbirds.com');
    assert.equal(metaOk.charged, true);
    assert.equal(queue.getStats().storeMetaCharged, 1);

    await assert.rejects(() => queue.chargeStoreMeta('other.com'), PaymentRequiredError);
  });

  it('applies conservative free-tier cap in multi-tenant Standby', () => {
    const capped = resolveEffectiveMaxItems(500, {
      isStandby: true,
      env: { APIFY_USER_IS_PAYING: 'false' },
      hardMax: 250,
    });
    assert.equal(capped, 100);

    const paid = resolveEffectiveMaxItems(200, {
      isStandby: true,
      env: { APIFY_USER_IS_PAYING: 'true' },
      hardMax: 250,
    });
    assert.equal(paid, 200);
  });
});
