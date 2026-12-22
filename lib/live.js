// Turns database writes into live updates. Writes are gathered for a moment, so one action
// (or a 500-row import) becomes one message per room. Messages carry ids, not private data.
import { col, findById, listenToWrites } from './db.js';
import { emitRealtime } from './infra/realtime.js';

const QUIET = new Set(['audit', 'errorLogs', 'resets', 'idempotencyKeys', 'outbox']);
const GATHER_MS = 80;
const MAX_IDS = 100;
let pending = new Map();
let timer = null;

/** What a customer's open order page needs to stay current. */
export const liveOrder = (o) => ({
  id: o.id, status: o.status, timeline: o.timeline, proofUrl: o.proofUrl, trackingId: o.trackingId, courier: o.courier, trackingUrl: o.trackingUrl,
  courierStatus: o.courierStatus, courierEtd: o.courierEtd, paymentStatus: o.paymentStatus, amountPaid: o.amountPaid, amountDue: o.amountDue,
  amountRefunded: o.amountRefunded, address: o.address,
});

function flush() {
  timer = null;
  const batch = pending;
  pending = new Map();
  const cols = {};
  for (const [name, rows] of batch) cols[name] = rows.size > MAX_IDS ? [] : [...rows.keys()];
  emitRealtime('admins', 'data:changed', { cols });

  for (const [id, op] of batch.get('orders') || []) {
    const o = op !== 'remove' && findById('orders', id);
    if (!o) continue;
    emitRealtime(`order:${id}`, 'order:updated', liveOrder(o));
    if (o.userId) emitRealtime(`user:${o.userId}`, 'order:updated', { id, number: o.number, status: o.status, paymentStatus: o.paymentStatus });
    emitRealtime('admins', 'order:updated', { id, status: o.status, paymentStatus: o.paymentStatus });
  }
  for (const id of (batch.get('quotes') || new Map()).keys()) {
    const q = findById('quotes', id);
    if (q?.userId) emitRealtime(`user:${q.userId}`, 'quote:updated', { id, status: q.status });
  }
  for (const id of (batch.get('users') || new Map()).keys()) emitRealtime(`user:${id}`, 'account:updated', { id });

  const products = batch.get('products');
  if (products || batch.has('categories') || batch.has('settings')) {
    const ids = products ? [...products.keys()] : [];
    emitRealtime('store', 'store:changed', {
      products: ids.length > MAX_IDS ? [] : ids.map((id) => { const p = findById('products', id); return { id, slug: p?.slug, active: !!p && p.active !== false, ...(p?.trackStock && p.stockStatus !== 'onbackorder' ? { stock: Math.max(0, Number(p.stock) || 0) } : {}) }; }),
      many: ids.length > MAX_IDS, categories: batch.has('categories'), settings: batch.has('settings'),
    });
  }
}

export function startLiveUpdates() {
  listenToWrites((name, row, op) => {
    if (QUIET.has(name)) return;
    // Taking the next invoice number is stored in settings on every order; that is not a settings change.
    if (name === 'settings' && row.keys.every((k) => /Seq$|NextNumber$|^migrations$/.test(k))) return;
    if (!pending.has(name)) pending.set(name, new Map());
    pending.get(name).set(row.id, op);
    if (!timer) { timer = setTimeout(flush, GATHER_MS); timer.unref?.(); }
  });
}
