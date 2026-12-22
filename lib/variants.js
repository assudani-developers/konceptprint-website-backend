// Product variations (colour, material…) and what "in stock" means for a product.
// A variation can carry its own price, photo, SKU and stock. An empty stock box means it shares the product's stock.
import { round2 } from './pricing.js';

export const PRODUCT_STATUSES = ['published', 'draft', 'pending', 'private'];
export const VISIBILITIES = ['visible', 'catalog', 'search', 'hidden'];
export const STOCK_STATUSES = ['instock', 'outofstock', 'onbackorder'];
export const TAX_STATUSES = ['taxable', 'shipping', 'none'];

/** "active" decides what is live; the status only adds why a product is not. */
export const statusOf = (p) => (p.active ? 'published' : PRODUCT_STATUSES.includes(p.status) && p.status !== 'published' ? p.status : 'draft');
export const inShop = (p) => p.active && !['search', 'hidden'].includes(p.visibility);
export const inSearch = (p) => p.active && !['catalog', 'hidden'].includes(p.visibility);

export const ownStock = (v) => v && v.stock !== null && v.stock !== undefined && v.stock !== '';
export const backorder = (p) => p.stockStatus === 'onbackorder';

/** How many can be bought now: a number, or null when there is no limit. */
export function available(p, v = null) {
  if (p.stockStatus === 'outofstock' || v?.active === false) return 0;
  if (backorder(p)) return null;
  if (ownStock(v)) return Math.max(0, Number(v.stock) || 0);
  return p.trackStock ? Math.max(0, Number(p.stock) || 0) : null;
}

export function inStock(p, minQty = 1) {
  const enough = (n) => n === null || n >= minQty;
  const live = (p.variants || []).filter((v) => v.active !== false);
  if (live.length && live.some((v) => enough(available(p, v)))) return true;
  // Combinations without a variation of their own use the product's stock.
  if (live.length && live.every(ownStock) && coversAll(p)) return false;
  return enough(available(p));
}

/** Every choice of the variation options has a variation. */
function coversAll(p) {
  const opts = (p.options || []).filter((o) => o.variation);
  if (!opts.length) return false;
  const combos = opts.reduce((n, o) => n * o.values.length, 1);
  return (p.variants || []).filter((v) => opts.every((o) => v.match?.[o.name])).length >= combos;
}

const text = (v, n) => String(v ?? '').trim().slice(0, n);
const num = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.max(0, Number(v)));

/**
 * Variations as sent by the admin form, checked against the product's options.
 * `stockWas` is the stock the form was opened with: when the person did not touch it, orders
 * that came in meanwhile keep their effect.
 */
export function cleanVariants(list, options = [], current = [], uid = () => '') {
  const seen = new Set();
  const out = [];
  for (const v of (Array.isArray(list) ? list : []).slice(0, 200)) {
    const match = {};
    for (const o of options) {
      const val = v?.match?.[o.name];
      if (val && o.values.some((x) => x.label === val)) match[o.name] = val;
    }
    const key = JSON.stringify(match);
    if (!Object.keys(match).length || seen.has(key)) continue;
    seen.add(key);
    const old = current.find((x) => x.id && x.id === v.id);
    const stock = num(v.stock);
    const untouched = old && 'stockWas' in v && num(v.stockWas) === stock;
    const price = num(v.price);
    out.push({
      id: old?.id || uid(),
      match,
      price: price > 0 ? round2(price) : null,
      stock: untouched ? old.stock ?? null : stock === null ? null : Math.floor(stock),
      sku: text(v.sku, 60),
      barcode: text(v.barcode, 60),
      image: text(v.image, 500),
      active: v.active !== false,
    });
  }
  return out;
}
