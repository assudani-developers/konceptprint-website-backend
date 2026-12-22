import { findById, insert, update } from './db.js';
import { ownStock } from './variants.js';

// Every stock change goes through here so the movement log stays complete.
export function adjustStock(productId, change, reason, { note = '', ref = '', by = 'system' } = {}) {
  const p = findById('products', productId);
  if (!p) return null;
  const before = Number(p.stock) || 0;
  const after = before + Number(change);
  // Writes this one product; saving the whole catalogue here was slow and could overwrite newer stock.
  update('products', p.id, { stock: after });
  return insert('stockMoves', { productId, productName: p.name, sku: p.sku || '', change: Number(change), before, after, reason, note, ref, by });
}

/** Stock of one variation, for variations that keep their own count. */
export function adjustVariantStock(productId, variantId, change, reason, { note = '', ref = '', by = 'system' } = {}) {
  const p = findById('products', productId);
  const v = p?.variants?.find((x) => x.id === variantId);
  if (!ownStock(v)) return null;
  const before = Number(v.stock) || 0;
  const after = before + Number(change);
  update('products', p.id, { variants: p.variants.map((x) => (x.id === variantId ? { ...x, stock: after } : x)) });
  return insert('stockMoves', { productId, variantId, productName: variantName(p, v), sku: v.sku || p.sku || '', change: Number(change), before, after, reason, note, ref, by });
}
export const variantName = (p, v) => `${p.name} (${Object.values(v.match || {}).join(', ')})`;

/** Put an order line's pieces back (qty > 0) or take them (qty < 0), from the place they were counted. */
export function adjustLineStock(line, qty, reason, opts = {}) {
  const p = findById('products', line.productId);
  if (!p) return null;
  if (line.variantStock) return adjustVariantStock(p.id, line.variantId, qty, reason, opts);
  return p.trackStock ? adjustStock(p.id, qty, reason, opts) : null;
}
