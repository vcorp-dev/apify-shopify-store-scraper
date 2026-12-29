# Shopify Store Scraper — Products, Prices, Stock & Meta

> Fast, zero-browser Shopify store scraper by **VCorp Labs (`vcorp-dev`)**. Extracts normalized products, variants, prices, per-variant compare-at discounts, stock availability, collections, and store metadata directly from public Shopify JSON endpoints (`/products.json`, `/collections.json`, `/meta.json`) with automatic `/sitemap.xml` fallback and batch-mode incremental price/stock change monitoring.

Runs on **256 MB RAM** with **zero headless browser**, **zero residential proxy required** for public Shopify stores, **SSRF-hardened pinned networking**, **strictly fail-closed multi-tenant Pay-Per-Event billing**, a **Standby HTTP API**, and a **Streamable HTTP MCP server**.

## Pricing (Pay-Per-Event)

| Event | Price | When Charged |
| --- | --- | --- |
| `actor-start` | `$0.002` | Once per batch Actor run |
| `product-record` | `$0.0005` (`$0.50 / 1,000 products`) | Per **full or hydrated** Shopify product record (`source: "products_json"`, `billed: true`) |
| `store-meta` | `$0.0005` | Per successful Standby `/v1/store` or `get_shopify_store_meta` lookup (`status: "ok"`) |

**Zero charge** on unhydrated `sitemap_fallback` stubs (`billed: false`), `404`, non-Shopify, invalid URL, SSRF-blocked, or error stores.

## Features

- **Direct JSON API pagination**: `/products.json?limit=250&page=N` or `/collections/<handle>/products.json?limit=250&page=N`. Surfaces `truncated` and `rateLimited` flags on `STORE_SUMMARIES` if pagination stops early due to HTTP 429 or deadline.
- **Automatic sitemap fallback (unbilled stubs)**: Parses `/sitemap.xml` and child `sitemap_products_*.xml` (tag-boundary aware, attributes/CDATA/XML entity safe) when `/products.json` is disabled or rate-limited (`403`/`404`/`429`). Hydrates up to 10 products concurrently (2 workers) when `/products.json` returns `403`/`404` (never after `429`). Unhydrated `sitemap_fallback` stubs are emitted **free** (`billed: false`).
- **Store metadata & analytics (`STORE_SUMMARIES`)**: Pulls `/meta.json` and `/collections.json` (with apex/`www` fallback for headless storefronts), computing `avgPrice`, `minPrice`, `maxPrice`, `inStockCount`, `inStockRate`, and `topVendors` strictly from **emitted/cleared** products (`matchedProducts` vs `emittedProducts`).
- **Normalized product schema**:
  - `storeDomain`, `productId`, `handle`, `title`, `vendor`, `productType`, `tags`, `url`
  - `priceMin`, `priceMax`, `compareAtPriceMax`, `discountPct` (strictly per-variant; zero cross-variant inflation)
  - `available`, `variantCount`, `variants[]` (`sku`, `title`, `price`, `compareAtPrice`, `available`), `images[]`
  - `publishedAt`, `updatedAt`, `descriptionText` (O(n) safe HTML stripper)
  - `diffStatus` (`"new" | "price_changed" | "restocked" | "out_of_stock" | "unchanged"`), `previousPriceMin`, `previousAvailable` (when changed under `stateKey`)
  - `source` (`"products_json" | "sitemap_fallback"`), `billed` (`true | false`)
- **Filters**: `collection`, `query`, `vendor`, `productType`, `tag`, `inStockOnly`, `minDiscountPct`.
- **Incremental price & stock change monitor (Batch mode only)**: Pass `stateKey` (and optional `onlyChanged: true`) to persist snapshots in the named persistent KV store **`shopify-store-scraper-state`** (NOT the ephemeral per-run default KVS). Keys match normalized lowercase `handle`, rejecting reserved keys (`RUN_SUMMARY`, `STORE_SUMMARIES`, `INPUT`, `OUTPUT`) before `actor-start` is charged. Never overwrites non-null price/stock values with `null` from `sitemap_fallback` stubs.
- **Dual-mode Standby HTTP & MCP**:
  - `GET /health` (readiness probe)
  - `POST /v1/products` (REST JSON API; rejects batch-only `stateKey` / `onlyChanged` with HTTP `400` in Standby mode)
  - `POST /v1/store` (dedicated concurrency pool, 16 KB body cap, stable caller-identity rate limit + global cap, `store-meta` PPE event)
  - `POST /mcp` (Stateless Streamable HTTP MCP exposing `scrape_shopify_products` and `get_shopify_store_meta`; `webServerMcpPath: "/mcp"`)

