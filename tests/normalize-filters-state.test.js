import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeEntities,
  normalizeProduct,
  normalizeStoreInput,
  parseProductSitemap,
  parseSitemapIndex,
  stripHtmlSafe,
} from '../src/normalize.js';
import { matchesProductFilters } from '../src/filters.js';
import { createChangeMonitor, makeProductStateId, validateStateKey } from '../src/state-store.js';
import { ValidationError } from '../src/errors.js';

describe('Normalization helpers', () => {
  it('normalizes apex, www, and collection URLs and rejects invalid stores', () => {
    const a = normalizeStoreInput('https://www.Allbirds.com/collections/mens-shoes?sort=best');
    assert.equal(a.storeDomain, 'allbirds.com');
    assert.equal(a.collectionHandle, 'mens-shoes');
    assert.deepEqual(a.hostCandidates, ['www.allbirds.com', 'allbirds.com']);

    const b = normalizeStoreInput('chubbiesshorts.com');
    assert.equal(b.storeDomain, 'chubbiesshorts.com');
    assert.deepEqual(b.hostCandidates, ['chubbiesshorts.com', 'www.chubbiesshorts.com']);

    assert.equal(normalizeStoreInput('javascript:alert(1)'), null);
    assert.equal(normalizeStoreInput('ftp://shop.example.com'), null);
    assert.equal(normalizeStoreInput('https://user:pass@shop.example.com'), null);
    assert.equal(normalizeStoreInput('not a domain'), null);
    assert.equal(normalizeStoreInput(''), null);
  });

  it('strips HTML safely and decodes entities', () => {
    const html =
      '<div><h2>Merino &amp; Tree</h2><script>alert(1)</script><style>.x{color:red}</style><p>Super&nbsp;soft &quot;runner&quot;&#33;</p></div>';
    assert.equal(stripHtmlSafe(html), 'Merino & Tree Super soft "runner"!');
    assert.equal(decodeEntities('a=1&amp;b=2&apos;c&#x21;'), "a=1&b=2'c!");
  });

  it('computes discountPct strictly per variant (zero cross-variant inflation)', () => {
    const prod = normalizeProduct(
      {
        id: 555,
        handle: 'no-cross-discount',
        title: 'Multi Variant Tee',
        variants: [
          { sku: 'A', title: 'Small', price: '50.00', compare_at_price: null, available: true },
          { sku: 'B', title: 'XL', price: '100.00', compare_at_price: '100.00', available: true },
        ],
      },
      'demo.example',
      'https://demo.example',
    );
    assert.equal(prod.priceMin, 50);
    assert.equal(prod.priceMax, 100);
    assert.equal(prod.compareAtPriceMax, 100);
    assert.equal(prod.discountPct, 0, 'Must NOT compute cross-variant 50% discount');

    const discounted = normalizeProduct(
      {
        id: 556,
        handle: 'real-sale',
        title: 'Sale Shoe',
        variants: [
          { sku: 'S1', title: '9', price: '75.00', compare_at_price: '100.00', available: true },
          { sku: 'S2', title: '10', price: '80.00', compare_at_price: '100.00', available: false },
        ],
      },
      'demo.example',
      'https://demo.example',
    );
    assert.equal(discounted.discountPct, 25);
  });

  it('parses sitemap XML with attributes, whitespace, CDATA, malformed %, and maxProducts cap', () => {
    const indexXml = `<?xml version="1.0"?>
      <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <sitemap id="1"><loc xml:lang="en"><![CDATA[https://www.allbirds.com/sitemap_products_1.xml?from=1&to=9]]></loc></sitemap>
        <sitemap><loc>https://www.allbirds.com/sitemap_pages_1.xml</loc></sitemap>
      </sitemapindex>`;
    assert.deepEqual(parseSitemapIndex(indexXml), [
      'https://www.allbirds.com/sitemap_products_1.xml?from=1&to=9',
    ]);

    const productXml = `<?xml version="1.0"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://www.allbirds.com/</loc></url>
        <url attr="x">
          <loc><![CDATA[https://www.allbirds.com/products/womens-tree-breezers]]></loc>
          <lastmod>2026-12-28T18:34:45-08:00</lastmod>
          <image:image xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
            <image:loc>https://cdn.shopify.com/shoe.png?v=1&amp;w=800</image:loc>
            <image:title><![CDATA[Women's Tree Breezer]]></image:title>
            <image:caption>Breathable flat shoe.</image:caption>
          </image:image>
        </url>
        <url>
          <loc>https://www.allbirds.com/products/bad%ZZescape</loc>
        </url>
        <url>
          <loc>https://www.allbirds.com/products/capped-third</loc>
        </url>
      </urlset>`;

    const capped = parseProductSitemap(productXml, 'allbirds.com', 'https://www.allbirds.com', 2);
    assert.equal(capped.length, 2, 'Must enforce maxProducts cap during XML parsing');
    assert.equal(capped[0].handle, 'womens-tree-breezers');
    assert.equal(capped[0].title, "Women's Tree Breezer");
    assert.equal(capped[0].descriptionText, 'Breathable flat shoe.');
    assert.deepEqual(capped[0].images, ['https://cdn.shopify.com/shoe.png?v=1&w=800']);
    assert.equal(capped[1].handle, 'bad%ZZescape');
  });
});

