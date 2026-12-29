import { LIMITS } from './config.js';
import { createBillingQueue, resolveEffectiveMaxItems } from './billing.js';
import {
  BillingError,
  FetchError,
  PaymentRequiredError,
  SsrfBlockedError,
  ValidationError,
} from './errors.js';
import { safeFetchData } from './fetcher.js';
import { matchesProductFilters } from './filters.js';
import {
  normalizeCollectionHandle,
  normalizeProduct,
  normalizeStoreInput,
  parseProductSitemap,
  parseSitemapIndex,
} from './normalize.js';
import { createChangeMonitor } from './state-store.js';

function isJsonStatusOk(res) {
  return res && res.statusCode === 200 && !res.skippedBody && res.text.trim().length > 0;
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isNearDeadline(deadlineAt) {
  return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt - 1_000;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function fetchEndpoint(url, fetchImpl, opts) {
  try {
    const res = await fetchImpl(url, opts);
    return { ok: true, res };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, blocked: true, error: err.message };
    }
    return {
      ok: false,
      blocked: false,
      error: err?.message || String(err),
      statusCode: err?.statusCode || 502,
    };
  }
}

/**
 * Fetch Shopify `/meta.json` and `/collections.json` for a store origin.
 */
async function fetchStoreMetaForOrigin(origin, fetchImpl, baseFetchOpts) {
  const metaOut = {
    found: false,
    name: null,
    id: null,
    domain: null,
    myshopifyDomain: null,
    currency: null,
    country: null,
    city: null,
    province: null,
    publishedProductsCount: null,
    collectionCount: 0,
    collections: [],
    blocked: false,
    error: null,
  };

  const jsonOpts = { ...baseFetchOpts, accept: 'application/json' };
  const [metaCall, colCall] = await Promise.all([
    fetchEndpoint(`${origin}/meta.json`, fetchImpl, jsonOpts),
    fetchEndpoint(`${origin}/collections.json?limit=${LIMITS.PRODUCTS_PAGE_SIZE}`, fetchImpl, jsonOpts),
  ]);

  if (metaCall.blocked || colCall.blocked) {
    metaOut.blocked = true;
    metaOut.error = metaCall.error || colCall.error;
    return metaOut;
  }

  if (metaCall.ok && isJsonStatusOk(metaCall.res)) {
    const data = parseJsonSafe(metaCall.res.text);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const looksLikeShopifyMeta =
        data.currency ||
        data.myshopify_domain ||
        data.name ||
        data.published_products_count !== undefined;
      if (looksLikeShopifyMeta) {
        metaOut.found = true;
        metaOut.id = data.id !== undefined && data.id !== null ? String(data.id) : null;
        metaOut.name = typeof data.name === 'string' ? data.name : null;
        metaOut.domain = typeof data.domain === 'string' ? data.domain : null;
        metaOut.myshopifyDomain =
          typeof data.myshopify_domain === 'string' ? data.myshopify_domain : null;
        metaOut.currency = typeof data.currency === 'string' ? data.currency : null;
        metaOut.country = typeof data.country === 'string' ? data.country : null;
        metaOut.city = typeof data.city === 'string' ? data.city : null;
        metaOut.province = typeof data.province === 'string' ? data.province : null;
        metaOut.publishedProductsCount =
          typeof data.published_products_count === 'number' &&
          Number.isFinite(data.published_products_count)
            ? data.published_products_count
            : null;
      }
    }
  }

  if (colCall.ok && isJsonStatusOk(colCall.res)) {
    const data = parseJsonSafe(colCall.res.text);
    if (data && Array.isArray(data.collections)) {
      metaOut.found = true;
      metaOut.collectionCount = data.collections.length;
      metaOut.collections = data.collections.slice(0, 50).map((c) => ({
        id: c?.id !== undefined && c?.id !== null ? String(c.id) : null,
        handle: typeof c?.handle === 'string' ? c.handle : null,
        title: typeof c?.title === 'string' ? c.title : null,
        productsCount:
          typeof c?.products_count === 'number' && Number.isFinite(c.products_count)
            ? c.products_count
            : null,
        updatedAt: typeof c?.updated_at === 'string' ? c.updated_at : null,
      }));
    }
  }

  return metaOut;
}

