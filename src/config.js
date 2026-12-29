export const SERVICE_NAME = 'shopify-store-scraper';
export const SERVICE_VERSION = '1.0.0';

export const BRAND = Object.freeze({
  name: 'VCorp Labs',
  handle: 'vcorp-dev',
  email: 'agentvcorp@gmail.com',
  repo: 'https://github.com/vcorp-dev/apify-shopify-store-scraper',
});

export const STATE_KV_STORE_NAME = 'shopify-store-scraper-state';

export const PPE_EVENTS = Object.freeze({
  ACTOR_START: 'actor-start',
  PRODUCT_RECORD: 'product-record',
  STORE_META: 'store-meta',
});

export const PPE_PRICES_USD = Object.freeze({
  [PPE_EVENTS.ACTOR_START]: 0.002,
  [PPE_EVENTS.PRODUCT_RECORD]: 0.0005,
  [PPE_EVENTS.STORE_META]: 0.0005,
});

export const LIMITS = Object.freeze({
  DNS_TIMEOUT_MS: 4_000,
  MIN_TIMEOUT_MS: 1_000,
  DEFAULT_TIMEOUT_MS: 8_000,
  MAX_TIMEOUT_MS: 8_000,
  MAX_RESPONSE_BYTES: 5 * 1024 * 1024, // 5 MB strict streaming + decompressed cap
  MAX_REDIRECT_HOPS: 3,
  MAX_REQUEST_BODY_BYTES: 1024 * 1024, // 1 MB JSON body cap
  MAX_META_BODY_BYTES: 16 * 1024, // 16 KB body cap for /v1/store
  PRODUCTS_PAGE_SIZE: 250,
  PUSH_DATA_BATCH_SIZE: 100,
  MAX_PAGES_PER_STORE: 25,
  MAX_STORES_BATCH: 50,
  MAX_STORES_REST: 10,
  DEFAULT_MAX_PRODUCTS_PER_STORE: 100,
  MAX_PRODUCTS_PER_STORE: 5_000,
  DEFAULT_MAX_ITEMS: 500,
  MAX_ITEMS: 10_000,
  DEFAULT_MAX_ITEMS_REST: 250,
  FREE_TIER_MAX_ITEMS_STANDBY: 100,
  DEFAULT_CONCURRENCY: 3,
  MAX_CONCURRENCY: 5,
  GLOBAL_MAX_ACTIVE_STORES: 6,
  GLOBAL_MAX_ACTIVE_META: 2,
  META_RATE_LIMIT_PER_MIN: 20,
  SITEMAP_HYDRATE_CONCURRENCY: 2,
  SITEMAP_HYDRATE_LIMIT: 10,
  REQUEST_DEADLINE_MS: 25_000,
  SERVER_REQUEST_TIMEOUT_MS: 30_000,
  SERVER_HEADERS_TIMEOUT_MS: 15_000,
  MAX_SITEMAP_CHILDREN: 3,
  MAX_STATE_ENTRIES: 5_000,
  MAX_DESCRIPTION_CHARS: 2_000,
  DEFAULT_USER_AGENT:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
