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
  const sumWallet = round2(rows.filter((p) => p.kind === 'payment' && p.status === 'success' && p.provider === 'wallet').reduce((a, p) => a + p.amount, 0));
  const lastAttempt = rows.find((p) => p.kind === 'payment' && ONLINE.includes(p.provider));
  let status = 'pending';
  // A double payment that was given back leaves the order fully paid.
  if (refunded > 0) status = refunded >= paid - 0.5 ? 'refunded' : paid > o.total + 0.5 && kept >= o.total - 0.5 ? 'paid' : 'partially_refunded';
  else if (paid >= o.total - 0.5) status = 'paid';
  // Wallet money alone does not confirm an order whose rest is still to be paid online.
  else if (paid > (ONLINE.includes(o.paymentMethod) ? sumWallet : 0) + 0.001) status = 'partially_paid';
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

/**
 * Append-only history of every payment and refund: what changed, when, who said so and what the gateway answered.
 * Rows are never edited, so a dispute can be traced even after the ledger row has moved on.
 */
export function logPayment(row, event, { from = '', by = '', raw } = {}) {
  insert('paymentLogs', {
    paymentId: row.id || '', orderId: row.orderId || '', orderNumber: row.orderNumber || '', provider: row.provider || '', kind: row.kind || '', event,
    from, status: row.status || '', amount: row.amount ?? null, currency: 'INR', method: row.method || '', gatewayOrderId: row.provider === 'razorpay' ? row.ref || '' : row.txnId || '',
    gatewayPaymentId: row.provider === 'razorpay' ? row.txnId || '' : row.ref || '', note: row.note || '', by: by || row.by || 'system', raw: raw ?? null, at: new Date().toISOString(),
  });
}

export function recordPayment(order, { kind = 'payment', provider = 'manual', method = '', amount, status = 'success', txnId = '', ref = '', note = '', by = 'system', raw = null }) {
  const row = insert('payments', {
    orderId: order.id, orderNumber: order.number, customer: order.address?.name || '', kind, provider, method,
    amount: round2(Number(amount) || 0), status, txnId, ref, note, by, raw,
  });
  logPayment(row, 'created', { raw });
  syncOrderPayment(order.id);
  return row;
}

/** Changes a ledger row, updates the order from it, and waits until both are in the database. */
export async function savePayment(row, patch) {
  const was = findById('orders', row.orderId)?.paymentStatus;
  const from = row.status;
  const saved = update('payments', row.id, patch) || { ...row, ...patch };
  if (patch.status && patch.status !== from) logPayment(saved, 'status', { from, by: patch.by, raw: patch.raw });
  else if (patch.raw) logPayment(saved, 'checked', { from, raw: patch.raw });
  // Saved together with the payment, so the shipment and the emails still happen if the server stops right here.
  const now = syncOrderPayment(row.orderId);
  if (now && was !== 'paid' && now.paymentStatus === 'paid' && row.kind === 'payment' && ONLINE.includes(row.provider)) {
    update('orders', now.id, { paidStepsDue: true });
  }
  return persistMoney(row.orderId, row.id);
}

/** Puts a new ledger row in the database before anyone can pay on it. Throws if it could not be saved. */
export async function keepPayment(row) {
  try {
    await upsertRowDirect('payments', row);
  } catch {
    throw Object.assign(new Error('We could not start the payment just now. Nothing was charged. Please try again.'), { status: 503 });
  }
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
