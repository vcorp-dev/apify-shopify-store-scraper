import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { LIMITS } from './config.js';
import { FetchError, PayloadTooLargeError, SsrfBlockedError } from './errors.js';
import { validateAndResolveUrl } from './ssrf.js';

export const MIN_TIMEOUT_MS = LIMITS.MIN_TIMEOUT_MS;
export const DEFAULT_TIMEOUT_MS = LIMITS.DEFAULT_TIMEOUT_MS;
export const MAX_TIMEOUT_MS = LIMITS.MAX_TIMEOUT_MS;
export const MAX_RESPONSE_BYTES = LIMITS.MAX_RESPONSE_BYTES;
export const MAX_REDIRECT_HOPS = LIMITS.MAX_REDIRECT_HOPS;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_CONTENT_TYPE_REGEX =
  /^(?:application\/(?:[a-z0-9.+-]+\+)?json|text\/json|application\/xml|text\/xml|application\/(?:rss|atom)\+xml)\s*(?:;|$)/i;

export function createPinnedLookup(address, family) {
  return function pinnedLookup(_hostname, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts && typeof opts === 'object' && opts.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

export function formatHostHeader(hostname, port, isHttps) {
  const formattedHost = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const defaultPort = isHttps ? 443 : 80;
  return port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
}

export function isAllowedContentType(contentType) {
  if (!contentType || typeof contentType !== 'string') return false;
  return ALLOWED_CONTENT_TYPE_REGEX.test(contentType.trim());
}

export function decompressWithCap(rawBuffer, encoding, maxBytes) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') {
    if (rawBuffer.length > maxBytes) {
      throw new PayloadTooLargeError(`Response exceeded ${maxBytes} byte cap.`);
    }
    return Promise.resolve(rawBuffer);
  }

  let inflater;
  if (enc === 'gzip' || enc === 'x-gzip') {
    inflater = zlib.createGunzip({ maxOutputLength: maxBytes });
  } else if (enc === 'deflate') {
    inflater = zlib.createInflate({ maxOutputLength: maxBytes });
  } else if (enc === 'br') {
    inflater = zlib.createBrotliDecompress({ maxOutputLength: maxBytes });
  } else {
    if (rawBuffer.length > maxBytes) {
      throw new PayloadTooLargeError(`Response exceeded ${maxBytes} byte cap.`);
    }
    return Promise.resolve(rawBuffer);
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };

    inflater.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
        return;
      }
      chunks.push(chunk);
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    inflater.on('error', (err) => {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        fail(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
        return;
      }
      if (enc === 'deflate' && !settled) {
        settled = true;
        zlib.inflateRaw(rawBuffer, { maxOutputLength: maxBytes }, (rawErr, out) => {
          if (rawErr) {
            if (rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
              reject(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
            } else {
              reject(new FetchError(`Failed to decompress response: ${rawErr.message}`, 502));
            }
            return;
          }
          resolve(out);
        });
        return;
      }
      fail(new FetchError(`Failed to decompress response (${enc}): ${err.message}`, 502));
    });

    inflater.end(rawBuffer);
  });
}

