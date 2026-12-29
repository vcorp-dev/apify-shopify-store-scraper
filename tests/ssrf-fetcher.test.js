import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  isDisallowedIp,
  isAmbiguousNumericHost,
  validateAndResolveUrl,
} from '../src/ssrf.js';
import {
  MAX_RESPONSE_BYTES,
  decompressWithCap,
  isAllowedContentType,
  safeFetchData,
} from '../src/fetcher.js';
import { PayloadTooLargeError, SsrfBlockedError } from '../src/errors.js';

describe('SSRF validation', () => {
  it('blocks loopback, RFC1918, metadata, CGNAT, and reserved IPv4 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.2.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.5',
      '224.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      assert.equal(isDisallowedIp(ip), true, `Expected ${ip} to be blocked`);
    }
  });

  it('blocks IPv6 loopback, ULA, link-local, mapped, NAT64 64:ff9b::/32, and zone IDs', () => {
    const blocked = [
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:93.184.216.34',
      '::ffff:0:127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::1',
      '64:ff9b:abcd::1',
      '2001:db8::1',
      '2001::1',
      '2002:7f00:0001::',
    ];
    for (const ip of blocked) {
      assert.equal(isDisallowedIp(ip), true, `Expected ${ip} to be blocked`);
    }
  });

  it('allows global unicast public IPv4 and IPv6 addresses', () => {
    assert.equal(isDisallowedIp('93.184.216.34'), false);
    assert.equal(isDisallowedIp('23.227.38.65'), false);
    assert.equal(isDisallowedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
  });

  it('blocks ambiguous numeric hostnames', () => {
    assert.equal(isAmbiguousNumericHost('0x7f000001'), true);
    assert.equal(isAmbiguousNumericHost('2130706433'), true);
    assert.equal(isAmbiguousNumericHost('127.1'), true);
    assert.equal(isAmbiguousNumericHost('0177.0.0.1'), true);
    assert.equal(isAmbiguousNumericHost('allbirds.com'), false);
  });

  it('rejects disallowed schemes, embedded credentials, non-80/443 ports, and metadata hosts', async () => {
    await assert.rejects(() => validateAndResolveUrl('file:///etc/passwd'), SsrfBlockedError);
    await assert.rejects(() => validateAndResolveUrl('ftp://example.com/a'), SsrfBlockedError);
    await assert.rejects(() => validateAndResolveUrl('https://user:pass@example.com/'), SsrfBlockedError);
    await assert.rejects(() => validateAndResolveUrl('https://example.com:8443/products.json'), SsrfBlockedError);
    await assert.rejects(() => validateAndResolveUrl('http://metadata.google.internal/computeMetadata/v1/'), SsrfBlockedError);
    await assert.rejects(() => validateAndResolveUrl('http://169.254.169.254/latest/meta-data/'), SsrfBlockedError);
  });

  it('enforces DNS-first check across all returned records and DNS timeout', async () => {
    await assert.rejects(
      () =>
        validateAndResolveUrl('https://evil.example/products.json', {
          dnsLookup: async () => [
            { address: '23.227.38.65', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ],
        }),
      SsrfBlockedError,
    );

    await assert.rejects(
      () =>
        validateAndResolveUrl('https://slow.example/products.json', {
          dnsTimeoutMs: 250,
          dnsLookup: () => new Promise(() => {}),
        }),
      SsrfBlockedError,
    );
  });
});

describe('Pinned fetcher', () => {
  it('allows only JSON and XML content types', () => {
    assert.equal(isAllowedContentType('application/json; charset=utf-8'), true);
    assert.equal(isAllowedContentType('application/ld+json'), true);
    assert.equal(isAllowedContentType('application/xml; charset=utf-8'), true);
    assert.equal(isAllowedContentType('text/xml'), true);
    assert.equal(isAllowedContentType('text/html; charset=utf-8'), false);
    assert.equal(isAllowedContentType('application/octet-stream'), false);
    assert.equal(isAllowedContentType(''), false);
  });

  it('caps MAX_RESPONSE_BYTES at 5 MB and blocks zip bombs on decompression', async () => {
    assert.equal(MAX_RESPONSE_BYTES, 5 * 1024 * 1024);
    const big = Buffer.alloc(16 * 1024, 'A');
    const gz = zlib.gzipSync(big);
    await assert.rejects(() => decompressWithCap(gz, 'gzip', 4096), PayloadTooLargeError);
    const ok = await decompressWithCap(gz, 'gzip', 32 * 1024);
    assert.equal(ok.length, big.length);
  });

  it('validates each redirect hop manually and caps at 3 hops', async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        safeFetchData('https://shop.example/products.json', {
          dnsLookup: async (host) =>
            host === 'internal.example'
              ? [{ address: '10.0.0.5', family: 4 }]
              : [{ address: '23.227.38.65', family: 4 }],
          requestImpl: async () => {
            calls += 1;
            return {
              statusCode: 302,
              headers: { location: 'http://internal.example/secret' },
              body: Buffer.alloc(0),
              contentType: 'text/plain',
              contentEncoding: '',
              skippedBody: true,
            };
          },
        }),
      SsrfBlockedError,
    );
    assert.equal(calls, 1);

    await assert.rejects(
      () =>
        safeFetchData('https://shop.example/products.json', {
          dnsLookup: async () => [{ address: '23.227.38.65', family: 4 }],
          requestImpl: async () => ({
            statusCode: 301,
            headers: { location: 'https://shop.example/next' },
            body: Buffer.alloc(0),
            contentType: '',
            contentEncoding: '',
            skippedBody: true,
          }),
        }),
      /Exceeded maximum redirect hops/,
    );
  });
});
