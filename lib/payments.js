// Payment ledger. Every money movement on an order (online attempt, manual receipt, refund)
// is a row in `payments`; the order's paymentStatus / amountPaid are always derived from it.
import { col, findById, insert, update } from './db.js';
import { round2 } from './pricing.js';

export const PAYMENT_STATUSES = ['pending', 'partially_paid', 'paid', 'failed', 'partially_refunded', 'refunded'];

export function syncOrderPayment(orderId) {
  const o = findById('orders', orderId);
  if (!o) return null;
  const rows = col('payments').filter((p) => p.orderId === o.id);
  const paid = round2(rows.filter((p) => p.kind === 'payment' && p.status === 'success').reduce((a, p) => a + p.amount, 0));
  const refunded = round2(rows.filter((p) => p.kind === 'refund' && p.status === 'success').reduce((a, p) => a + p.amount, 0));
  const lastAttempt = rows.find((p) => p.kind === 'payment' && p.provider === 'phonepe');
  let status = 'pending';
  if (refunded > 0) status = refunded >= paid - 0.5 ? 'refunded' : 'partially_refunded';
  else if (paid >= o.total - 0.5) status = 'paid';
  else if (paid > 0) status = 'partially_paid';
  else if (lastAttempt?.status === 'failed') status = 'failed';
  const patch = { amountPaid: paid, amountRefunded: refunded, amountDue: round2(Math.max(0, o.total - paid)), paymentStatus: status };
  if (status === 'paid' && !o.paidAt) patch.paidAt = new Date().toISOString();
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
