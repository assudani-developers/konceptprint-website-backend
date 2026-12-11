import { findById, insert, save } from './db.js';

// Every stock change goes through here so the movement log stays complete.
export function adjustStock(productId, change, reason, { note = '', ref = '', by = 'system' } = {}) {
  const p = findById('products', productId);
  if (!p) return null;
  const before = Number(p.stock) || 0;
  p.stock = before + Number(change);
  save();
  return insert('stockMoves', { productId, productName: p.name, sku: p.sku || '', change: Number(change), before, after: p.stock, reason, note, ref, by });
}
