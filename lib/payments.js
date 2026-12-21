// Payment ledger. Every money movement on an order (online attempt, manual receipt, refund)
// is a row in `payments`; the order's paymentStatus / amountPaid are always derived from it.
import { col, findById, insert, update, upsertRowDirect } from './db.js';
import { withLock } from './infra/redisClient.js';
import { round2 } from './pricing.js';

export const PAYMENT_STATUSES = ['pending', 'partially_paid', 'paid', 'failed', 'partially_refunded', 'refunded'];
const ONLINE = ['phonepe', 'razorpay'];

/** All changes to one order's money go through this, so two clicks, a webhook and the sweep cannot overlap. */
export const withOrderMoney = (orderId, fn) => withLock(`money:${orderId}`, fn);

export function syncOrderPayment(orderId) {
  const o = findById('orders', orderId);
  if (!o) return null;
  const rows = col('payments').filter((p) => p.orderId === o.id);
  const sum = (kind, status) => round2(rows.filter((p) => p.kind === kind && p.status === status).reduce((a, p) => a + p.amount, 0));
  const paid = sum('payment', 'success');
  const refunded = sum('refund', 'success');
  const kept = round2(paid - refunded);
  const lastAttempt = rows.find((p) => p.kind === 'payment' && ONLINE.includes(p.provider));
  let status = 'pending';
  // A double payment that was given back leaves the order fully paid.
  if (refunded > 0) status = refunded >= paid - 0.5 ? 'refunded' : paid > o.total + 0.5 && kept >= o.total - 0.5 ? 'paid' : 'partially_refunded';
  else if (paid >= o.total - 0.5) status = 'paid';
  else if (paid > 0) status = 'partially_paid';
  else if (lastAttempt?.status === 'failed') status = 'failed';
  const extra = round2(kept - o.total);
  const patch = {
    amountPaid: paid, amountRefunded: refunded, refundPending: sum('refund', 'pending'),
    amountDue: round2(Math.max(0, o.total - paid)), overpaid: extra > 0.5 ? extra : 0, paymentStatus: status,
  };
  if (status === 'paid' && !o.paidAt) patch.paidAt = new Date().toISOString();
  // Money that arrives after the order was cancelled has to go back to the customer.
  if (o.status === 'cancelled') patch.refundDue = kept > 0.5;
  const was = o.paymentStatus;
  const out = update('orders', o.id, patch);
  if (was !== status) {
    out.timeline = [...(out.timeline || []), { status: out.status, at: new Date().toISOString(), note: `Payment ${status.replace('_', ' ')}` }];
    // Confirm an online order automatically once it is fully paid.
    if (status === 'paid' && out.status === 'placed') {
      out.status = 'confirmed';
      out.timeline.push({ status: 'confirmed', at: new Date().toISOString(), note: 'Confirmed after payment' });
    }
    update('orders', o.id, { timeline: out.timeline, status: out.status });
  }
  return findById('orders', o.id);
}

export function recordPayment(order, { kind = 'payment', provider = 'manual', method = '', amount, status = 'success', txnId = '', ref = '', note = '', by = 'system', raw = null }) {
  const row = insert('payments', {
    orderId: order.id, orderNumber: order.number, customer: order.address?.name || '', kind, provider, method,
    amount: round2(Number(amount) || 0), status, txnId, ref, note, by, raw,
  });
  syncOrderPayment(order.id);
  return row;
}

/** Changes a ledger row, updates the order from it, and waits until both are in the database. */
export async function savePayment(row, patch) {
  update('payments', row.id, patch);
  return persistMoney(row.orderId, row.id);
}

export async function persistMoney(orderId, paymentId) {
  const order = syncOrderPayment(orderId);
  const row = paymentId && findById('payments', paymentId);
  await Promise.all([
    row && upsertRowDirect('payments', row).catch(() => {}),
    order && upsertRowDirect('orders', order).catch(() => {}),
  ]);
  return order;
}

/** What can still be given back, counting refunds that are on their way. */
export const refundableNow = (o) => round2((o.amountPaid || 0) - (o.amountRefunded || 0) - (o.refundPending || 0));
