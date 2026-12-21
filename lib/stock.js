import { findById, insert, update } from './db.js';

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
