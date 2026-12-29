import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConcurrencySemaphore, createHttpServer } from '../src/mcp/http.js';

function createMockFetch() {
  return async (url) => {
    if (url.includes('/products.json')) {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: {},
        contentType: 'application/json',
        skippedBody: false,
        text: JSON.stringify({
          products: [
            {
              id: 777,
              handle: 'mock-runner',
              title: 'Mock Runner',
              vendor: 'MockCo',
              product_type: 'Shoes',
              tags: ['demo'],
              variants: [{ sku: 'MR-1', title: 'Default', price: '110.00', compare_at_price: '125.00', available: true }],
              images: [{ src: 'https://cdn.shopify.com/mock.png' }],
            },
          ],
        }),
      };
    }
    if (url.endsWith('/meta.json')) {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: {},
        contentType: 'application/json',
        skippedBody: false,
        text: JSON.stringify({ id: 1, name: 'MockCo', currency: 'USD', country: 'US', published_products_count: 1 }),
      };
    }
    if (url.includes('/collections.json')) {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: {},
        contentType: 'application/json',
        skippedBody: false,
        text: JSON.stringify({ collections: [] }),
      };
    }
    return { url, finalUrl: url, statusCode: 404, headers: {}, contentType: 'application/json', skippedBody: false, text: '{}' };
  };
}

async function startServer(opts) {
  const server = createHttpServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

describe('Standby HTTP & MCP Server', () => {
  it('makes ConcurrencySemaphore.acquire abort-aware without leaking slots', async () => {
    const sem = new ConcurrencySemaphore(1);
    await sem.acquire();
    const ac = new AbortController();
    const waiterPromise = sem.acquire(ac.signal);
    ac.abort();
    await assert.rejects(() => waiterPromise, /aborted/);
    assert.equal(sem.waiters.length, 0);
    sem.release();
    assert.equal(sem.active, 0);
  });

  it('enforces Standby preconditions (onCharge required=500, x-actor-request-id required=400)', async () => {
    const noCharge = await startServer({
      isStandby: true,
      scrapeOptions: { fetchImpl: createMockFetch() },
    });
    try {
      const r = await fetch(`${noCharge.baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-1' },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(r.status, 500);
    } finally {
      noCharge.server.close();
    }

    const withCharge = await startServer({
      isStandby: true,
      onCharge: async ({ count }) => ({ chargedCount: count, eventChargeLimitReached: false }),
      scrapeOptions: { fetchImpl: createMockFetch() },
    });
    try {
      const missing = await fetch(`${withCharge.baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(missing.status, 400);

      const bad = await fetch(`${withCharge.baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'bad id!' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(bad.status, 400);
    } finally {
      withCharge.server.close();
    }
  });

  it('enforces SERVER_API_KEY pre-body-parse in standalone mode and never lets readiness probe bypass it', async () => {
    const { server, baseUrl } = await startServer({
      isStandby: false,
      serverApiKey: 'top-secret-key',
      scrapeOptions: { fetchImpl: createMockFetch() },
    });

    try {
      const h = await fetch(`${baseUrl}/health`, {
        headers: { 'x-apify-container-server-readiness-probe': '1' },
      });
      assert.equal(h.status, 200);
      const hj = await h.json();
      assert.equal(hj.status, 'ok');
      assert.equal(hj.probe, true);

      const unauth = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-apify-container-server-readiness-probe': '1',
        },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(unauth.status, 401);

      const ok = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer top-secret-key',
        },
        body: JSON.stringify({ stores: ['mock.example'], maxProductsPerStore: 5 }),
      });
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.products.length, 1);
      assert.equal(body.products[0].title, 'Mock Runner');

      const st = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'top-secret-key' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(st.status, 200);
      const stJson = await st.json();
      assert.equal(stJson.name, 'MockCo');
    } finally {
      server.close();
    }
  });

  it('meters POST /v1/store with store-meta, enforces 16KB body cap, and rate-limits across DISTINCT X-Actor-Request-Id values', async () => {
    const charges = [];
    const { server, baseUrl } = await startServer({
      isStandby: true,
      metaRateLimitPerMin: 2,
      scrapeOptions: { fetchImpl: createMockFetch() },
      onCharge: async (ctx) => {
        charges.push(ctx);
        return { chargedCount: ctx.count, eventChargeLimitReached: false };
      },
    });

    try {
      // Distinct X-Actor-Request-Id per call MUST still be rate-limited by stable caller identity!
      const r1 = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-unique-1', 'X-Apify-User-Id': 'user-42' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(r1.status, 200);

      const r2 = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-unique-2', 'X-Apify-User-Id': 'user-42' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(r2.status, 200);

      // 3rd request from SAME caller with DIFFERENT X-Actor-Request-Id -> 429!
      const r3 = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-unique-3', 'X-Apify-User-Id': 'user-42' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(r3.status, 429);

      // Different user can still pass per-caller limit
      const r4 = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-unique-4', 'X-Apify-User-Id': 'user-99' },
        body: JSON.stringify({ store: 'mock.example' }),
      });
      assert.equal(r4.status, 200);

      // Oversized >16KB body -> 413
      const big = await fetch(`${baseUrl}/v1/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'meta-u2', 'X-Apify-User-Id': 'user-big' },
        body: JSON.stringify({ store: 'a'.repeat(20_000) }),
      });
      assert.equal(big.status, 413);

      // Standby rejects batch-only stateKey / onlyChanged with 400
      const sk = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'req-sk' },
        body: JSON.stringify({ stores: ['mock.example'], stateKey: 'watch-1' }),
      });
      assert.equal(sk.status, 400);

      assert.equal(charges.filter((c) => c.eventName === 'store-meta').length, 3);
    } finally {
      server.close();
    }
  });

  it('exposes MCP tools, isolates tenant billing, and returns 502 on thrown charge errors', async () => {
    const chargeCalls = [];
    const { server, baseUrl } = await startServer({
      isStandby: true,
      scrapeOptions: { fetchImpl: createMockFetch() },
      onCharge: async (ctx) => {
        chargeCalls.push(ctx);
        if (ctx.requestId === 'tenant-broke') {
          return { chargedCount: 0, eventChargeLimitReached: true };
        }
        if (ctx.requestId === 'tenant-err') {
          throw new Error('billing backend unavailable');
        }
        return { chargedCount: ctx.count, eventChargeLimitReached: false };
      },
    });

    try {
      const r1 = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'tenant-broke' },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(r1.status, 402);

      const rErr = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'tenant-err' },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(rErr.status, 502);

      const r2 = await fetch(`${baseUrl}/v1/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Actor-Request-Id': 'tenant-ok' },
        body: JSON.stringify({ stores: ['mock.example'] }),
      });
      assert.equal(r2.status, 200);
      const j2 = await r2.json();
      assert.equal(j2.products.length, 1);

      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Actor-Request-Id': 'mcp-tenant-1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.match(listText, /scrape_shopify_products/);
      assert.match(listText, /get_shopify_store_meta/);

      const callRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Actor-Request-Id': 'mcp-tenant-1',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'scrape_shopify_products',
            arguments: { stores: ['mock.example'], maxProductsPerStore: 5 },
          },
        }),
      });
      assert.equal(callRes.status, 200);
      const callText = await callRes.text();
      assert.match(callText, /Mock Runner/);

      // MCP GET -> 405
      const getRes = await fetch(`${baseUrl}/mcp`);
      assert.equal(getRes.status, 405);

      assert.ok(chargeCalls.some((c) => c.requestId === 'mcp-tenant-1'));
    } finally {
      server.close();
    }
  });
});
