#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BRAND, LIMITS, SERVICE_NAME, SERVICE_VERSION } from '../config.js';
import { createBillingQueue, resolveEffectiveMaxItems, sanitizeRequestId } from '../billing.js';
import {
  BillingError,
  FetchError,
  PayloadTooLargeError,
  PaymentRequiredError,
  RateLimitedError,
  ShopifyScraperError,
  UnauthorizedError,
  ValidationError,
} from '../errors.js';
import { getShopifyStoreMeta, scrapeShopifyStores } from '../scraper.js';
import { createMcpServer } from './server.js';

/**
 * Abort-aware counting semaphore shared across concurrent Standby requests
 * to prevent 256 MB RAM OOM spikes and waiter leaks on disconnect.
 */
export class ConcurrencySemaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  async acquire(signal) {
    if (signal?.aborted) {
      throw new FetchError('Request aborted while waiting for concurrency slot.', 499, {
        errorCode: 'ABORTED',
      });
    }
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(
            new FetchError('Request aborted while waiting for concurrency slot.', 499, {
              errorCode: 'ABORTED',
            }),
          );
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

/**
 * Simple in-memory per-tenant sliding-window rate limiter (60s window) for /v1/store & meta lookups.
 */
export class SlidingWindowLimiter {
  constructor(maxPerWindow = LIMITS.META_RATE_LIMIT_PER_MIN, windowMs = 60_000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  check(key) {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const prev = this.buckets.get(key) || [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= this.maxPerWindow) {
      this.buckets.set(key, active);
      throw new RateLimitedError(
        `Store metadata rate limit exceeded (${this.maxPerWindow} requests per minute).`,
      );
    }
    active.push(now);
    this.buckets.set(key, active);

    // Opportunistic cleanup to keep memory bounded
    if (this.buckets.size > 1_000) {
      for (const [k, list] of this.buckets.entries()) {
        if (!list.some((ts) => ts > cutoff)) this.buckets.delete(k);
      }
    }
  }
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseRequestUrl(req) {
  const rawPath = req.url || '/';
  try {
    const rawHost =
      typeof req.headers.host === 'string' && req.headers.host.trim()
        ? req.headers.host.trim()
        : 'localhost';
    return new URL(rawPath, `http://${rawHost}`);
  } catch {
    return new URL(rawPath, 'http://localhost');
  }
}

async function readJsonBody(req, maxBytes = LIMITS.MAX_REQUEST_BODY_BYTES) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      req.pause();
      throw new PayloadTooLargeError(`Request body exceeds ${maxBytes} byte limit.`);
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;

  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON in request body.');
  }
}

function buildCorsHeaders(corsOrigin) {
  return {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Api-Key, X-Actor-Request-Id, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function sendJson(res, statusCode, payload, corsHeaders, closeSocket = false) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...(closeSocket ? { Connection: 'close' } : {}),
    ...corsHeaders,
  });
  res.end(body, () => {
    if (closeSocket && res.socket && !res.socket.destroyed) {
      res.socket.destroy();
    }
  });
}

function assertStandaloneAuth(req, serverApiKey) {
  if (!serverApiKey) return;
  const authHeader = req.headers.authorization;
  const bearer =
    typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : undefined;
  const xApiKey =
    typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : undefined;
  const presented = bearer || xApiKey;
  if (!presented || !timingSafeEqualStr(presented, serverApiKey)) {
    throw new UnauthorizedError('Invalid or missing API key.');
  }
}

/**
 * Derive a STABLE caller identity for rate limiting (NEVER `x-actor-request-id`,
 * because Apify generates a unique ID per HTTP call).
 */
export function getStableRateLimitKey(req) {
  const userId = req.headers['x-apify-user-id'];
  if (typeof userId === 'string' && userId.trim()) {
    return `user:${crypto.createHash('sha256').update(userId.trim()).digest('hex').slice(0, 16)}`;
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.trim()) {
    return `auth:${crypto.createHash('sha256').update(auth.trim()).digest('hex').slice(0, 16)}`;
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) {
    return `key:${crypto.createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16)}`;
  }
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    const firstIp = fwd.split(',')[0].trim();
    if (firstIp) return `ip:${firstIp}`;
  }
  return `ip:${req.socket?.remoteAddress || 'unknown'}`;
}

