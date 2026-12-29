import { LIMITS } from './config.js';

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

/**
 * Decode standard XML/HTML entities safely (no backtracking regex).
 */
export function decodeEntities(input) {
  if (typeof input !== 'string' || !input.includes('&')) return String(input || '');
  return input.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (match, entity) => {
    const lower = entity.toLowerCase();
    if (NAMED_ENTITIES[lower] !== undefined) return NAMED_ENTITIES[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
    } else if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
    }
    return match;
  });
}

/**
 * Remove <script> and <style> blocks in linear time using indexOf (zero ReDoS risk).
 */
function removeTagBlock(html, tagName) {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  const lower = html.toLowerCase();
  let out = '';
  let pos = 0;

  while (pos < html.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    const nextChar = lower[start + openToken.length];
    if (nextChar && nextChar !== '>' && nextChar !== '/' && !/\s/.test(nextChar)) {
      out += html.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += html.slice(pos, start);
    const end = lower.indexOf(closeToken, start + openToken.length);
    if (end === -1) {
      break;
    }
    pos = end + closeToken.length;
  }
  return out;
}

/**
 * Strip HTML tags safely in O(n) time without backtracking regexes.
 */
export function stripHtmlSafe(rawHtml, maxChars = LIMITS.MAX_DESCRIPTION_CHARS) {
  if (typeof rawHtml !== 'string' || !rawHtml) return '';
  let work = removeTagBlock(rawHtml, 'script');
  work = removeTagBlock(work, 'style');

  let out = '';
  let inTag = false;
  for (let i = 0; i < work.length; i++) {
    const ch = work[i];
    if (ch === '<') {
      inTag = true;
      out += ' ';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }

  const decoded = decodeEntities(out).replace(/\s+/g, ' ').trim();
  return maxChars > 0 && decoded.length > maxChars
    ? `${decoded.slice(0, maxChars - 1).trimEnd()}…`
    : decoded;
}

/**
 * Normalize a Shopify store domain or URL into `{ storeDomain, storeUrl, hostCandidates, collectionHandle }`.
 * Returns `null` if invalid (non-http/https, credentials, bad hostname).
 */
export function normalizeStoreInput(rawInput) {
  if (typeof rawInput !== 'string') return null;
  let value = rawInput.trim();
  if (!value) return null;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    if (!/^https?:\/\//i.test(value)) return null;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !value.includes('/')) {
    const afterColon = value.split(':')[1] || '';
    if (!/^\d+$/.test(afterColon)) return null;
    value = `https://${value}`;
  } else {
    value = `https://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const rawHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!rawHost || (!rawHost.includes('.') && rawHost !== 'localhost')) return null;
  if (!/^[a-z0-9.-]+$/.test(rawHost) && !rawHost.startsWith('[')) return null;

  const apexHost = rawHost.startsWith('www.') ? rawHost.slice(4) : rawHost;
  const portSuffix = parsed.port ? `:${parsed.port}` : '';
  const storeDomain = `${apexHost}${portSuffix}`;
  const storeUrl = `https://${rawHost}${portSuffix}`;
  const hostCandidates =
    rawHost === apexHost
      ? [`${apexHost}${portSuffix}`, `www.${apexHost}${portSuffix}`]
      : [`${rawHost}${portSuffix}`, `${apexHost}${portSuffix}`];

  let collectionHandle = null;
  const colMatch = parsed.pathname.match(/^\/collections\/([a-zA-Z0-9._-]+)(?:\/|$)/);
  if (colMatch && colMatch[1].toLowerCase() !== 'all') {
    collectionHandle = colMatch[1].toLowerCase();
  }

  return {
    input: rawInput,
    storeDomain,
    storeUrl,
    hostCandidates,
    collectionHandle,
    protocol: parsed.protocol === 'http:' && Boolean(parsed.port) ? 'http:' : 'https:',
  };
}

/**
 * Sanitize a collection handle slug.
 */
export function normalizeCollectionHandle(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const match = trimmed.match(/\/collections\/([a-z0-9._-]+)(?:\/|$)/);
  const candidate = match ? match[1] : trimmed.replace(/^\/+|\/+$/g, '');
  if (!/^[a-z0-9._-]{1,200}$/.test(candidate)) return null;
  return candidate;
}

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

/**
 * Normalize a single Shopify `/products.json` or `/products/<handle>.json` product object.
 * Computes `discountPct` strictly per variant (never cross-variant compareAtPriceMax vs priceMin).
 */
export function normalizeProduct(raw, storeDomain, storeUrl, source = 'products_json') {
  if (!raw || typeof raw !== 'object') return null;
  const handle = typeof raw.handle === 'string' ? raw.handle.trim() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!handle && !title) return null;

  const baseUrl = storeUrl.replace(/\/+$/, '');
  const url = handle ? `${baseUrl}/products/${handle}` : baseUrl;

  const rawVariants = Array.isArray(raw.variants) ? raw.variants : [];
  const variants = rawVariants.map((v) => ({
    sku: typeof v?.sku === 'string' && v.sku.trim() ? v.sku.trim() : null,
    title: typeof v?.title === 'string' ? v.title.trim() : null,
    price: toFiniteNumber(v?.price),
    compareAtPrice: toFiniteNumber(v?.compare_at_price),
    available: typeof v?.available === 'boolean' ? v.available : null,
  }));

  const prices = variants.map((v) => v.price).filter((p) => typeof p === 'number');
  const comparePrices = variants
    .map((v) => v.compareAtPrice)
    .filter((p) => typeof p === 'number' && p > 0);

  const priceMin = prices.length > 0 ? Math.min(...prices) : null;
  const priceMax = prices.length > 0 ? Math.max(...prices) : null;
  const compareAtPriceMax = comparePrices.length > 0 ? Math.max(...comparePrices) : null;

  // Strictly per-variant discount calculation (no cross-variant false positives)
  let discountPct = null;
  let maxDiscount = 0;
  let hasVariantWithBoth = false;
  for (const v of variants) {
    if (
      typeof v.price === 'number' &&
      typeof v.compareAtPrice === 'number' &&
      v.compareAtPrice > 0
    ) {
      hasVariantWithBoth = true;
      if (v.compareAtPrice > v.price) {
        const pct = ((v.compareAtPrice - v.price) / v.compareAtPrice) * 100;
        if (pct > maxDiscount) maxDiscount = pct;
      }
    }
  }
  if (maxDiscount > 0) {
    discountPct = Number(maxDiscount.toFixed(1));
  } else if (hasVariantWithBoth || prices.length > 0) {
    discountPct = 0;
  }

  let available = null;
  const availFlags = variants.map((v) => v.available).filter((a) => typeof a === 'boolean');
  if (availFlags.length > 0) {
    available = availFlags.some(Boolean);
  }

  let tags = [];
  if (Array.isArray(raw.tags)) {
    tags = raw.tags.map((t) => String(t).trim()).filter(Boolean);
  } else if (typeof raw.tags === 'string' && raw.tags.trim()) {
    tags = raw.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const images = (Array.isArray(raw.images) ? raw.images : [])
    .map((img) => {
      if (typeof img === 'string') return img.trim();
      if (img && typeof img.src === 'string') return img.src.trim();
      return '';
    })
    .filter(Boolean);

  return {
    storeDomain,
    productId: raw.id !== undefined && raw.id !== null ? String(raw.id) : null,
    handle,
    title: title || humanizeHandle(handle),
    vendor: typeof raw.vendor === 'string' && raw.vendor.trim() ? raw.vendor.trim() : null,
    productType:
      typeof raw.product_type === 'string' && raw.product_type.trim() ? raw.product_type.trim() : null,
    tags,
    url,
    priceMin,
    priceMax,
    compareAtPriceMax,
    discountPct,
    available,
    variantCount: variants.length,
    variants,
    images,
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : null,
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : null,
    descriptionText: stripHtmlSafe(raw.body_html || ''),
    source,
  };
}

export function humanizeHandle(handle) {
  return String(handle || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function unwrapCdataAndDecode(raw) {
  let text = String(raw || '').trim();
  if (text.startsWith('<![CDATA[') && text.endsWith(']]>')) {
    return text.slice(9, -3).trim();
  }
  // Handle mixed CDATA inside element
  if (text.includes('<![CDATA[')) {
    let out = '';
    let pos = 0;
    while (pos < text.length) {
      const start = text.indexOf('<![CDATA[', pos);
      if (start === -1) {
        out += decodeEntities(text.slice(pos));
        break;
      }
      out += decodeEntities(text.slice(pos, start));
      const end = text.indexOf(']]>', start + 9);
      if (end === -1) {
        out += text.slice(start + 9);
        break;
      }
      out += text.slice(start + 9, end);
      pos = end + 3;
    }
    return out.trim();
  }
  return decodeEntities(text);
}

/**
 * Find XML blocks matching `<tagName ...>...</tagName>` with strict tag-boundary checks
 * and linear scanning (supports attributes and whitespace, avoids `<urlset>` matching `<url>`).
 */
function extractXmlBlocks(xml, tagName, maxBlocks = Infinity) {
  const open = `<${tagName}`;
  const close = `</${tagName}>`;
  const blocks = [];
  let pos = 0;

  while (pos < xml.length && blocks.length < maxBlocks) {
    const start = xml.indexOf(open, pos);
    if (start === -1) break;
    const afterName = xml[start + open.length];
    if (
      afterName &&
      afterName !== '>' &&
      afterName !== '/' &&
      afterName !== ' ' &&
      afterName !== '\t' &&
      afterName !== '\r' &&
      afterName !== '\n'
    ) {
      pos = start + open.length;
      continue;
    }
    const afterOpen = xml.indexOf('>', start + open.length);
    if (afterOpen === -1) break;
    // Skip self-closing tags like <image:image />
    if (xml[afterOpen - 1] === '/') {
      pos = afterOpen + 1;
      continue;
    }
    const end = xml.indexOf(close, afterOpen + 1);
    if (end === -1) break;
    blocks.push(xml.slice(afterOpen + 1, end));
    pos = end + close.length;
  }

  return blocks;
}

/**
 * Extract the first `<tagName ...>...</tagName>` text value, supporting attributes, whitespace, and CDATA.
 */
function extractFirstXmlTag(block, tagName) {
  const inner = extractXmlBlocks(block, tagName, 1);
  if (inner.length === 0) return null;
  return unwrapCdataAndDecode(inner[0]);
}

/**
 * Parse Shopify `/sitemap.xml` index and return child product sitemap URLs.
 */
export function parseSitemapIndex(xml, maxChildren = LIMITS.MAX_SITEMAP_CHILDREN) {
  if (typeof xml !== 'string' || !xml) return [];
  const blocks = extractXmlBlocks(xml, 'sitemap', Math.max(1, maxChildren * 4));
  const urls = [];
  for (const block of blocks) {
    const loc = extractFirstXmlTag(block, 'loc');
    if (loc && /sitemap_products/i.test(loc) && /^https?:\/\//i.test(loc)) {
      urls.push(loc);
      if (urls.length >= maxChildren) break;
    }
  }
  return urls;
}

/**
 * Parse Shopify `sitemap_products_*.xml` into normalized unbilled fallback product stubs.
 * Handles tag attributes, whitespace, CDATA, malformed percent-escapes, and caps output count.
 */
export function parseProductSitemap(xml, storeDomain, storeUrl, maxProducts = Infinity) {
  if (typeof xml !== 'string' || !xml) return [];
  const limit = Number.isFinite(maxProducts) && maxProducts > 0 ? Math.trunc(maxProducts) : Infinity;
  const maxScanBlocks = limit === Infinity ? Infinity : Math.max(limit * 4, 2_000);
  const blocks = extractXmlBlocks(xml, 'url', maxScanBlocks);
  const products = [];
  const seen = new Set();

  for (const block of blocks) {
    if (products.length >= limit) break;
    const loc = extractFirstXmlTag(block, 'loc');
    if (!loc) continue;

    let parsedUrl;
    try {
      parsedUrl = new URL(loc);
    } catch {
      continue;
    }

    const match = parsedUrl.pathname.match(/\/products\/([^/?#]+)/i);
    if (!match) continue;

    let handle;
    try {
      handle = decodeURIComponent(match[1]).trim();
    } catch {
      handle = match[1].trim();
    }
    if (!handle || seen.has(handle.toLowerCase())) continue;
    seen.add(handle.toLowerCase());

    const lastmod = extractFirstXmlTag(block, 'lastmod');
    const imageBlocks = extractXmlBlocks(block, 'image:image', 10);
    const images = [];
    let imageTitle = null;
    let imageCaption = null;

    for (const imgBlock of imageBlocks) {
      const imgLoc = extractFirstXmlTag(imgBlock, 'image:loc');
      if (imgLoc && /^https?:\/\//i.test(imgLoc)) {
        images.push(imgLoc);
      }
      if (!imageTitle) imageTitle = extractFirstXmlTag(imgBlock, 'image:title');
      if (!imageCaption) imageCaption = extractFirstXmlTag(imgBlock, 'image:caption');
    }

    const baseUrl = storeUrl.replace(/\/+$/, '');
    products.push({
      storeDomain,
      productId: null,
      handle,
      title: imageTitle || humanizeHandle(handle),
      vendor: null,
      productType: null,
      tags: [],
      url: `${baseUrl}/products/${encodeURIComponent(handle)}`,
      priceMin: null,
      priceMax: null,
      compareAtPriceMax: null,
      discountPct: null,
      available: null,
      variantCount: 0,
      variants: [],
      images,
      publishedAt: null,
      updatedAt: lastmod || null,
      descriptionText: imageCaption ? stripHtmlSafe(imageCaption) : '',
      source: 'sitemap_fallback',
    });
  }

  return products;
}