## Batch Actor Input

```json
{
  "stores": ["allbirds.com", "chubbiesshorts.com"],
  "maxProductsPerStore": 100,
  "maxItems": 500,
  "inStockOnly": false,
  "minDiscountPct": 0,
  "includeStoreMeta": true,
  "useSitemapFallback": true,
  "stateKey": "daily-price-watch",
  "onlyChanged": false
}
```

## Standby HTTP API & MCP

**Remote MCP endpoint (`server.json`):**

```text
https://grant-mckinsey--shopify-store-scraper.apify.actor/mcp
```

Include `Authorization: Bearer <APIFY_TOKEN>` on Standby calls. On Apify Standby, the platform automatically injects `X-Actor-Request-Id` per call (pass a valid header matching `/^[A-Za-z0-9._:-]{1,128}$/` when calling Standby mode directly or in tests). Standby mode requires both a valid `x-actor-request-id` and a configured `onCharge` handler on `/v1/products`, `/v1/store`, and `/mcp` — requests fail closed (`400`/`402`/`500`/`502`) rather than delivering unbilled data. `/v1/store` rate limiting keys on stable caller identity (`x-apify-user-id`, hashed auth token, or client IP) plus a global cap — never on per-request `x-actor-request-id`.

For standalone self-hosting, set `SERVER_API_KEY` and send `Authorization: Bearer <SERVER_API_KEY>` or `X-Api-Key: <SERVER_API_KEY>`. (Leaving `SERVER_API_KEY` unset logs a startup warning.)

**REST example:**

```bash
curl -X POST https://grant-mckinsey--shopify-store-scraper.apify.actor/v1/products \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H "X-Actor-Request-Id: req-demo-1" \
  -H "Content-Type: application/json" \
  -d '{"stores":["allbirds.com"],"maxProductsPerStore":10}'
```

**Store meta example:**

```bash
curl -X POST https://grant-mckinsey--shopify-store-scraper.apify.actor/v1/store \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H "X-Actor-Request-Id: req-meta-1" \
  -H "Content-Type: application/json" \
  -d '{"store":"allbirds.com"}'
```

## Security & Reliability

- **SSRF-hardened pinned fetcher**: DNS-first resolution (`4s` timeout), blocks loopback, RFC1918, cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), IPv6 ULA (`fc00::/7`), link-local (`fe80::/10`), IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/32`), ambiguous numeric hosts, non-80/443 ports, and embedded credentials.
- **Socket safety**: Manual per-hop redirect validation (max `3` hops), `8s` fetch timeout, `5 MB` streaming and decompressed cap, strict JSON/XML `Content-Type` check, immediate `res.destroy(); req.destroy();` on redirects, oversized responses, and non-JSON/non-XML content types.
- **Fail-closed serialized multi-tenant billing**: Per-request serialized `Actor.charge()` queue passing `requestId` and unique `${idx}` in `idempotencyKey`. Missing/malformed `chargedCount`, `eventChargeLimitReached === true`, or thrown charge errors immediately fail closed (`0` cleared, `PaymentRequiredError` / `BillingError` propagated — never swallowed into `200`). `actor-start` is marked charged only after confirmed success.
- **Memory & shutdown**: `collectRecords: false` with chunked `Actor.pushData` (100 records/call) in batch mode, abort-aware `ConcurrencySemaphore`, `25s` Standby deadline, and `SIGTERM`/`SIGINT` graceful shutdown.
- **Readiness probe isolation**: `x-apify-container-server-readiness-probe` is honored strictly on `GET /` and `GET /health`.

## Local Development

```bash
npm install
npm test
npm run http
```

## License

MIT — Copyright (c) 2026 VCorp Labs (`vcorp-dev`, `agentvcorp@gmail.com`).
