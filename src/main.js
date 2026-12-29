import { Actor, log } from 'apify';
import { SERVICE_NAME, STATE_KV_STORE_NAME } from './config.js';
import { scrapeShopifyStores } from './scraper.js';
import { attachGracefulShutdown, createHttpServer } from './mcp/http.js';

await Actor.init();

try {
  if (process.env.APIFY_META_ORIGIN === 'STANDBY') {
    const port = Number(
      process.env.ACTOR_WEB_SERVER_PORT || process.env.ACTOR_STANDBY_PORT || process.env.PORT || 4321,
    );
    const server = createHttpServer({
      isStandby: true,
      env: process.env,
      // Fail closed: pass requestId + globally unique idempotencyKey for multi-tenant Standby billing
      onCharge: async ({ eventName, count, requestId, idempotencyKey }) => {
        const opts = { eventName, count };
        if (requestId) opts.requestId = requestId;
        if (idempotencyKey) opts.idempotencyKey = idempotencyKey;
        return Actor.charge(opts);
      },
    });

    attachGracefulShutdown(server, () => Actor.exit());
    await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
    log.info(
      `[${SERVICE_NAME}] Standby HTTP/MCP server listening on port ${port} (/health, /v1/products, /v1/store, /mcp)`,
    );
  } else {
    const input = (await Actor.getInput()) || {};
    const runId = process.env.APIFY_ACTOR_RUN_ID || undefined;

    // Persistent named KV store for cross-run incremental stateKey snapshots
    let stateStorePromise = null;
    const getStateStore = () => {
      if (!stateStorePromise) {
        stateStorePromise = Actor.openKeyValueStore(STATE_KV_STORE_NAME);
      }
      return stateStorePromise;
    };

    const result = await scrapeShopifyStores(input, {
      isStandby: false,
      env: process.env,
      requestId: runId,
      scope: 'batch',
      chargeActorStart: true,
      collectRecords: false,
      onCharge: async ({ eventName, count, requestId, idempotencyKey }) => {
        const opts = { eventName, count };
        if (requestId) opts.requestId = requestId;
        if (idempotencyKey) opts.idempotencyKey = idempotencyKey;
        return Actor.charge(opts);
      },
      onProductsBatch: async (chunk) => {
        await Actor.pushData(chunk);
      },
      getValue: async (key) => {
        const store = await getStateStore();
        return store.getValue(key);
      },
      setValue: async (key, value) => {
        const store = await getStateStore();
        await store.setValue(key, value);
      },
      log: (msg) => log.info(msg),
    });

    await Actor.setValue('STORE_SUMMARIES', result.storeSummaries);
    await Actor.setValue('RUN_SUMMARY', result.runSummary);

    log.info(
      `[${SERVICE_NAME}] Done: stores=${result.runSummary.storesSucceeded}/${result.runSummary.storesRequested} products=${result.runSummary.productsEmitted} billed=${result.runSummary.billing.productsCharged} unbilledStubs=${result.runSummary.billing.unbilledSitemapStubs} chargeLimitReached=${result.runSummary.chargeLimitReached}`,
    );
    await Actor.exit();
  }
} catch (err) {
  log.error(`[${SERVICE_NAME}] Actor failed: ${err?.message || err}`);
  await Actor.fail(err?.message || 'Actor execution failed');
}