/**
 * Compute aggregate pricing, inventory, and vendor analytics strictly from emitted/cleared products.
 */
export function buildStoreSummary({
  storeDomain,
  storeUrl,
  status,
  source,
  products,
  matchedProducts = products.length,
  meta,
  truncated = false,
  rateLimited = false,
  error = null,
}) {
  const prices = [];
  let inStockCount = 0;
  let availKnownCount = 0;
  const vendorCounts = new Map();

  for (const p of products) {
    if (typeof p.priceMin === 'number' && Number.isFinite(p.priceMin)) {
      prices.push(p.priceMin);
    }
    if (typeof p.available === 'boolean') {
      availKnownCount += 1;
      if (p.available) inStockCount += 1;
    }
    if (p.vendor) {
      vendorCounts.set(p.vendor, (vendorCounts.get(p.vendor) || 0) + 1);
    }
  }

  const avgPrice =
    prices.length > 0
      ? Number((prices.reduce((acc, v) => acc + v, 0) / prices.length).toFixed(2))
      : null;
  const minPrice = prices.length > 0 ? Number(Math.min(...prices).toFixed(2)) : null;
  const maxPrice = prices.length > 0 ? Number(Math.max(...prices).toFixed(2)) : null;
  const inStockRate =
    availKnownCount > 0 ? Number(((inStockCount / availKnownCount) * 100).toFixed(1)) : null;

  const topVendors = [...vendorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([vendor, count]) => ({ vendor, count }));

  return {
    storeDomain,
    storeUrl,
    status,
    source: source || null,
    name: meta?.name || null,
    currency: meta?.currency || null,
    country: meta?.country || null,
    city: meta?.city || null,
    myshopifyDomain: meta?.myshopifyDomain || null,
    collectionCount: meta?.collectionCount ?? 0,
    collections: meta?.collections ?? [],
    totalProducts: meta?.publishedProductsCount ?? products.length,
    matchedProducts,
    fetchedProducts: products.length,
    emittedProducts: products.length,
    avgPrice,
    minPrice,
    maxPrice,
    inStockCount,
    inStockRate,
    topVendors,
    truncated: Boolean(truncated),
    rateLimited: Boolean(rateLimited),
    ...(error ? { error } : {}),
  };
}

/**
 * Retrieve store metadata and collections without scraping the full catalog.
 */
export async function getShopifyStoreMeta(rawStore, options = {}) {
  const target = normalizeStoreInput(rawStore);
  if (!target) {
    return buildStoreSummary({
      storeDomain: String(rawStore || ''),
      storeUrl: '',
      status: 'invalid_url',
      source: null,
      products: [],
      meta: null,
      error: `Invalid Shopify store domain or URL: ${rawStore}`,
    });
  }

  const fetchImpl = options.fetchImpl || safeFetchData;
  const baseFetchOpts = {
    timeoutMs: Math.min(
      LIMITS.MAX_TIMEOUT_MS,
      Math.max(LIMITS.MIN_TIMEOUT_MS, Number(options.timeoutMs) || LIMITS.DEFAULT_TIMEOUT_MS),
    ),
    signal: options.signal,
    dnsLookup: options.dnsLookup,
    requestImpl: options.requestImpl,
  };

  let lastMeta = null;
  let workingOrigin = target.storeUrl;

  for (const host of target.hostCandidates) {
    const origin = `${target.protocol}//${host}`;
    const meta = await fetchStoreMetaForOrigin(origin, fetchImpl, baseFetchOpts);
    lastMeta = meta;
    workingOrigin = origin;
    if (meta.blocked) {
      return buildStoreSummary({
        storeDomain: target.storeDomain,
        storeUrl: origin,
        status: 'blocked',
        source: null,
        products: [],
        meta: null,
        error: meta.error,
      });
    }
    if (meta.found) {
      return buildStoreSummary({
        storeDomain: target.storeDomain,
        storeUrl: origin,
        status: 'ok',
        source: 'meta_json',
        products: [],
        meta,
      });
    }
  }

  return buildStoreSummary({
    storeDomain: target.storeDomain,
    storeUrl: workingOrigin,
    status: 'non_shopify',
    source: null,
    products: [],
    meta: lastMeta,
    error: 'Store did not expose Shopify /meta.json or /collections.json.',
  });
}