function performPinnedRequest(target, { signal, maxBytes, userAgent, accept }) {
  const isHttps = target.protocol === 'https:';
  const transport = isHttps ? https : http;
  const hostHeader = formatHostHeader(target.hostname, target.port, isHttps);
  const isIpLiteral = net.isIP(target.hostname) !== 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.url.pathname}${target.url.search}`,
        method: 'GET',
        agent: false,
        autoSelectFamily: false,
        lookup: createPinnedLookup(target.pinnedAddress, target.pinnedFamily),
        servername: isHttps && !isIpLiteral ? target.hostname : undefined,
        signal,
        headers: {
          Host: hostHeader,
          'User-Agent': userAgent,
          Accept: accept,
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const headers = res.headers || {};
        const contentType = String(headers['content-type'] || '').trim();
        const contentEncoding = String(headers['content-encoding'] || '').trim();

        // Immediately destroy socket on redirects (never drain unbounded body)
        if (REDIRECT_STATUSES.has(statusCode)) {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({ statusCode, headers, body: Buffer.alloc(0), contentType, contentEncoding, skippedBody: true });
          }
          return;
        }

        // Reject oversized declared Content-Length before streaming
        const rawLength = headers['content-length'];
        if (rawLength !== undefined) {
          const declaredLen = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            res.destroy();
            req.destroy();
            finishErr(new PayloadTooLargeError(`Declared Content-Length ${declaredLen} exceeds ${maxBytes} byte cap.`));
            return;
          }
        }

        // Immediately destroy socket on non-JSON / non-XML Content-Type
        if (!isAllowedContentType(contentType)) {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({ statusCode, headers, body: Buffer.alloc(0), contentType, contentEncoding, skippedBody: true });
          }
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            finishErr(new PayloadTooLargeError(`Response body exceeded ${maxBytes} byte cap.`));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers,
            body: Buffer.concat(chunks, totalBytes),
            contentType,
            contentEncoding,
            skippedBody: false,
          });
        });

        res.on('error', (err) => {
          if (err?.name === 'AbortError' || signal?.aborted) {
            finishErr(
              new FetchError(`Request aborted or timed out for ${target.url.toString()}`, 504, {
                errorCode: 'ETIMEDOUT',
              }),
            );
            return;
          }
          finishErr(new FetchError(`Response stream failed: ${err.message}`, 502, { errorCode: err?.code }));
        });
      },
    );

    req.on('error', (err) => {
      if (err?.name === 'AbortError' || signal?.aborted) {
        finishErr(
          new FetchError(`Request aborted or timed out for ${target.url.toString()}`, 504, {
            errorCode: 'ETIMEDOUT',
          }),
        );
        return;
      }
      finishErr(new FetchError(`HTTP request failed for ${target.hostname}: ${err.message}`, 502, { errorCode: err?.code }));
    });

    req.end();
  });
}

/**
 * SSRF-hardened HTTP(S) GET fetcher restricted to JSON and XML responses.
 */
export async function safeFetchData(rawUrl, options = {}) {
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS),
  );
  const maxBytes = Math.min(
    MAX_RESPONSE_BYTES,
    Math.max(1024, Number(options.maxBytes) || MAX_RESPONSE_BYTES),
  );
  const maxRedirects = Math.min(MAX_REDIRECT_HOPS, Math.max(0, options.maxRedirects ?? MAX_REDIRECT_HOPS));
  const userAgent = options.userAgent || LIMITS.DEFAULT_USER_AGENT;
  const accept = options.accept || 'application/json, application/xml, text/xml;q=0.9';
  const requestImpl = options.requestImpl || performPinnedRequest;

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new FetchError(`Request aborted before start for ${rawUrl}`, 499, { errorCode: 'ABORTED' });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const redirectChain = [];
  let currentUrl = rawUrl;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (controller.signal.aborted) {
        throw new FetchError(`Request aborted or timed out for ${currentUrl}`, 504, { errorCode: 'ETIMEDOUT' });
      }

      const resolved = await validateAndResolveUrl(currentUrl, {
        dnsLookup: options.dnsLookup,
        dnsTimeoutMs: options.dnsTimeoutMs,
        allowedPorts: options.allowedPorts,
      });

      const res = await requestImpl(resolved, {
        signal: controller.signal,
        maxBytes,
        userAgent,
        accept,
      });

      if (REDIRECT_STATUSES.has(res.statusCode)) {
        const rawLoc = res.headers?.location;
        const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
        if (!location || typeof location !== 'string') {
          throw new FetchError(`Redirect HTTP ${res.statusCode} missing Location header.`, 502);
        }
        if (hop >= maxRedirects) {
          throw new FetchError(`Exceeded maximum redirect hops (${maxRedirects}).`, 502, {
            redirectChain,
          });
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, resolved.url.toString()).toString();
        } catch {
          throw new SsrfBlockedError(`Blocked invalid redirect Location: ${location}`);
        }
        redirectChain.push(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      const decoded =
        res.body.length === 0
          ? res.body
          : await decompressWithCap(res.body, res.contentEncoding, maxBytes);

      return {
        url: rawUrl,
        finalUrl: resolved.url.toString(),
        statusCode: res.statusCode,
        headers: res.headers,
        contentType: res.contentType,
        skippedBody: Boolean(res.skippedBody),
        text: decoded.toString('utf8'),
        byteLength: decoded.length,
        redirectChain,
        pinnedIp: resolved.pinnedAddress,
      };
    }

    throw new FetchError(`Exceeded maximum redirect hops (${maxRedirects}).`, 502);
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
