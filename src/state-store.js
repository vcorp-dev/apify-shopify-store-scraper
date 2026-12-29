import { LIMITS } from './config.js';
import { ValidationError } from './errors.js';

export const STATE_KEY_REGEX = /^[a-zA-Z0-9!_.'()-]{1,128}$/;

export const RESERVED_STATE_KEYS = new Set([
  'RUN_SUMMARY',
  'STORE_SUMMARIES',
  'INPUT',
  'OUTPUT',
]);

/**
 * Validate a `stateKey` against Apify KV store key constraints and reserved record names.
 * Rejects `"."`, `".."`, illegal characters, and reserved record keys.
 * Returns normalized trimmed key or `null` if omitted/empty.
 */
export function validateStateKey(rawKey) {
  if (rawKey === null || rawKey === undefined) return null;
  if (typeof rawKey !== 'string') {
    throw new ValidationError('`stateKey` must be a string.');
  }
  const trimmed = rawKey.trim();
  if (!trimmed) return null;

  if (trimmed === '.' || trimmed === '..') {
    throw new ValidationError(`Invalid stateKey "${trimmed}": "." and ".." are not allowed.`);
  }
  if (!STATE_KEY_REGEX.test(trimmed)) {
    throw new ValidationError(
      `Invalid stateKey "${trimmed}". Allowed characters: a-zA-Z0-9!-_.'() (max 128 chars).`,
    );
  }
  if (RESERVED_STATE_KEYS.has(trimmed.toUpperCase())) {
    throw new ValidationError(
      `stateKey "${trimmed}" is reserved (${[...RESERVED_STATE_KEYS].join(', ')}).`,
    );
  }
  return trimmed;
}

/**
 * Compute consistent incremental state ID for a product record.
 * Keys primarily on normalized lowercase `handle` so `/products.json` and `sitemap_fallback`
 * always map to the same record without duplicate entries.
 */
export function makeProductStateId(product) {
  const handle = typeof product?.handle === 'string' ? product.handle.trim().toLowerCase() : '';
  if (handle) {
    return `${product.storeDomain}:handle:${handle}`;
  }
  const idPart = product?.productId || product?.title || 'unknown';
  return `${product.storeDomain}:id:${String(idPart).trim().toLowerCase()}`;
}

/**
 * Create an incremental price & stock change monitor backed by a persistent KV store (`getValue`/`setValue`).
 *
 * Guarantees:
 * - Uses null-prototype maps (`Object.create(null)`) for `previous`/`next` (prototype-pollution safe).
 * - If loading previous state throws a transient error, sets `readFailed = true` and disables `save()`
 *   so historical snapshots are never overwritten/wiped.
 * - `classify(product)` is PURE (read-only against `previous`) — never mutates `next` or `diffCounts`.
 * - `commit(product, diffResult)` must be called STRICTLY on cleared/emitted products after billing + pushData succeed.
 * - Never overwrites non-null `priceMin`, `priceMax`, or `available` with `null`.
 */
export async function createChangeMonitor(options = {}) {
  const stateKey = validateStateKey(options.stateKey);
  const onlyChanged = Boolean(options.onlyChanged && stateKey);
  const maxEntries = Math.max(100, Number(options.maxEntries) || LIMITS.MAX_STATE_ENTRIES);
  const getValue = typeof options.getValue === 'function' ? options.getValue : null;
  const setValue = typeof options.setValue === 'function' ? options.setValue : null;

  /** @type {Record<string, { priceMin: number | null, priceMax: number | null, available: boolean | null, updatedAt: string | null, seenAt: string }>} */
  const previous = Object.create(null);
  /** @type {Record<string, { priceMin: number | null, priceMax: number | null, available: boolean | null, updatedAt: string | null, seenAt: string }>} */
  const next = Object.create(null);
  let readFailed = false;

  if (stateKey && getValue) {
    try {
      const saved = await getValue(stateKey);
      if (saved && typeof saved === 'object' && saved.items && typeof saved.items === 'object') {
        for (const [k, v] of Object.entries(saved.items)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (v && typeof v === 'object') {
            previous[k] = v;
            next[k] = v;
          }
        }
      }
    } catch {
      // Transient KVS read failure: refuse to overwrite historical state on save()
      readFailed = true;
    }
  }

  const diffCounts = {
    new: 0,
    price_changed: 0,
    restocked: 0,
    out_of_stock: 0,
    unchanged: 0,
  };

  /**
   * Pure classification against `previous` snapshot. Does NOT mutate `next` or `diffCounts`.
   */
  function classify(product) {
    if (!stateKey) {
      return { diffStatus: 'new', shouldEmit: true };
    }

    const key = makeProductStateId(product);
    const prev = previous[key];
    const isSitemapStub = product.source === 'sitemap_fallback';

    let diffStatus;
    if (!prev) {
      diffStatus = 'new';
    } else if (isSitemapStub) {
      diffStatus = 'unchanged';
    } else if (prev.available === false && product.available === true) {
      diffStatus = 'restocked';
    } else if (prev.available === true && product.available === false) {
      diffStatus = 'out_of_stock';
    } else if (
      (typeof prev.priceMin === 'number' &&
        typeof product.priceMin === 'number' &&
        prev.priceMin !== product.priceMin) ||
      (typeof prev.priceMax === 'number' &&
        typeof product.priceMax === 'number' &&
        prev.priceMax !== product.priceMax)
    ) {
      diffStatus = 'price_changed';
    } else {
      diffStatus = 'unchanged';
    }

    const shouldEmit = !onlyChanged || diffStatus !== 'unchanged';
    return {
      diffStatus,
      shouldEmit,
      previousPriceMin: prev ? prev.priceMin : undefined,
      previousAvailable: prev ? prev.available : undefined,
    };
  }

  /**
   * Commit a cleared & emitted product into the pending snapshot and update `diffCounts`.
   */
  function commit(product, diffResult) {
    const diffStatus = diffResult?.diffStatus || 'new';
    if (diffCounts[diffStatus] !== undefined) {
      diffCounts[diffStatus] += 1;
    }
    if (!stateKey || readFailed) return;

    const key = makeProductStateId(product);
    const prev = previous[key];
    const isSitemapStub = product.source === 'sitemap_fallback';

    const nextPriceMin =
      !isSitemapStub && typeof product.priceMin === 'number'
        ? product.priceMin
        : prev?.priceMin ?? null;
    const nextPriceMax =
      !isSitemapStub && typeof product.priceMax === 'number'
        ? product.priceMax
        : prev?.priceMax ?? null;
    const nextAvailable =
      !isSitemapStub && typeof product.available === 'boolean'
        ? product.available
        : prev?.available ?? null;

    next[key] = {
      priceMin: nextPriceMin,
      priceMax: nextPriceMax,
      available: nextAvailable,
      updatedAt: product.updatedAt ?? prev?.updatedAt ?? null,
      seenAt: new Date().toISOString(),
    };
  }

  function recordSkippedUnchanged() {
    diffCounts.unchanged += 1;
  }

  async function save() {
    if (!stateKey || !setValue || readFailed) return false;
    const entries = Object.entries(next);
    if (entries.length > maxEntries) {
      entries.sort((a, b) => String(b[1]?.seenAt || '').localeCompare(String(a[1]?.seenAt || '')));
      entries.length = maxEntries;
    }
    const items = Object.create(null);
    for (const [k, v] of entries) {
      items[k] = v;
    }
    await setValue(stateKey, {
      version: 1,
      updatedAt: new Date().toISOString(),
      count: entries.length,
      items,
    });
    return true;
  }

  return {
    enabled: Boolean(stateKey),
    onlyChanged,
    stateKey,
    isReadFailed: () => readFailed,
    classify,
    commit,
    recordSkippedUnchanged,
    save,
    getDiffCounts: () => ({ ...diffCounts }),
  };
}
