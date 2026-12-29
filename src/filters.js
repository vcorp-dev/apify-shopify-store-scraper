/**
 * Return true if a normalized product satisfies all configured filters.
 *
 * @param {object} product
 * @param {object} [filters]
 * @param {string} [filters.query]
 * @param {string} [filters.vendor]
 * @param {string} [filters.productType]
 * @param {string} [filters.tag]
 * @param {boolean} [filters.inStockOnly]
 * @param {number} [filters.minDiscountPct]
 */
export function matchesProductFilters(product, filters = {}) {
  if (!product) return false;

  if (filters.inStockOnly && product.available !== true) {
    return false;
  }

  const minDiscount = Number(filters.minDiscountPct);
  if (Number.isFinite(minDiscount) && minDiscount > 0) {
    if (typeof product.discountPct !== 'number' || product.discountPct < minDiscount) {
      return false;
    }
  }

  if (typeof filters.vendor === 'string' && filters.vendor.trim()) {
    const needle = filters.vendor.trim().toLowerCase();
    const haystack = String(product.vendor || '').toLowerCase();
    if (!haystack.includes(needle)) return false;
  }

  if (typeof filters.productType === 'string' && filters.productType.trim()) {
    const needle = filters.productType.trim().toLowerCase();
    const haystack = String(product.productType || '').toLowerCase();
    if (!haystack.includes(needle)) return false;
  }

  if (typeof filters.tag === 'string' && filters.tag.trim()) {
    const needle = filters.tag.trim().toLowerCase();
    const tags = Array.isArray(product.tags) ? product.tags : [];
    const hit = tags.some((t) => String(t).toLowerCase() === needle || String(t).toLowerCase().includes(needle));
    if (!hit) return false;
  }

  if (typeof filters.query === 'string' && filters.query.trim()) {
    const needle = filters.query.trim().toLowerCase();
    const skuText = Array.isArray(product.variants)
      ? product.variants.map((v) => v?.sku || '').join(' ')
      : '';
    const blob = [
      product.title,
      product.vendor,
      product.productType,
      product.handle,
      (product.tags || []).join(' '),
      product.descriptionText,
      skuText,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    if (!blob.includes(needle)) return false;
  }

  return true;
}