function assertStandbyBillingPreconditions(req, onCharge) {
  if (typeof onCharge !== 'function') {
    throw new BillingError('Standby mode requires a configured billing handler (onCharge).', 500);
  }
  const requestId = sanitizeRequestId(req.headers['x-actor-request-id']);
  if (!requestId) {
    throw new ValidationError(
      'Missing or invalid x-actor-request-id header in Standby mode (expected /^[A-Za-z0-9._:-]{1,128}$/).',
    );
  }
  return requestId;
}

/**
 * Dual-mode Standby / Standalone HTTP server exposing:
 * - `GET /` & `GET /health` (honors `x-apify-container-server-readiness-probe` ONLY here)
 * - `POST /v1/products`
 * - `POST /v1/store` (dedicated semaphore, 16 KB body cap, rate limit, `store-meta` PPE event)
 * - `POST /mcp` (Stateless Streamable HTTP MCP)
 */
export function createHttpServer(baseOptions = {}) {
  const env = baseOptions.env || process.env;
  const isStandby = baseOptions.isStandby ?? env.APIFY_META_ORIGIN === 'STANDBY';
  const serverApiKey = baseOptions.serverApiKey ?? env.SERVER_API_KEY;
  const corsOrigin = baseOptions.corsOrigin ?? env.CORS_ORIGIN ?? '*';
  const corsHeaders = buildCorsHeaders(corsOrigin);
  const requestDeadlineMs = Number(baseOptions.requestDeadlineMs) || LIMITS.REQUEST_DEADLINE_MS;
  const productSemaphore = new ConcurrencySemaphore(
    Math.max(1, Number(baseOptions.globalMaxConcurrency) || LIMITS.GLOBAL_MAX_ACTIVE_STORES),
  );
  const metaSemaphore = new ConcurrencySemaphore(
    Math.max(1, Number(baseOptions.globalMaxMetaConcurrency) || LIMITS.GLOBAL_MAX_ACTIVE_META),
  );
  const metaLimiter = new SlidingWindowLimiter(
    Math.max(1, Number(baseOptions.metaRateLimitPerMin) || LIMITS.META_RATE_LIMIT_PER_MIN),
  );
  const metaGlobalLimiter = new SlidingWindowLimiter(
    Math.max(
      1,
      Number(baseOptions.metaGlobalRateLimitPerMin) || LIMITS.META_RATE_LIMIT_PER_MIN * 3,
    ),
  );

  function checkMetaRateLimits(req) {
    metaGlobalLimiter.check('global');
    metaLimiter.check(getStableRateLimitKey(req));
  }

  if (!isStandby && !serverApiKey && env.NODE_ENV !== 'test') {
    console.warn(
      `[${SERVICE_NAME}] WARNING: SERVER_API_KEY is unset in standalone mode. /v1/products, /v1/store, and /mcp are unauthenticated.`,
    );
  }

  const server = http.createServer(async (req, res) => {
    const abortController = new AbortController();
    const deadlineAt = Date.now() + requestDeadlineMs;
    const deadlineTimer = setTimeout(() => abortController.abort(), requestDeadlineMs);

    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    try {
      const url = parseRequestUrl(req);

      if (req.method === 'OPTIONS') {
        if (!res.headersSent) {
          res.writeHead(204, corsHeaders);
        }
        res.end();
        return;
      }

      // x-apify-container-server-readiness-probe is honored ONLY on GET / and GET /health
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        const isReadinessProbe = Boolean(req.headers['x-apify-container-server-readiness-probe']);
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: SERVICE_NAME,
            version: SERVICE_VERSION,
            publisher: `${BRAND.name} (${BRAND.handle})`,
            mode: isStandby ? 'standby' : 'standalone',
            probe: isReadinessProbe || undefined,
            endpoints: {
              health: '/health',
              products: 'POST /v1/products',
              store: 'POST /v1/store',
              mcp: 'POST /mcp',
            },
          },
          corsHeaders,
        );
        return;
      }

      if (url.pathname === '/v1/products') {
        if (req.method !== 'POST') {
          sendJson(
            res,
            405,
            {
              error: {
                code: 'METHOD_NOT_ALLOWED',
                status: 405,
                message: 'Method not allowed. Use POST /v1/products.',
              },
            },
            corsHeaders,
          );
          return;
        }

        let requestId;
        if (isStandby) {
          requestId = assertStandbyBillingPreconditions(req, baseOptions.onCharge);
        } else {
          assertStandaloneAuth(req, serverApiKey);
          requestId = sanitizeRequestId(req.headers['x-actor-request-id']);
        }

        const body = (await readJsonBody(req, LIMITS.MAX_REQUEST_BODY_BYTES)) || {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ValidationError('Request body must be a JSON object.');
        }
        if (isStandby && (body.stateKey !== undefined && body.stateKey !== null && String(body.stateKey).trim() !== '' || body.onlyChanged === true)) {
          throw new ValidationError(
            'stateKey and onlyChanged are supported in batch Actor runs only, not Standby HTTP mode.',
          );
        }

        const effectiveMaxItems = resolveEffectiveMaxItems(body.maxItems, {
          isStandby,
          env,
          hardMax: LIMITS.DEFAULT_MAX_ITEMS_REST,
        });

        const billing = createBillingQueue({
          isStandby,
          maxItems: effectiveMaxItems,
          requestId,
          scope: 'rest',
          onCharge: baseOptions.onCharge,
        });

        const result = await scrapeShopifyStores(
          { ...body, maxItems: effectiveMaxItems },
          {
            ...(baseOptions.scrapeOptions || {}),
            isStandby,
            env,
            maxStores: LIMITS.MAX_STORES_REST,
            hardMaxItems: LIMITS.DEFAULT_MAX_ITEMS_REST,
            billing,
            requestId,
            deadlineAt,
            signal: abortController.signal,
            acquireSlot: (sig) => productSemaphore.acquire(sig),
            releaseSlot: () => productSemaphore.release(),
            collectRecords: true,
          },
        );

        if (
          result.runSummary.chargeLimitReached &&
          result.products.length === 0 &&
          result.runSummary.billing.droppedUncharged > 0
        ) {
          throw new PaymentRequiredError(
            'Apify Actor charge limit reached for this request. Increase maxTotalChargeUsd.',
            { billing: result.runSummary.billing },
          );
        }

        sendJson(res, 200, result, corsHeaders);
        return;
      }

      if (url.pathname === '/v1/store') {
        if (req.method !== 'POST') {
          sendJson(
            res,
            405,
            {
              error: {
                code: 'METHOD_NOT_ALLOWED',
                status: 405,
                message: 'Method not allowed. Use POST /v1/store.',
              },
            },
            corsHeaders,
          );
          return;
        }

        let requestId;
        if (isStandby) {
          requestId = assertStandbyBillingPreconditions(req, baseOptions.onCharge);
        } else {
          assertStandaloneAuth(req, serverApiKey);
          requestId = sanitizeRequestId(req.headers['x-actor-request-id']);
        }

        checkMetaRateLimits(req);

        const body = (await readJsonBody(req, LIMITS.MAX_META_BODY_BYTES)) || {};
        const store =
          typeof body?.store === 'string'
            ? body.store
            : typeof body?.url === 'string'
              ? body.url
              : null;
        if (!store || !store.trim()) {
          throw new ValidationError('Request body must provide `store` (domain or URL).');
        }

        const billing = createBillingQueue({
          isStandby,
          maxItems: 1,
          requestId,
          scope: 'rest-meta',
          onCharge: baseOptions.onCharge,
        });

        let slotAcquired = false;
        try {
          await metaSemaphore.acquire(abortController.signal);
          slotAcquired = true;
          const summary = await getShopifyStoreMeta(store, {
            ...(baseOptions.scrapeOptions || {}),
            timeoutMs: body.timeoutMs,
            signal: abortController.signal,
          });
          if (summary.status === 'ok') {
            await billing.chargeStoreMeta(summary.storeDomain);
          }
          sendJson(res, 200, summary, corsHeaders);
        } finally {
          if (slotAcquired) metaSemaphore.release();
        }
        return;
      }

      if (url.pathname === '/mcp') {
        for (const [k, v] of Object.entries(corsHeaders)) {
          if (!res.headersSent) res.setHeader(k, v);
        }

        if (req.method !== 'POST') {
          sendJson(
            res,
            405,
            {
              jsonrpc: '2.0',
              error: {
                code: -32000,
                message: 'Method not allowed. Use POST /mcp for stateless Streamable HTTP MCP requests.',
              },
              id: null,
            },
            corsHeaders,
          );
          return;
        }

        let requestId;
        if (isStandby) {
          requestId = assertStandbyBillingPreconditions(req, baseOptions.onCharge);
        } else {
          assertStandaloneAuth(req, serverApiKey);
          requestId = sanitizeRequestId(req.headers['x-actor-request-id']);
        }

        const parsedBody = await readJsonBody(req, LIMITS.MAX_REQUEST_BODY_BYTES);
        const mcpServer = createMcpServer({
          requestId,
          isStandby,
          signal: abortController.signal,
          acquireSlot: (sig) => productSemaphore.acquire(sig),
          releaseSlot: () => productSemaphore.release(),
          acquireMetaSlot: (sig) => metaSemaphore.acquire(sig),
          releaseMetaSlot: () => metaSemaphore.release(),
          checkMetaRateLimit: () => checkMetaRateLimits(req),
          onCharge: baseOptions.onCharge,
          scrapeOptions: {
            ...(baseOptions.scrapeOptions || {}),
            env,
            deadlineAt,
          },
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        res.on('close', () => {
          transport.close().catch(() => {});
          mcpServer.close().catch(() => {});
        });

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      sendJson(
        res,
        404,
        {
          error: {
            code: 'NOT_FOUND',
            status: 404,
            message: `Route ${req.method} ${url.pathname} not found.`,
          },
        },
        corsHeaders,
      );
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof ShopifyScraperError) {
        sendJson(res, err.statusCode, err.toJSON(), corsHeaders, err instanceof PayloadTooLargeError);
        return;
      }
      if (
        err?.statusCode === 402 ||
        err?.type === 'charge-limit-reached' ||
        /charge.?limit/i.test(err?.message || '')
      ) {
        sendJson(
          res,
          402,
          new PaymentRequiredError(err?.message || 'Charge limit reached.').toJSON(),
          corsHeaders,
        );
        return;
      }
      sendJson(
        res,
        500,
        {
          error: {
            code: 'INTERNAL_ERROR',
            status: 500,
            message: err?.message || 'Unexpected server error.',
          },
        },
        corsHeaders,
      );
    } finally {
      clearTimeout(deadlineTimer);
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
    }
  });

  server.requestTimeout = LIMITS.SERVER_REQUEST_TIMEOUT_MS;
  server.headersTimeout = LIMITS.SERVER_HEADERS_TIMEOUT_MS;
  return server;
}

export function attachGracefulShutdown(server, onClose) {
  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[${SERVICE_NAME}] Received ${sig}, shutting down gracefully...\n`);
    server.close(() => {
      if (typeof onClose === 'function') {
        Promise.resolve(onClose()).finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  const port = Number(
    process.env.ACTOR_WEB_SERVER_PORT || process.env.ACTOR_STANDBY_PORT || process.env.PORT || 4321,
  );
  const host = process.env.HOST || '0.0.0.0';
  const server = createHttpServer();
  attachGracefulShutdown(server);
  server.listen(port, host, () => {
    process.stdout.write(
      `[${SERVICE_NAME}] Listening on http://${host}:${port} (GET /health, POST /v1/products, POST /v1/store, POST /mcp)\n`,
    );
  });
}