describe('Filters and incremental change monitor', () => {
  const sample = {
    storeDomain: 'allbirds.com',
    productId: 'p1',
    handle: 'Wool-Runner',
    title: 'Wool Runner',
    vendor: 'Allbirds',
    productType: 'Shoes',
    tags: ['merino', 'sale'],
    priceMin: 80,
    priceMax: 95,
    discountPct: 20,
    available: true,
    variants: [{ sku: 'WR-10', title: '10', price: 80, compareAtPrice: 100, available: true }],
    descriptionText: 'Cozy merino sneaker',
    source: 'products_json',
  };

  it('validates stateKey format and rejects ".", "..", and reserved keys', () => {
    assert.equal(validateStateKey('daily-watch_1.0'), 'daily-watch_1.0');
    assert.equal(validateStateKey(null), null);
    assert.equal(validateStateKey('   '), null);
    assert.throws(() => validateStateKey('.'), ValidationError);
    assert.throws(() => validateStateKey('..'), ValidationError);
    assert.throws(() => validateStateKey('RUN_SUMMARY'), ValidationError);
    assert.throws(() => validateStateKey('store_summaries'), ValidationError);
    assert.throws(() => validateStateKey('INPUT'), ValidationError);
    assert.throws(() => validateStateKey('bad key with spaces'), ValidationError);
    assert.throws(() => validateStateKey('bad/slash'), ValidationError);
  });

  it('keys consistently on lowercase handle across products_json and sitemap_fallback', () => {
    const k1 = makeProductStateId({ storeDomain: 'a.com', productId: '123', handle: 'Tree-Runner' });
    const k2 = makeProductStateId({ storeDomain: 'a.com', productId: null, handle: 'tree-runner' });
    assert.equal(k1, k2);
  });

  it('filters by query, vendor, productType, tag, inStockOnly, and minDiscountPct', () => {
    assert.equal(matchesProductFilters(sample, { query: 'wr-10' }), true);
    assert.equal(
      matchesProductFilters(sample, {
        vendor: 'allbirds',
        productType: 'shoe',
        tag: 'merino',
        inStockOnly: true,
        minDiscountPct: 20,
      }),
      true,
    );
    assert.equal(matchesProductFilters(sample, { minDiscountPct: 25 }), false);
    assert.equal(matchesProductFilters({ ...sample, available: false }, { inStockOnly: true }), false);
    assert.equal(matchesProductFilters(sample, { query: 'backpack' }), false);
  });

  it('keeps classify() pure, commits only on commit(), and prevents null/readFailed corruption', async () => {
    const kv = new Map();
    const getValue = async (k) => kv.get(k);
    const setValue = async (k, v) => kv.set(k, v);

    // Run 1: seed full products_json snapshot with explicit commit()
    const m1 = await createChangeMonitor({ stateKey: 'watch-1', getValue, setValue });
    for (const row of [
      { ...sample, handle: 'item-1', priceMin: 100, priceMax: 100, available: true },
      { ...sample, handle: 'item-2', priceMin: 50, priceMax: 50, available: false },
      { ...sample, handle: 'item-3', priceMin: 60, priceMax: 60, available: true },
      { ...sample, handle: 'item-4', priceMin: 40, priceMax: 40, available: true },
    ]) {
      const d = m1.classify(row);
      assert.equal(d.diffStatus, 'new');
      m1.commit(row, d);
    }
    assert.equal(await m1.save(), true);

    // Uncommitted classify() must NOT mutate persisted state or diffCounts!
    const mPure = await createChangeMonitor({ stateKey: 'watch-1', getValue, setValue });
    const pureRes = mPure.classify({ ...sample, handle: 'never-delivered', priceMin: 99, priceMax: 99, available: true });
    assert.equal(pureRes.diffStatus, 'new');
    assert.equal(mPure.getDiffCounts().new, 0);
    await mPure.save();
    assert.equal(kv.get('watch-1').items['allbirds.com:handle:never-delivered'], undefined);

    // Transient KV read error disables save() so historical snapshot is never wiped
    const mReadFail = await createChangeMonitor({
      stateKey: 'watch-1',
      getValue: async () => {
        throw new Error('503 KV unavailable');
      },
      setValue,
    });
    assert.equal(mReadFail.isReadFailed(), true);
    assert.equal(await mReadFail.save(), false);

    // Run 2: sitemap_fallback stub MUST NOT overwrite price/available with null or emit false transition
    const m2 = await createChangeMonitor({ stateKey: 'watch-1', onlyChanged: true, getValue, setValue });
    const stubRow = {
      storeDomain: 'allbirds.com',
      productId: null,
      handle: 'item-1',
      priceMin: null,
      priceMax: null,
      available: null,
      source: 'sitemap_fallback',
    };
    const stub = m2.classify(stubRow);
    assert.equal(stub.diffStatus, 'unchanged');
    assert.equal(stub.shouldEmit, false);
    await m2.save();

    // Run 3: real transitions still detected cleanly against preserved non-null snapshot
    const m3 = await createChangeMonitor({ stateKey: 'watch-1', onlyChanged: true, getValue, setValue });
    const c1 = m3.classify({ ...sample, handle: 'item-1', priceMin: 85, priceMax: 100, available: true });
    assert.equal(c1.diffStatus, 'price_changed');
    assert.equal(c1.previousPriceMin, 100);

    const c2 = m3.classify({ ...sample, handle: 'item-2', priceMin: 50, priceMax: 50, available: true });
    assert.equal(c2.diffStatus, 'restocked');

    const c3 = m3.classify({ ...sample, handle: 'item-3', priceMin: 60, priceMax: 60, available: false });
    assert.equal(c3.diffStatus, 'out_of_stock');

    const c4 = m3.classify({ ...sample, handle: 'item-4', priceMin: 40, priceMax: 40, available: true });
    assert.equal(c4.diffStatus, 'unchanged');
    assert.equal(c4.shouldEmit, false);
  });
});
