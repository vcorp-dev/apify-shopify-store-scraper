import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getShopifyStoreMeta, scrapeShopifyStores } from '../src/scraper.js';
import { BillingError, SsrfBlockedError, ValidationError } from '../src/errors.js';

function makeMockFetch(routes) {
  return async (url) => {
    const hit = routes[url];
    if (!hit) {
      return {
        url,
        finalUrl: url,
        statusCode: 404,
        headers: {},
        contentType: 'application/json',
        skippedBody: false,
        text: '{}',
        byteLength: 2,
        redirectChain: [],
      };
    }
    if (hit.throwErr) throw hit.throwErr;
    return {
      url,
      finalUrl: hit.finalUrl || url,
      statusCode: hit.statusCode ?? 200,
      headers: hit.headers || {},
      contentType: hit.contentType || 'application/json',
      skippedBody: Boolean(hit.skippedBody),
      text: typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body ?? {}),
      byteLength: 100,
      redirectChain: [],
    };
  };
}

describe('Shopify scraper pipeline', () => {
  it('validates stateKey BEFORE charging actor-start', async () => {
    let charged = false;
    await assert.rejects(
      () =>
        scrapeShopifyStores(
          { stores: ['demo.example'], stateKey: 'RUN_SUMMARY' },
          {
            chargeActorStart: true,
            onCharge: async () => {
              charged = true;
              return { chargedCount: 1 };
            },
          },
        ),
      ValidationError,
    );
    assert.equal(charged, false, 'actor-start must NOT be charged when stateKey is invalid');
  });

  it('extracts normalized products, batches pushData, computes summary from cleared products only', async () => {
    const fetchImpl = makeMockFetch({
      'https://demo-shop.example/products.json?limit=250&page=1': {
        body: {
          products: [
            {
              id: 101,
              handle: 'classic-tee',
              title: 'Classic Tee',
              vendor: 'Demo',
              product_type: 'Apparel',
              tags: ['cotton'],
              body_html: '<p>Soft tee</p>',
              variants: [{ sku: 'CT-M', title: 'M', price: '20.00', compare_at_price: '40.00', available: true }],
              images: [{ src: 'https://cdn.shopify.com/tee.png' }],
            },
            {
              id: 102,
              handle: 'expensive-jacket',
              title: 'Expensive Jacket',
              vendor: 'UnbilledVendor',
              product_type: 'Outerwear',
              tags: 'winter',
              variants: [{ sku: 'EJ-L', title: 'L', price: '500.00', compare_at_price: null, available: false }],
              images: [],
            },
          ],
        },
      },
      'https://demo-shop.example/meta.json': {
        body: {
          id: 99,
          name: 'Demo Shop',
          currency: 'USD',
          country: 'US',
          city: 'Austin',
          published_products_count: 2,
          myshopify_domain: 'demo-shop.myshopify.com',
        },
      },
      'https://demo-shop.example/collections.json?limit=250': {
        body: { collections: [{ id: 1, handle: 'featured', title: 'Featured', products_count: 2 }] },
      },
    });

    const batches = [];
    const charges = [];
    const res = await scrapeShopifyStores(
      { stores: ['demo-shop.example', 'invalid url'], maxProductsPerStore: 10 },
      {
        fetchImpl,
        collectRecords: false,
        chargeActorStart: true,
        onProductsBatch: async (chunk) => batches.push(chunk),
        onCharge: async (c) => {
          charges.push(c);
          // Only clear 1 of 2 products due to cap!
          if (c.eventName === 'product-record') {
            return { chargedCount: 1, eventChargeLimitReached: true };
          }
          return { chargedCount: c.count, eventChargeLimitReached: false };
        },
      },
    );

    assert.equal(res.products.length, 0);
    assert.equal(batches.length, 1);
    assert.equal(batches[0].length, 1);
    assert.equal(batches[0][0].billed, true);

    const summary = res.storeSummaries.find((s) => s.storeDomain === 'demo-shop.example');
    assert.equal(summary.matchedProducts, 2);
    assert.equal(summary.emittedProducts, 1);
    assert.equal(summary.avgPrice, 20, 'Summary avgPrice must reflect ONLY cleared/billed products');
    assert.equal(summary.inStockRate, 100);
    assert.deepEqual(summary.topVendors, [{ vendor: 'Demo', count: 1 }]);
  });

  it('propagates BillingError instead of swallowing it into storeSummaries', async () => {
    const fetchImpl = makeMockFetch({
      'https://demo-shop.example/products.json?limit=250&page=1': {
        body: {
          products: [
            {
              id: 101,
              handle: 'classic-tee',
              title: 'Classic Tee',
              variants: [{ price: '20.00', available: true }],
            },
          ],
        },
      },
    });

    await assert.rejects(
      () =>
        scrapeShopifyStores(
          { stores: ['demo-shop.example'], includeStoreMeta: false },
          {
            fetchImpl,
            onCharge: async () => {
              throw new Error('Apify billing API 503');
            },
          },
        ),
      BillingError,
    );
  });

  it('never bills product-record for unhydrated sitemap_fallback stubs, 404, non-Shopify, or blocked stores', async () => {
    const fetchImpl = async (url) => {
      if (url.includes('blocked.example')) {
        throw new SsrfBlockedError('Blocked private IP');
      }
      if (url.includes('sm.example/products.json')) {
        return { url, finalUrl: url, statusCode: 429, headers: { 'retry-after': '60' }, contentType: 'application/json', text: '{}', skippedBody: false };
      }
      if (url.includes('sm.example/sitemap.xml')) {
        return {
          url,
          finalUrl: url,
          statusCode: 200,
          headers: {},
          contentType: 'application/xml',
          skippedBody: false,
          text: '<urlset><url><loc>https://sm.example/products/blue-hat</loc><image:image><image:loc>https://cdn.shopify.com/hat.png</image:loc><image:title>Blue Hat</image:title></image:image></url></urlset>',
        };
      }
      return { url, finalUrl: url, statusCode: 404, headers: {}, contentType: 'application/json', text: '{}', skippedBody: false };
    };

    const charges = [];
    const res = await scrapeShopifyStores(
      { stores: ['sm.example', 'nonshopify.example', 'blocked.example'], includeStoreMeta: false },
      {
        fetchImpl,
        onCharge: async (c) => {
          charges.push(c);
          return { chargedCount: c.count, eventChargeLimitReached: false };
        },
      },
    );

    assert.equal(charges.length, 0, 'Unhydrated sitemap stubs, non-Shopify, and blocked stores must NEVER charge');
    assert.equal(res.products.length, 1);
    assert.equal(res.products[0].source, 'sitemap_fallback');
    assert.equal(res.products[0].billed, false);
    assert.equal(res.runSummary.billing.unbilledSitemapStubs, 1);
    assert.equal(res.runSummary.billing.productsCharged, 0);
    assert.equal(res.storeSummaries.find((s) => s.storeDomain === 'nonshopify.example').status, 'non_shopify');
    assert.equal(res.storeSummaries.find((s) => s.storeDomain === 'blocked.example').status, 'blocked');
  });

  it('surfaces truncated=true and rateLimited=true when page 2 returns HTTP 429', async () => {
    const page1 = Array.from({ length: 250 }, (_, i) => ({
      id: i + 1,
      handle: `prod-${i + 1}`,
      title: `Product ${i + 1}`,
      variants: [{ price: '10.00', available: true }],
    }));

    const fetchImpl = async (url) => {
      if (url.includes('page=1')) {
        return { url, finalUrl: url, statusCode: 200, headers: {}, contentType: 'application/json', skippedBody: false, text: JSON.stringify({ products: page1 }) };
      }
      if (url.includes('page=2')) {
        return { url, finalUrl: url, statusCode: 429, headers: {}, contentType: 'application/json', skippedBody: false, text: '{}' };
      }
      return { url, finalUrl: url, statusCode: 404, headers: {}, contentType: 'application/json', skippedBody: false, text: '{}' };
    };

    const res = await scrapeShopifyStores(
      { stores: ['big.example'], maxProductsPerStore: 400, maxItems: 400, includeStoreMeta: false },
      { fetchImpl },
    );

    const summary = res.storeSummaries[0];
    assert.equal(summary.status, 'ok');
    assert.equal(summary.truncated, true);
    assert.equal(summary.rateLimited, true);
    assert.equal(summary.emittedProducts, 250);
  });

  it('commits stateKey snapshots ONLY for cleared/billed items when charge limit hits mid-batch', async () => {
    const kv = new Map();
    const fetchImpl = makeMockFetch({
      'https://partial.example/products.json?limit=250&page=1': {
        body: {
          products: [
            { id: 1, handle: 'prod-1', title: 'P1', variants: [{ price: '10.00', available: true }] },
            { id: 2, handle: 'prod-2', title: 'P2', variants: [{ price: '20.00', available: true }] },
            { id: 3, handle: 'prod-3', title: 'P3', variants: [{ price: '30.00', available: true }] },
          ],
        },
      },
    });

    const res = await scrapeShopifyStores(
      { stores: ['partial.example'], stateKey: 'watch-partial', includeStoreMeta: false },
      {
        fetchImpl,
        getValue: async (k) => kv.get(k),
        setValue: async (k, v) => kv.set(k, v),
        onCharge: async () => ({ chargedCount: 1, eventChargeLimitReached: true }),
      },
    );

    assert.equal(res.products.length, 1);
    const saved = kv.get('watch-partial');
    assert.equal(saved.count, 1, 'Only the 1 cleared item may be persisted');
    assert.ok(saved.items['partial.example:handle:prod-1']);
    assert.equal(saved.items['partial.example:handle:prod-2'], undefined);
    assert.equal(saved.items['partial.example:handle:prod-3'], undefined);
  });

  it('hydrates sitemap stubs with bounded concurrency (<= 2) on HTTP 404', async () => {
    let active = 0;
    let maxActive = 0;
    const handles = Array.from({ length: 6 }, (_, i) => `item-${i + 1}`);
    const xml = `<urlset>${handles.map((h) => `<url><loc>https://h.example/products/${h}</loc></url>`).join('')}</urlset>`;

    const fetchImpl = async (url) => {
      if (url.includes('/products.json')) {
        return { url, finalUrl: url, statusCode: 404, headers: {}, contentType: 'application/json', skippedBody: false, text: '{}' };
      }
      if (url.endsWith('/sitemap.xml')) {
        return { url, finalUrl: url, statusCode: 200, headers: {}, contentType: 'application/xml', skippedBody: false, text: xml };
      }
      const m = url.match(/\/products\/(item-\d+)\.json$/);
      if (m) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return {
          url,
          finalUrl: url,
          statusCode: 200,
          headers: {},
          contentType: 'application/json',
          skippedBody: false,
          text: JSON.stringify({ product: { id: 1, handle: m[1], title: m[1], variants: [{ price: '12.00', available: true }] } }),
        };
      }
      return { url, finalUrl: url, statusCode: 404, headers: {}, contentType: 'application/json', skippedBody: false, text: '{}' };
    };

    const res = await scrapeShopifyStores(
      { stores: ['h.example'], maxProductsPerStore: 6, includeStoreMeta: false },
      { fetchImpl },
    );
    assert.ok(maxActive <= 2, `Expected hydration concurrency <= 2, got ${maxActive}`);
    assert.equal(res.products.filter((p) => p.source === 'products_json').length, 6);
    assert.equal(res.storeSummaries[0].source, 'mixed_sitemap_hydrated');
  });

  it('returns clean store metadata via getShopifyStoreMeta', async () => {
    const fetchImpl = makeMockFetch({
      'https://meta.example/meta.json': {
        body: { id: 1, name: 'Meta Store', currency: 'CAD', country: 'CA', published_products_count: 42 },
      },
      'https://meta.example/collections.json?limit=250': {
        body: { collections: [{ id: 10, handle: 'new', title: 'New', products_count: 5 }] },
      },
    });
    const meta = await getShopifyStoreMeta('meta.example', { fetchImpl });
    assert.equal(meta.status, 'ok');
    assert.equal(meta.name, 'Meta Store');
    assert.equal(meta.currency, 'CAD');
    assert.equal(meta.totalProducts, 42);
    assert.equal(meta.collectionCount, 1);
  });
});
