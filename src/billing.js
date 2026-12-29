import crypto from 'node:crypto';
import { LIMITS, PPE_EVENTS, PPE_PRICES_USD } from './config.js';
import { BillingError, PaymentRequiredError, ValidationError } from './errors.js';

const REQUEST_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Strictly validate/sanitize an Apify Standby `x-actor-request-id`.
 * Returns trimmed valid string or `undefined` if missing/invalid.
 */
export function sanitizeRequestId(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!REQUEST_ID_REGEX.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Determine effective maxItems cap applying conservative free-tier limit in multi-tenant Standby.
 */
export function resolveEffectiveMaxItems(
  requested,
  { isStandby = false, env = process.env, hardMax = LIMITS.MAX_ITEMS } = {},
) {
  const isFreeTier = isStandby && String(env.APIFY_USER_IS_PAYING || '').toLowerCase() === 'false';
  const configuredFreeCap = Number(env.FREE_TIER_MAX_ITEMS) || LIMITS.FREE_TIER_MAX_ITEMS_STANDBY;
  const effectiveCap = isFreeTier ? Math.min(hardMax, configuredFreeCap) : hardMax;
  const raw = Number(requested);
  const base =
    Number.isFinite(raw) && raw > 0
      ? Math.trunc(raw)
      : Math.min(LIMITS.DEFAULT_MAX_ITEMS, effectiveCap);
  return Math.max(1, Math.min(base, effectiveCap));
}

function classifyThrownBillingError(err) {
  if (err instanceof PaymentRequiredError || err instanceof BillingError) {
    return err;
  }
  if (
    err?.statusCode === 402 ||
    err?.type === 'charge-limit-reached' ||
    /charge.?limit/i.test(err?.message || '')
  ) {
    return new PaymentRequiredError(err?.message || 'Apify Actor charge limit reached.');
  }
  return new BillingError(
    `Billing charge failed: ${err?.message || err}`,
    502,
    { originalCode: err?.code },
  );
}

/**
 * Multi-tenant safe, strictly fail-closed, serialized Pay-Per-Event (PPE) billing queue.
 *
 * Guarantees:
 * - In Standby mode (`isStandby: true`), requires `onCharge` AND a valid `requestId` pre-work.
 * - All `onCharge` calls are serialized through an internal promise chain.
 * - Every charge call passes a unique `idempotencyKey` containing `${idx}` and `requestId`.
 * - Missing, undefined, non-object, or non-finite `chargedCount` responses fail CLOSED (`0` cleared).
 * - `actorStartCharged` is set ONLY after confirmed charge success.
 * - Thrown charge errors latch `fatalError` and rethrow `BillingError` / `PaymentRequiredError`.
 * - Unhydrated `sitemap_fallback` stubs are tracked separately via `reserveUnbilled()` without charging.
 */
export function createBillingQueue(opts = {}) {
  const isStandby = Boolean(opts.isStandby);
  const rawMaxItems =
    opts.maxItems === undefined || opts.maxItems === null
      ? LIMITS.DEFAULT_MAX_ITEMS
      : Number(opts.maxItems);
  const maxItems = Number.isFinite(rawMaxItems)
    ? Math.max(0, Math.trunc(rawMaxItems))
    : LIMITS.DEFAULT_MAX_ITEMS;
  const rawMaxStubs =
    opts.maxUnbilledStubs === undefined || opts.maxUnbilledStubs === null
      ? maxItems
      : Number(opts.maxUnbilledStubs);
  const maxUnbilledStubs = Number.isFinite(rawMaxStubs)
    ? Math.max(0, Math.trunc(rawMaxStubs))
    : maxItems;
  const rawRequestId = opts.requestId;
  const requestId = sanitizeRequestId(rawRequestId);
  const onCharge = typeof opts.onCharge === 'function' ? opts.onCharge : null;

  if (isStandby) {
    if (!onCharge) {
      throw new BillingError('Standby mode requires a configured billing handler (onCharge).', 500);
    }
    if (!requestId) {
      throw new ValidationError(
        'Missing or invalid x-actor-request-id header in Standby mode (expected /^[A-Za-z0-9._:-]{1,128}$/).',
      );
    }
  }

  const keyPrefix = opts.keyPrefix || requestId || crypto.randomUUID();
  const scope = opts.scope || 'batch';

  let chain = Promise.resolve();
  let chargeSeq = 0;
  let actorStartCharged = false;
  let productsCharged = 0;
  let storeMetaCharged = 0;
  let unbilledSitemapStubs = 0;
  let productsDelivered = 0;
  let droppedUncharged = 0;
  let chargeLimitReached = false;
  /** @type {BillingError | PaymentRequiredError | null} */
  let fatalError = null;

  function enqueue(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  function makePayload(eventName, count, idx) {
    const payload = {
      eventName,
      count,
      idempotencyKey: `${keyPrefix}:${scope}:${eventName}:${idx}`,
    };
    if (requestId) {
      payload.requestId = requestId;
    }
    return payload;
  }

  function parseFailClosedChargedCount(res, requested) {
    const hitLimit = res?.eventChargeLimitReached === true;
    const hasValidCount =
      res !== null &&
      typeof res === 'object' &&
      typeof res.chargedCount === 'number' &&
      Number.isFinite(res.chargedCount);

    if (!hasValidCount) {
      // Fail closed: missing/malformed charge confirmation => 0 cleared
      return { cleared: 0, hitLimit: true, malformed: true };
    }

    const cleared = Math.max(0, Math.min(requested, Math.trunc(res.chargedCount)));
    return { cleared, hitLimit: hitLimit || cleared === 0, malformed: false };
  }

  async function chargeActorStart() {
    return enqueue(async () => {
      if (fatalError) throw fatalError;
      if (actorStartCharged) return { allowed: !chargeLimitReached, charged: false };
      if (chargeLimitReached) return { allowed: false, charged: false };

      if (!onCharge) {
        actorStartCharged = true;
        return { allowed: true, charged: false };
      }

      const idx = ++chargeSeq;
      let res;
      try {
        res = await onCharge(makePayload(PPE_EVENTS.ACTOR_START, 1, idx));
      } catch (err) {
        fatalError = classifyThrownBillingError(err);
        chargeLimitReached = true;
        throw fatalError;
      }

      const { cleared, hitLimit, malformed } = parseFailClosedChargedCount(res, 1);
      if (malformed) {
        chargeLimitReached = true;
        fatalError = new BillingError('Malformed actor-start charge response; failing closed.', 502);
        throw fatalError;
      }
      if (cleared >= 1) {
        actorStartCharged = true;
      }
      if (hitLimit) {
        chargeLimitReached = true;
      }
      return { allowed: cleared >= 1 && !hitLimit, charged: cleared >= 1 };
    });
  }

  /**
   * Charge for a batch of valid FULL/HYDRATED Shopify products inside the serialized queue.
   * Returns exact `deliverableCount` cleared for emission/pushData.
   */
  async function chargeProducts(requestedCount, label = '') {
    return enqueue(async () => {
      if (fatalError) throw fatalError;

      const wantRaw = Math.max(0, Math.trunc(Number(requestedCount) || 0));
      if (wantRaw === 0) {
        return { deliverableCount: 0, chargeLimitReached };
      }

      const remaining = Math.max(0, maxItems - productsCharged);
      if (chargeLimitReached || remaining === 0) {
        if (chargeLimitReached) droppedUncharged += wantRaw;
        return { deliverableCount: 0, chargeLimitReached, budgetExhausted: remaining === 0 };
      }

      const count = Math.min(wantRaw, remaining);

      if (!onCharge) {
        productsDelivered += count;
        productsCharged += count;
        return {
          deliverableCount: count,
          chargeLimitReached: false,
          budgetExhausted: productsCharged >= maxItems,
        };
      }

      const idx = ++chargeSeq;
      const suffix = label ? `${idx}-${sanitizeKeyPart(label)}` : String(idx);
      let res;
      try {
        res = await onCharge(makePayload(PPE_EVENTS.PRODUCT_RECORD, count, suffix));
      } catch (err) {
        fatalError = classifyThrownBillingError(err);
        chargeLimitReached = true;
        droppedUncharged += count;
        throw fatalError;
      }

      const { cleared, hitLimit, malformed } = parseFailClosedChargedCount(res, count);
      if (malformed) {
        chargeLimitReached = true;
        droppedUncharged += count;
        fatalError = new BillingError('Malformed product-record charge response; failing closed.', 502);
        throw fatalError;
      }

      if (hitLimit) {
        chargeLimitReached = true;
      }
      if (cleared < count) {
        droppedUncharged += count - cleared;
      }

      productsDelivered += cleared;
      productsCharged += cleared;

      return {
        deliverableCount: cleared,
        chargeLimitReached,
        budgetExhausted: productsCharged >= maxItems,
      };
    });
  }

  /**
   * Reserve slots from a separate unbilled-stub cap so free `sitemap_fallback` stubs
   * from one store NEVER starve billable `products_json` records on subsequent stores.
   */
  async function reserveUnbilled(requestedCount) {
    return enqueue(async () => {
      if (fatalError) throw fatalError;
      const wantRaw = Math.max(0, Math.trunc(Number(requestedCount) || 0));
      if (wantRaw === 0) return { deliverableCount: 0 };
      const remainingStubs = Math.max(0, maxUnbilledStubs - unbilledSitemapStubs);
      const count = Math.min(wantRaw, remainingStubs);
      productsDelivered += count;
      unbilledSitemapStubs += count;
      return { deliverableCount: count, stubCapExhausted: unbilledSitemapStubs >= maxUnbilledStubs };
    });
  }

  /**
   * Charge a single `store-meta` PPE event for Standby `/v1/store` or `get_shopify_store_meta`.
   */
  async function chargeStoreMeta(label = '') {
    return enqueue(async () => {
      if (fatalError) throw fatalError;
      if (chargeLimitReached) {
        throw new PaymentRequiredError('Apify Actor charge limit reached for store metadata lookup.');
      }

      if (!onCharge) {
        storeMetaCharged += 1;
        return { charged: false };
      }

      const idx = ++chargeSeq;
      const suffix = label ? `${idx}-${sanitizeKeyPart(label)}` : String(idx);
      let res;
      try {
        res = await onCharge(makePayload(PPE_EVENTS.STORE_META, 1, suffix));
      } catch (err) {
        fatalError = classifyThrownBillingError(err);
        chargeLimitReached = true;
        throw fatalError;
      }

      const { cleared, hitLimit, malformed } = parseFailClosedChargedCount(res, 1);
      if (malformed) {
        chargeLimitReached = true;
        fatalError = new BillingError('Malformed store-meta charge response; failing closed.', 502);
        throw fatalError;
      }
      if (cleared < 1) {
        chargeLimitReached = true;
        throw new PaymentRequiredError('Apify Actor charge limit reached before returning store metadata.');
      }
      if (hitLimit) {
        chargeLimitReached = true;
      }
      storeMetaCharged += 1;
      return { charged: true };
    });
  }

  return {
    chargeActorStart,
    chargeProducts,
    reserveUnbilled,
    chargeStoreMeta,
    isChargeLimitReached: () => chargeLimitReached,
    isBudgetExhausted: () => chargeLimitReached || Boolean(fatalError) || productsCharged >= maxItems,
    hasFatalError: () => Boolean(fatalError),
    getFatalError: () => fatalError,
    getRemainingBudget: () =>
      chargeLimitReached || fatalError ? 0 : Math.max(0, maxItems - productsCharged),
    getStats: () => ({
      maxItems,
      maxUnbilledStubs,
      actorStartCharged,
      productsCharged,
      storeMetaCharged,
      unbilledSitemapStubs,
      productsDelivered,
      droppedUncharged,
      chargeLimitReached,
      estimatedChargeUsd: Number(
        (
          (actorStartCharged ? PPE_PRICES_USD[PPE_EVENTS.ACTOR_START] : 0) +
          productsCharged * PPE_PRICES_USD[PPE_EVENTS.PRODUCT_RECORD] +
          storeMetaCharged * PPE_PRICES_USD[PPE_EVENTS.STORE_META]
        ).toFixed(6),
      ),
    }),
  };
}

function sanitizeKeyPart(val) {
  return String(val || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
