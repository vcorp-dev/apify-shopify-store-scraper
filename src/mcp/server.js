import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { LIMITS, SERVICE_NAME, SERVICE_VERSION } from '../config.js';
import { createBillingQueue, resolveEffectiveMaxItems } from '../billing.js';
import { PaymentRequiredError, ShopifyScraperError } from '../errors.js';
import { getShopifyStoreMeta, scrapeShopifyStores } from '../scraper.js';

export const SERVER_NAME = SERVICE_NAME;
export const SERVER_VERSION = SERVICE_VERSION;

function formatToolError(err) {
  const payload =
    err instanceof ShopifyScraperError
      ? err.toJSON()
      : {
          error: {
            code: 'INTERNAL_ERROR',
            status: 500,
            message: err?.message || String(err),
          },
        };

  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/**
 * Create and configure the MCP Server exposing:
 * - `scrape_shopify_products`
 * - `get_shopify_store_meta`
 */
export function createMcpServer(options = {}) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  const scrapeOptions = options.scrapeOptions || {};
  const isStandby = Boolean(options.isStandby);
  const env = scrapeOptions.env || process.env;
  let callSeq = 0;

  server.registerTool(
    'scrape_shopify_products',
    {
      title: 'Scrape Shopify Store Products',
      description:
        'Extract normalized Shopify products (variants, prices, per-variant compare-at discounts, stock availability, tags, images, description) from one or more public Shopify stores via /products.json with automatic sitemap fallback. Billed per full/hydrated products_json record only; unhydrated sitemap_fallback stubs, 404, non-Shopify, and blocked stores are free. (Incremental stateKey price/stock monitoring is supported in batch Actor runs only.)',
      inputSchema: {
        stores: z
          .array(z.string().min(1).max(2048))
          .min(1)
          .max(LIMITS.MAX_STORES_REST)
          .describe('Public Shopify store domains or URLs (e.g. ["allbirds.com", "chubbiesshorts.com"]).'),
        collection: z
          .string()
          .max(200)
          .optional()
          .describe('Optional collection handle filter (e.g. "mens-shoes").'),
        maxProductsPerStore: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.DEFAULT_MAX_ITEMS_REST)
          .optional()
          .describe('Maximum products to emit per store (default 50, max 250).'),
        maxItems: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.DEFAULT_MAX_ITEMS_REST)
          .optional()
          .describe('Hard global cap on total products returned (max 250).'),
        query: z.string().max(200).optional().describe('Keyword filter across title, vendor, tags, SKU, description.'),
        vendor: z.string().max(200).optional().describe('Case-insensitive vendor filter.'),
        productType: z.string().max(200).optional().describe('Case-insensitive product type filter.'),
        tag: z.string().max(200).optional().describe('Case-insensitive tag filter.'),
        inStockOnly: z.boolean().optional().describe('Return only products with at least one available variant.'),
        minDiscountPct: z.number().min(0).max(100).optional().describe('Minimum per-variant discount percentage filter (0-100).'),
        includeStoreMeta: z.boolean().optional().describe('Include /meta.json and /collections.json summary (default true).'),
        useSitemapFallback: z.boolean().optional().describe('Fall back to /sitemap.xml when /products.json is disabled or rate-limited (default true; stubs are unbilled).'),
        timeoutMs: z.number().int().min(1000).max(8000).optional().describe('Per-request timeout in ms (1000-8000).'),
      },
    },
    async (args) => {
      const seq = ++callSeq;
      try {
        const effectiveMaxItems = resolveEffectiveMaxItems(
          args.maxItems ?? LIMITS.DEFAULT_MAX_ITEMS_REST,
          { isStandby, env, hardMax: LIMITS.DEFAULT_MAX_ITEMS_REST },
        );
        const billing = createBillingQueue({
          isStandby,
          maxItems: effectiveMaxItems,
          requestId: options.requestId,
          scope: `mcp-${seq}`,
          onCharge: options.onCharge,
        });

        const result = await scrapeShopifyStores(
          {
            ...args,
            maxProductsPerStore: args.maxProductsPerStore ?? 50,
            maxItems: effectiveMaxItems,
          },
          {
            ...scrapeOptions,
            isStandby,
            billing,
            requestId: options.requestId,
            maxStores: LIMITS.MAX_STORES_REST,
            hardMaxItems: LIMITS.DEFAULT_MAX_ITEMS_REST,
            signal: options.signal,
            acquireSlot: options.acquireSlot,
            releaseSlot: options.releaseSlot,
            onCharge: options.onCharge,
            collectRecords: true,
          },
        );

        if (
          result.runSummary.chargeLimitReached &&
          result.products.length === 0 &&
          result.runSummary.billing.droppedUncharged > 0
        ) {
          throw new PaymentRequiredError(
            'Apify Actor charge limit reached before emitting product records.',
          );
        }

        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'get_shopify_store_meta',
    {
      title: 'Get Shopify Store Metadata & Collections',
      description:
        'Fetch public Shopify store metadata (/meta.json) and collection listings (/collections.json) including store name, currency, country, city, myshopifyDomain, and collection counts. Billed one store-meta event ($0.0005) on successful Standby lookups; free on invalid, blocked, or non-Shopify domains.',
      inputSchema: {
        store: z.string().min(1).max(2048).describe('Public Shopify store domain or URL (e.g. "allbirds.com").'),
        timeoutMs: z.number().int().min(1000).max(8000).optional().describe('Per-request timeout in ms (1000-8000).'),
      },
    },
    async (args) => {
      const seq = ++callSeq;
      let slotAcquired = false;
      const acquire = options.acquireMetaSlot || options.acquireSlot;
      const release = options.releaseMetaSlot || options.releaseSlot;
      try {
        if (typeof options.checkMetaRateLimit === 'function') {
          options.checkMetaRateLimit();
        }
        const billing = createBillingQueue({
          isStandby,
          maxItems: 1,
          requestId: options.requestId,
          scope: `mcp-meta-${seq}`,
          onCharge: options.onCharge,
        });
        if (typeof acquire === 'function') {
          await acquire(options.signal);
          slotAcquired = true;
        }
        const summary = await getShopifyStoreMeta(args.store, {
          ...scrapeOptions,
          timeoutMs: args.timeoutMs,
          signal: options.signal,
        });
        if (summary.status === 'ok') {
          await billing.chargeStoreMeta(summary.storeDomain);
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      } finally {
        if (slotAcquired && typeof release === 'function') {
          release();
        }
      }
    },
  );

  return server;
}