async function fetchProductsFromJsonApi({
  target,
  collectionHandle,
  maxNeeded,
  fetchImpl,
  baseFetchOpts,
  maxPages,
  deadlineAt,
}) {
  const jsonOpts = { ...baseFetchOpts, accept: 'application/json' };
  let workingOrigin = null;
  let statusCode = 0;
  let blockedError = null;
  let rateLimited = false;
  let truncated = false;
  let lastError = null;
  const rawProducts = [];

  const pathBase = collectionHandle
    ? `/collections/${encodeURIComponent(collectionHandle)}/products.json`
    : '/products.json';

  let firstPageData = null;
  for (const host of target.hostCandidates) {
    if (baseFetchOpts.signal?.aborted || isNearDeadline(deadlineAt)) {
      truncated = true;
      break;
    }
    const origin = `${target.protocol}//${host}`;
    const url = `${origin}${pathBase}?limit=${LIMITS.PRODUCTS_PAGE_SIZE}&page=1`;
    let call = await fetchEndpoint(url, fetchImpl, jsonOpts);

    // One brief retry on HTTP 429 only when Retry-After is explicitly short (<= 3s).
    if (call.ok && call.res.statusCode === 429 && !baseFetchOpts.signal?.aborted && !isNearDeadline(deadlineAt)) {
      const retryAfterRaw = Number(call.res.headers?.['retry-after']);
      if (Number.isFinite(retryAfterRaw) && retryAfterRaw > 0 && retryAfterRaw <= 3) {
        await sleep(retryAfterRaw * 1000, baseFetchOpts.signal);
        call = await fetchEndpoint(url, fetchImpl, jsonOpts);
      }
    }

    if (!call.ok) {
      if (call.blocked) {
        blockedError = call.error;
        break;
      }
      lastError = call.error;
      statusCode = call.statusCode || 502;
      continue;
    }

    statusCode = call.res.statusCode;
    if (statusCode === 429) {
      rateLimited = true;
      workingOrigin = origin;
      lastError = 'HTTP 429 rate limited on /products.json';
      break;
    }

    if (isJsonStatusOk(call.res)) {
      const parsed = parseJsonSafe(call.res.text);
      if (parsed && Array.isArray(parsed.products)) {
        workingOrigin = new URL(call.res.finalUrl || url).origin;
        firstPageData = parsed.products;
        break;
      }
    }
  }

  if (blockedError) {
    return {
      status: 'blocked',
      workingOrigin: target.storeUrl,
      products: [],
      error: blockedError,
      statusCode: 403,
      rateLimited: false,
      truncated: false,
    };
  }

  if (firstPageData === null) {
    return {
      status: rateLimited ? 'rate_limited' : statusCode === 404 ? 'not_found' : 'unavailable',
      workingOrigin: workingOrigin || target.storeUrl,
      products: [],
      error: lastError || `HTTP ${statusCode || 0} on ${pathBase}`,
      statusCode,
      rateLimited,
      truncated,
    };
  }

  rawProducts.push(...firstPageData);

  // Only paginate if page 1 was full (250 items) and caller needs more records
  if (firstPageData.length === LIMITS.PRODUCTS_PAGE_SIZE && rawProducts.length < maxNeeded) {
    for (let page = 2; page <= maxPages; page++) {
      if (baseFetchOpts.signal?.aborted || isNearDeadline(deadlineAt)) {
        truncated = true;
        break;
      }
      if (rawProducts.length >= maxNeeded) break;

      const url = `${workingOrigin}${pathBase}?limit=${LIMITS.PRODUCTS_PAGE_SIZE}&page=${page}`;
      const call = await fetchEndpoint(url, fetchImpl, jsonOpts);
      if (!call.ok || !isJsonStatusOk(call.res)) {
        if (call.ok && call.res.statusCode === 429) {
          rateLimited = true;
          lastError = `HTTP 429 rate limited while paginating page ${page}.`;
        } else {
          lastError = call.ok
            ? `HTTP ${call.res.statusCode} while paginating page ${page}.`
            : call.error;
        }
        truncated = true;
        break;
      }
      const parsed = parseJsonSafe(call.res.text);
      if (!parsed || !Array.isArray(parsed.products) || parsed.products.length === 0) {
        break;
      }
      rawProducts.push(...parsed.products);
      if (parsed.products.length < LIMITS.PRODUCTS_PAGE_SIZE) {
        break;
      }
    }
  }

  return {
    status: 'ok',
    workingOrigin,
    products: rawProducts,
    error: lastError,
    statusCode: 200,
    rateLimited,
    truncated,
  };
}

async function fetchProductsFromSitemap({
  target,
  preferredOrigin,
  maxNeeded,
  fetchImpl,
  baseFetchOpts,
  allowHydrate,
  deadlineAt,
}) {
  const xmlOpts = { ...baseFetchOpts, accept: 'application/xml, text/xml' };
  const candidates = [
    preferredOrigin,
    ...target.hostCandidates.map((h) => `${target.protocol}//${h}`),
  ].filter((v, i, arr) => v && arr.indexOf(v) === i);

  let sitemapOrigin = candidates[0];
  let productSitemapUrls = [];
  let inlineProducts = [];
  let blockedError = null;

  for (const origin of candidates) {
    if (baseFetchOpts.signal?.aborted || isNearDeadline(deadlineAt)) break;
    const idxCall = await fetchEndpoint(`${origin}/sitemap.xml`, fetchImpl, xmlOpts);
    if (!idxCall.ok) {
      if (idxCall.blocked) {
        blockedError = idxCall.error;
        break;
      }
      continue;
    }
    if (idxCall.res.statusCode === 200 && !idxCall.res.skippedBody && idxCall.res.text.includes('<')) {
      sitemapOrigin = new URL(idxCall.res.finalUrl || `${origin}/sitemap.xml`).origin;
      const children = parseSitemapIndex(idxCall.res.text, LIMITS.MAX_SITEMAP_CHILDREN);
      if (children.length > 0) {
        productSitemapUrls = children;
        break;
      }
      const direct = parseProductSitemap(idxCall.res.text, target.storeDomain, sitemapOrigin, maxNeeded);
      if (direct.length > 0) {
        inlineProducts = direct;
        break;
      }
    }
  }

  if (blockedError) {
    return { status: 'blocked', origin: sitemapOrigin, products: [], error: blockedError };
  }

  let products = [...inlineProducts];
  if (products.length === 0 && productSitemapUrls.length === 0) {
    productSitemapUrls = [`${sitemapOrigin}/sitemap_products_1.xml`];
  }

  for (const smUrl of productSitemapUrls) {
    if (baseFetchOpts.signal?.aborted || isNearDeadline(deadlineAt)) break;
    const remaining = maxNeeded - products.length;
    if (remaining <= 0) break;
    const call = await fetchEndpoint(smUrl, fetchImpl, xmlOpts);
    if (!call.ok || call.res.statusCode !== 200 || call.res.skippedBody) {
      continue;
    }
    const parsed = parseProductSitemap(call.res.text, target.storeDomain, sitemapOrigin, remaining);
    if (parsed.length > 0) {
      products.push(...parsed);
    }
  }

  // Deduplicate by lowercase handle
  const seen = new Set();
  products = products.filter((p) => {
    const key = String(p.handle || '').toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (products.length === 0) {
    return {
      status: 'not_found',
      origin: sitemapOrigin,
      products: [],
      error: 'No products found in sitemap.',
    };
  }

  // Bounded concurrent hydration via /products/<handle>.json when /products.json was 403/404 (not 429)
  if (allowHydrate && !baseFetchOpts.signal?.aborted && !isNearDeadline(deadlineAt)) {
    const hydrateLimit = Math.min(products.length, maxNeeded, LIMITS.SITEMAP_HYDRATE_LIMIT);
    const jsonOpts = { ...baseFetchOpts, accept: 'application/json' };
    let cursor = 0;
    let stopHydrating = false;

    const hydrateWorkers = Array.from(
      { length: Math.min(LIMITS.SITEMAP_HYDRATE_CONCURRENCY, hydrateLimit) },
      async () => {
        while (!stopHydrating && cursor < hydrateLimit) {
          if (baseFetchOpts.signal?.aborted || isNearDeadline(deadlineAt)) {
            stopHydrating = true;
            break;
          }
          const idx = cursor++;
          const handle = products[idx].handle;
          const hCall = await fetchEndpoint(
            `${sitemapOrigin}/products/${encodeURIComponent(handle)}.json`,
            fetchImpl,
            jsonOpts,
          );
          if (hCall.ok && hCall.res.statusCode === 429) {
            stopHydrating = true;
            break;
          }
          if (hCall.ok && isJsonStatusOk(hCall.res)) {
            const data = parseJsonSafe(hCall.res.text);
            if (data?.product) {
              const normalized = normalizeProduct(
                data.product,
                target.storeDomain,
                sitemapOrigin,
                'products_json',
              );
              if (normalized) products[idx] = normalized;
            }
          }
        }
      },
    );
    await Promise.all(hydrateWorkers);
  }

  return { status: 'ok', origin: sitemapOrigin, products, error: null };
}

/**
 * Core Shopify multi-store scraping pipeline.
 *
 * Guarantees:
 * - Validates `stateKey` BEFORE charging `actor-start`.
 * - Zero `product-record` charge on unhydrated `sitemap_fallback` stubs, 404, non-Shopify, blocked, or error stores.
 * - Serialized fail-closed billing queue; fatal billing errors propagate (never swallowed into `storeSummaries`).
 * - `STORE_SUMMARIES` computes price/stock/vendor aggregates strictly from emitted/cleared products.
 * - Supports chunked `onProductsBatch` push and `collectRecords: false` streaming.
 */
export async function scrapeShopifyStores(rawInput = {}, options = {}) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const rawStores = Array.isArray(input.stores)
    ? input.stores
    : typeof input.store === 'string' && input.store.trim()
      ? [input.store]
      : typeof input.url === 'string' && input.url.trim()
        ? [input.url]
        : [];

  if (rawStores.length === 0) {
    throw new ValidationError('Input must provide a non-empty `stores` array (or `store` string).');
  }

  const maxStores = options.maxStores || LIMITS.MAX_STORES_BATCH;
  if (rawStores.length > maxStores) {
    throw new ValidationError(`Maximum ${maxStores} stores per run.`);
  }

  const isStandby = Boolean(options.isStandby);
  const env = options.env || process.env;
  const maxItems = resolveEffectiveMaxItems(input.maxItems, {
    isStandby,
    env,
    hardMax: options.hardMaxItems || LIMITS.MAX_ITEMS,
  });

  const maxProductsPerStore = Math.max(
    1,
    Math.min(
      LIMITS.MAX_PRODUCTS_PER_STORE,
      Math.trunc(Number(input.maxProductsPerStore) || LIMITS.DEFAULT_MAX_PRODUCTS_PER_STORE),
    ),
  );
  const maxConcurrency = Math.max(
    1,
    Math.min(
      LIMITS.MAX_CONCURRENCY,
      Math.trunc(Number(input.maxConcurrency) || LIMITS.DEFAULT_CONCURRENCY),
    ),
  );
  const timeoutMs = Math.max(
    LIMITS.MIN_TIMEOUT_MS,
    Math.min(LIMITS.MAX_TIMEOUT_MS, Number(input.timeoutMs) || LIMITS.DEFAULT_TIMEOUT_MS),
  );
  const includeStoreMeta = input.includeStoreMeta !== false;
  const useSitemapFallback = input.useSitemapFallback !== false;
  const collectRecords = options.collectRecords !== false;
  const explicitCollection = normalizeCollectionHandle(input.collection);
  const deadlineAt =
    typeof options.deadlineAt === 'number'
      ? options.deadlineAt
      : isStandby
        ? Date.now() + LIMITS.REQUEST_DEADLINE_MS
        : undefined;

  // Validate stateKey BEFORE creating/charging actor-start
  const monitor = await createChangeMonitor({
    stateKey: input.stateKey ?? null,
    onlyChanged: Boolean(input.onlyChanged),
    getValue: options.getValue || null,
    setValue: options.setValue || null,
  });

  const filters = {
    query: input.query,
    vendor: input.vendor,
    productType: input.productType,
    tag: input.tag,
    inStockOnly: Boolean(input.inStockOnly),
    minDiscountPct: Number(input.minDiscountPct) || 0,
  };
  const hasFilters = Boolean(
    filters.query ||
      filters.vendor ||
      filters.productType ||
      filters.tag ||
      filters.inStockOnly ||
      filters.minDiscountPct > 0,
  );

  const fetchImpl = options.fetchImpl || safeFetchData;
  const onProduct = typeof options.onProduct === 'function' ? options.onProduct : null;
  const onProductsBatch =
    typeof options.onProductsBatch === 'function' ? options.onProductsBatch : null;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const billing =
    options.billing ||
    createBillingQueue({
      isStandby,
      maxItems,
      requestId: options.requestId,
      scope: options.scope || 'batch',
      onCharge: options.onCharge,
    });

  if (options.chargeActorStart) {
    const startRes = await billing.chargeActorStart();
    if (!startRes.allowed) {
      return {
        products: [],
        storeSummaries: [],
        runSummary: {
          storesRequested: rawStores.length,
          storesSucceeded: 0,
          storesSkipped: 0,
          productsEmitted: 0,
          diffCounts: monitor.getDiffCounts(),
          stateKey: monitor.stateKey,
          stateSaved: false,
          billing: billing.getStats(),
          chargeLimitReached: true,
        },
      };
    }
  }

  const baseFetchOpts = {
    timeoutMs,
    signal: options.signal,
    dnsLookup: options.dnsLookup,
    requestImpl: options.requestImpl,
  };

  const seenDomains = new Set();
  const tasks = [];
  const storeSummaries = [];
  const products = [];
  let storesSkipped = 0;

  for (const raw of rawStores) {
    const parsed = normalizeStoreInput(raw);
    if (!parsed) {
      storesSkipped += 1;
      storeSummaries.push(
        buildStoreSummary({
          storeDomain: String(raw || ''),
          storeUrl: '',
          status: 'invalid_url',
          source: null,
          products: [],
          meta: null,
          error: `Skipped invalid store URL/domain: ${raw}`,
        }),
      );
      continue;
    }
    const dedupeKey = `${parsed.storeDomain}::${explicitCollection || parsed.collectionHandle || ''}`;
    if (seenDomains.has(dedupeKey)) {
      storesSkipped += 1;
      continue;
    }
    seenDomains.add(dedupeKey);
    tasks.push(parsed);
  }

  let nextIdx = 0;
  let storesSucceeded = 0;
  let fatalBillingErr = null;

  async function emitChunk(items) {
    if (items.length === 0) return;
    if (onProductsBatch) {
      for (let i = 0; i < items.length; i += LIMITS.PUSH_DATA_BATCH_SIZE) {
        await onProductsBatch(items.slice(i, i + LIMITS.PUSH_DATA_BATCH_SIZE));
      }
    } else if (onProduct) {
      for (const item of items) {
        await onProduct(item);
      }
    }
    if (collectRecords) {
      products.push(...items);
    }
  }

  async function processStore(target) {
    if (options.signal?.aborted || billing.isBudgetExhausted() || isNearDeadline(deadlineAt)) return;

    let slotAcquired = false;
    try {
      if (typeof options.acquireSlot === 'function') {
        await options.acquireSlot(options.signal);
        slotAcquired = true;
      }
      if (options.signal?.aborted || billing.isBudgetExhausted() || isNearDeadline(deadlineAt)) return;

      const remainingBudget = billing.getRemainingBudget();
      if (remainingBudget <= 0) return;

      const effectiveStoreCap = hasFilters
        ? maxProductsPerStore
        : Math.min(maxProductsPerStore, remainingBudget);
      const collectionHandle = explicitCollection || target.collectionHandle || null;
      const pagesCap = hasFilters
        ? Math.min(
            LIMITS.MAX_PAGES_PER_STORE,
            Math.max(1, Math.ceil((maxItems * 2) / LIMITS.PRODUCTS_PAGE_SIZE)),
            10,
          )
        : Math.min(
            LIMITS.MAX_PAGES_PER_STORE,
            Math.max(1, Math.ceil(effectiveStoreCap / LIMITS.PRODUCTS_PAGE_SIZE)),
          );

      const jsonResult = await fetchProductsFromJsonApi({
        target,
        collectionHandle,
        maxNeeded: hasFilters ? pagesCap * LIMITS.PRODUCTS_PAGE_SIZE : effectiveStoreCap,
        fetchImpl,
        baseFetchOpts,
        maxPages: pagesCap,
        deadlineAt,
      });

      let workingOrigin = jsonResult.workingOrigin || target.storeUrl;
      let source = 'products_json';
      let normalizedProducts = [];
      let status = jsonResult.status;
      let error = jsonResult.error;
      let truncated = Boolean(jsonResult.truncated);
      let rateLimited = Boolean(jsonResult.rateLimited);

      if (jsonResult.status === 'ok') {
        normalizedProducts = jsonResult.products
          .map((p) => normalizeProduct(p, target.storeDomain, workingOrigin, 'products_json'))
          .filter(Boolean);
      } else if (jsonResult.status === 'blocked') {
        storeSummaries.push(
          buildStoreSummary({
            storeDomain: target.storeDomain,
            storeUrl: workingOrigin,
            status: 'blocked',
            source: null,
            products: [],
            meta: null,
            error,
          }),
        );
        return;
      } else if (useSitemapFallback && !collectionHandle) {
        const allowHydrate = !jsonResult.rateLimited && jsonResult.statusCode !== 429;
        const smResult = await fetchProductsFromSitemap({
          target,
          preferredOrigin: workingOrigin,
          maxNeeded: effectiveStoreCap,
          fetchImpl,
          baseFetchOpts,
          allowHydrate,
          deadlineAt,
        });
        if (smResult.status === 'blocked') {
          storeSummaries.push(
            buildStoreSummary({
              storeDomain: target.storeDomain,
              storeUrl: smResult.origin,
              status: 'blocked',
              source: null,
              products: [],
              meta: null,
              error: smResult.error,
            }),
          );
          return;
        }
        if (smResult.status === 'ok' && smResult.products.length > 0) {
          workingOrigin = smResult.origin;
          normalizedProducts = smResult.products;
          const hasHydrated = smResult.products.some((p) => p.source === 'products_json');
          source = hasHydrated ? 'mixed_sitemap_hydrated' : 'sitemap_fallback';
          status = 'ok';
          error = jsonResult.rateLimited
            ? 'Used sitemap fallback due to HTTP 429 on /products.json (unhydrated stubs are unbilled).'
            : null;
        }
      }

      let meta = null;
      if (includeStoreMeta && !isNearDeadline(deadlineAt)) {
        const metaOrigins = [
          workingOrigin,
          ...target.hostCandidates.map((h) => `${target.protocol}//${h}`),
        ].filter((v, i, arr) => v && arr.indexOf(v) === i);
        for (const mo of metaOrigins) {
          const candidateMeta = await fetchStoreMetaForOrigin(mo, fetchImpl, baseFetchOpts);
          meta = candidateMeta;
          if (candidateMeta.blocked || candidateMeta.found) break;
        }
      }

      if (status !== 'ok') {
        const finalStatus = meta?.found
          ? jsonResult.rateLimited
            ? 'rate_limited'
            : 'no_products'
          : jsonResult.status === 'not_found'
            ? 'non_shopify'
            : jsonResult.status;
        storeSummaries.push(
          buildStoreSummary({
            storeDomain: target.storeDomain,
            storeUrl: workingOrigin,
            status: finalStatus,
            source: null,
            products: [],
            meta,
            truncated,
            rateLimited,
            error,
          }),
        );
        return;
      }

      // Apply filters & incremental diff monitor
      const filtered = normalizedProducts
        .filter((p) => matchesProductFilters(p, filters))
        .slice(0, maxProductsPerStore);

      const fullCandidates = [];
      const stubCandidates = [];
      for (const product of filtered) {
        const diff = monitor.classify(product);
        if (!diff.shouldEmit) {
          monitor.recordSkippedUnchanged();
          continue;
        }
        const enriched = monitor.enabled
          ? {
              ...product,
              diffStatus: diff.diffStatus,
              ...(diff.previousPriceMin !== undefined &&
              diff.diffStatus !== 'new' &&
              diff.diffStatus !== 'unchanged'
                ? { previousPriceMin: diff.previousPriceMin }
                : {}),
              ...(diff.previousAvailable !== undefined &&
              diff.diffStatus !== 'new' &&
              diff.diffStatus !== 'unchanged'
                ? { previousAvailable: diff.previousAvailable }
                : {}),
            }
          : { ...product, diffStatus: diff.diffStatus };

        if (product.source === 'products_json') {
          fullCandidates.push({ item: enriched, raw: product, diff });
        } else {
          stubCandidates.push({ item: enriched, raw: product, diff });
        }
      }

      // Charge strictly for FULL/HYDRATED records inside serialized fail-closed queue
      const clearedEntries = [];
      if (fullCandidates.length > 0) {
        const chargeRes = await billing.chargeProducts(fullCandidates.length, target.storeDomain);
        if (chargeRes.deliverableCount > 0) {
          for (const entry of fullCandidates.slice(0, chargeRes.deliverableCount)) {
            clearedEntries.push({ ...entry, item: { ...entry.item, billed: true } });
          }
        }
      }

      // Unhydrated sitemap_fallback stubs are emitted FREE (separate cap, never starve billable records)
      if (stubCandidates.length > 0) {
        const stubRes = await billing.reserveUnbilled(stubCandidates.length);
        if (stubRes.deliverableCount > 0) {
          for (const entry of stubCandidates.slice(0, stubRes.deliverableCount)) {
            clearedEntries.push({ ...entry, item: { ...entry.item, billed: false } });
          }
        }
      }

      const cleared = clearedEntries.map((e) => e.item);
      await emitChunk(cleared);

      // Commit stateKey snapshots & diffCounts STRICTLY for cleared & emitted records
      for (const entry of clearedEntries) {
        monitor.commit(entry.raw, entry.diff);
      }

      const chargeAbortedEmpty =
        fullCandidates.length + stubCandidates.length > 0 &&
        cleared.length === 0 &&
        billing.isChargeLimitReached();
      if (!chargeAbortedEmpty) {
        storesSucceeded += 1;
      }
      log(
        `[${target.storeDomain}] status=${chargeAbortedEmpty ? 'charge_limit_reached' : 'ok'} source=${source} fetched=${normalizedProducts.length} matched=${filtered.length} emitted=${cleared.length} truncated=${truncated}`,
      );

      // Compute aggregates STRICTLY from cleared (emitted) products
      storeSummaries.push(
        buildStoreSummary({
          storeDomain: target.storeDomain,
          storeUrl: workingOrigin,
          status: chargeAbortedEmpty ? 'charge_limit_reached' : 'ok',
          source,
          products: cleared,
          matchedProducts: filtered.length,
          meta,
          truncated,
          rateLimited,
          error,
        }),
      );
    } catch (err) {
      if (err instanceof BillingError || err instanceof PaymentRequiredError) {
        fatalBillingErr = err;
        throw err;
      }
      const msg = err instanceof FetchError ? err.message : err?.message || String(err);
      storeSummaries.push(
        buildStoreSummary({
          storeDomain: target.storeDomain,
          storeUrl: target.storeUrl,
          status: 'error',
          source: null,
          products: [],
          meta: null,
          error: msg,
        }),
      );
    } finally {
      if (slotAcquired && typeof options.releaseSlot === 'function') {
        options.releaseSlot();
      }
    }
  }

  const workerCount = Math.min(maxConcurrency, tasks.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < tasks.length) {
      if (options.signal?.aborted || billing.isBudgetExhausted() || fatalBillingErr || isNearDeadline(deadlineAt)) {
        break;
      }
      const idx = nextIdx++;
      await processStore(tasks[idx]);
    }
  });

  const settled = await Promise.allSettled(workers);
  const rejectedBilling = settled.find(
    (s) =>
      s.status === 'rejected' &&
      (s.reason instanceof BillingError || s.reason instanceof PaymentRequiredError),
  );
  if (billing.hasFatalError()) {
    throw billing.getFatalError();
  }
  if (fatalBillingErr) {
    throw fatalBillingErr;
  }
  if (rejectedBilling) {
    throw rejectedBilling.reason;
  }

  const stateSaved = await monitor.save();
  const billingStats = billing.getStats();

  return {
    products,
    storeSummaries,
    runSummary: {
      storesRequested: rawStores.length,
      storesSucceeded,
      storesSkipped,
      productsEmitted: billingStats.productsDelivered,
      diffCounts: monitor.getDiffCounts(),
      stateKey: monitor.stateKey,
      stateSaved,
      billing: billingStats,
      chargeLimitReached: billingStats.chargeLimitReached,
    },
  };
}
