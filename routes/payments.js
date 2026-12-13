import { Router } from 'express';
import { findById, update, col, getSettings, upsertRowDirect, withTransaction, writeOutboxEvent } from '../lib/db.js';
import { createPayment, verifyCallback, phonepeConfigured, checkStatus, newTxnId } from '../lib/phonepe.js';
import {
  razorpayConfigured,
  razorpayKeyId,
  createRazorpayOrder,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
  fetchRazorpayOrderPayments,
} from '../lib/razorpay.js';
import { recordPayment, syncOrderPayment } from '../lib/payments.js';
import { rateLimit } from '../lib/rateLimit.js';
import { restoreStock } from './orders.js';
import { round2 } from '../lib/pricing.js';
import { currentRequestId } from '../lib/infra/observability.js';
import { nudgeOutboxDispatcher } from '../lib/workers.js';

const r = Router();

r.get('/config', (_req, res) => {
  const st = getSettings();
  const online = phonepeConfigured() || razorpayConfigured();
  res.json({
    phonepe: phonepeConfigured(),
    razorpay: razorpayConfigured(),
    razorpayKeyId: razorpayKeyId() || undefined,
    prepaidDiscountPct: online ? Number(st.prepaidDiscountPct) || 0 : 0,
    codEnabled: st.codEnabled !== false,
    codFee: Number(st.codFee) || 0,
    codMaxOrder: Number(st.codMaxOrder) || 0,
    codAdvancePct: online ? Number(st.codAdvancePct) || 0 : 0,
    payAfterProof: st.payAfterProof !== false,
  });
});

// What the customer still has to pay online, decided by the server only.
function amountToCollect(o) {
  const due = round2(o.total - (o.amountPaid || 0));
  if (o.paymentMethod === 'cod' && o.advanceDue && (o.amountPaid || 0) < o.advanceDue) {
    return round2(o.advanceDue - (o.amountPaid || 0));
  }
  return due;
}

async function enqueueFulfilmentOnPaid(before, after) {
  if (!after || before?.paymentStatus === 'paid' || after.paymentStatus !== 'paid') return;
  const correlationId = currentRequestId() || '';
  const eventId = after.metaEventId || `kp_purchase_${after.id}`;
  await withTransaction(async (client) => {
    await writeOutboxEvent(client, { eventType: 'shiprocket_create', aggregateId: after.id, payload: { orderId: after.id }, correlationId });
    await writeOutboxEvent(client, { eventType: 'meta_capi', aggregateId: after.id, payload: { orderId: after.id, eventName: 'Purchase', eventId }, correlationId });
    await writeOutboxEvent(client, { eventType: 'wa_order_confirm', aggregateId: after.id, payload: { orderId: after.id, mode: 'confirm' }, correlationId });
  }).catch(() => {});
  nudgeOutboxDispatcher().catch(() => {});
}

r.post('/phonepe/initiate', rateLimit({ windowMs: 10 * 60e3, max: 20 }), async (req, res) => {
  const o = findById('orders', String(req.body.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (o.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled.' });
  const amount = amountToCollect(o);
  if (amount <= 0) return res.status(400).json({ error: 'Nothing is due on this order.' });
  if (!phonepeConfigured()) return res.status(501).json({ error: 'PhonePe online payment is not configured.', configured: false });
  const txnId = newTxnId(o.number);
  try {
    const { url } = await createPayment({ order: o, amount, txnId });
    recordPayment(o, { provider: 'phonepe', method: 'online', amount, status: 'initiated', txnId, note: o.advanceDue && amount === o.advanceDue ? 'COD advance' : '' });
    res.json({ url, amount });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

// ---------- Razorpay Checkout & Webhook (Single Source of Truth) ----------
r.post('/razorpay/create-order', rateLimit({ tier: 'rzp-init', windowMs: 10 * 60e3, max: 25 }), async (req, res) => {
  const o = findById('orders', String(req.body.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (o.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled.' });
  const amount = amountToCollect(o);
  if (amount <= 0) return res.status(400).json({ error: 'Nothing is due on this order.' });
  if (!razorpayConfigured()) return res.status(501).json({ error: 'Razorpay is not configured.', configured: false });

  try {
    const rzpOrder = await createRazorpayOrder({ order: o, amountRs: amount });
    recordPayment(o, {
      provider: 'razorpay',
      method: 'online',
      amount,
      status: 'initiated',
      txnId: rzpOrder.id,
      ref: rzpOrder.id,
      note: o.advanceDue && amount === o.advanceDue ? 'COD advance' : 'Razorpay order created',
    });
    res.json({
      razorpayOrderId: rzpOrder.id,
      amountPaise: rzpOrder.amount,
      currency: 'INR',
      keyId: razorpayKeyId(),
      orderNumber: o.number,
      prefill: { name: o.address?.name || '', email: o.address?.email || '', contact: o.address?.phone || '' },
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

r.post('/razorpay/verify', rateLimit({ tier: 'rzp-verify', windowMs: 60e3, max: 30 }), async (req, res) => {
  const orderId = String(req.body.orderId || '');
  const razorpayOrderId = String(req.body.razorpay_order_id || '');
  const razorpayPaymentId = String(req.body.razorpay_payment_id || '');
  const signature = String(req.body.razorpay_signature || '');
  const o = findById('orders', orderId);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (!verifyRazorpayCheckoutSignature({ razorpayOrderId, razorpayPaymentId, signature })) {
    return res.status(400).json({ error: 'Payment signature verification failed.' });
  }

  const existing = col('payments').find((p) => p.txnId === razorpayPaymentId || (p.ref === razorpayPaymentId && p.status === 'success'));
  if (!existing) {
    const before = { ...o };
    const initRow = col('payments').find((p) => p.orderId === o.id && p.provider === 'razorpay' && p.txnId === razorpayOrderId);
    const amount = initRow ? initRow.amount : amountToCollect(o);
    if (initRow) {
      update('payments', initRow.id, { status: 'success', ref: razorpayPaymentId, txnId: razorpayPaymentId });
      syncOrderPayment(o.id);
    } else {
      recordPayment(o, {
        provider: 'razorpay',
        method: 'online',
        amount,
        status: 'success',
        txnId: razorpayPaymentId,
        ref: razorpayOrderId,
        by: 'razorpay-checkout',
      });
    }
    const after = findById('orders', o.id);
    await upsertRowDirect('orders', after).catch(() => {});
    await enqueueFulfilmentOnPaid(before, after);
  }
  const latest = findById('orders', o.id);
  const { internalNote, idempotencyKey, ...pub } = latest;
  res.json({ order: pub });
});

r.post('/razorpay/webhook', async (req, res) => {
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!verifyRazorpayWebhookSignature(rawBody, req.headers['x-razorpay-signature'])) {
    return res.status(400).json({ ok: false, error: 'Invalid webhook signature' });
  }

  const evt = req.body || {};
  const eventName = String(evt.event || '');
  const payEntity = evt.payload?.payment?.entity;
  const orderEntity = evt.payload?.order?.entity;
  const rzpOrderId = payEntity?.order_id || orderEntity?.id || '';
  const rzpPayId = payEntity?.id || '';

  const linkedOrder = (payEntity?.notes?.orderId && findById('orders', payEntity.notes.orderId))
    || (orderEntity?.notes?.orderId && findById('orders', orderEntity.notes.orderId))
    || (() => {
      const pRow = rzpOrderId ? col('payments').find((p) => p.txnId === rzpOrderId || p.ref === rzpOrderId) : null;
      return pRow ? findById('orders', pRow.orderId) : null;
    })();

  if (!linkedOrder) return res.json({ ok: true, ignored: 'order_not_found' });

  // Strict idempotency on unique Razorpay payment ID
  if ((eventName === 'payment.captured' || eventName === 'order.paid') && payEntity) {
    const dup = rzpPayId && col('payments').find((p) => p.txnId === rzpPayId && p.status === 'success');
    if (dup) return res.json({ ok: true, duplicate: true });

    const before = { ...linkedOrder };
    const amountRs = round2((Number(payEntity.amount) || 0) / 100);
    const pendingRow = rzpOrderId && col('payments').find((p) => p.orderId === linkedOrder.id && p.provider === 'razorpay' && p.txnId === rzpOrderId && p.status === 'initiated');
    if (pendingRow) {
      update('payments', pendingRow.id, { status: 'success', txnId: rzpPayId || rzpOrderId, ref: rzpOrderId, method: payEntity.method || 'online', amount: amountRs, raw: payEntity });
      syncOrderPayment(linkedOrder.id);
    } else {
      recordPayment(linkedOrder, {
        provider: 'razorpay',
        method: payEntity.method || 'online',
        amount: amountRs,
        status: 'success',
        txnId: rzpPayId || rzpOrderId,
        ref: rzpOrderId,
        by: 'razorpay-webhook',
        raw: payEntity,
      });
    }
    const after = findById('orders', linkedOrder.id);
    await upsertRowDirect('orders', after).catch(() => {});
    await enqueueFulfilmentOnPaid(before, after);
  } else if (eventName === 'payment.failed' && payEntity) {
    const failId = rzpPayId || rzpOrderId;
    if (failId && !col('payments').some((p) => p.txnId === failId && p.status === 'failed')) {
      recordPayment(linkedOrder, {
        provider: 'razorpay',
        method: payEntity.method || 'online',
        amount: round2((Number(payEntity.amount) || 0) / 100),
        status: 'failed',
        txnId: failId,
        ref: rzpOrderId,
        note: payEntity.error_description || 'Payment failed',
        by: 'razorpay-webhook',
      });
    }
  } else if (eventName === 'refund.processed' && evt.payload?.refund?.entity) {
    const refEntity = evt.payload.refund.entity;
    if (!col('payments').some((p) => p.txnId === refEntity.id)) {
      recordPayment(linkedOrder, {
        kind: 'refund',
        provider: 'razorpay',
        method: 'online',
        amount: round2((Number(refEntity.amount) || 0) / 100),
        status: 'success',
        txnId: refEntity.id,
        ref: refEntity.payment_id || '',
        by: 'razorpay-webhook',
      });
    }
  }

  res.json({ ok: true });
});

// Re-checks open PhonePe & Razorpay attempts for an order directly against gateway APIs.
export async function reconcileOrder(orderId) {
  const before = findById('orders', orderId);
  if (!before) return null;

  if (phonepeConfigured()) {
    const openPp = col('payments').filter((p) => p.orderId === orderId && p.provider === 'phonepe' && p.kind === 'payment' && ['initiated', 'pending'].includes(p.status));
    for (const p of openPp) {
      try {
        const st = await checkStatus(p.txnId);
        if (st.state === 'pending') continue;
        const mismatch = st.state === 'success' && Math.abs(st.amount - p.amount) > 0.01;
        update('payments', p.id, {
          status: mismatch ? 'review' : st.state,
          method: st.method || p.method,
          ref: st.providerRef,
          raw: st.raw,
          note: mismatch ? `Amount mismatch: PhonePe says ₹${st.amount}` : p.note,
        });
      } catch (e) {
        console.error('PhonePe status check failed', p.txnId, e.message);
      }
    }
  }

  if (razorpayConfigured()) {
    const openRzp = col('payments').filter((p) => p.orderId === orderId && p.provider === 'razorpay' && p.kind === 'payment' && ['initiated', 'pending'].includes(p.status));
    for (const p of openRzp) {
      try {
        const rzpOrderId = p.ref || p.txnId;
        const list = await fetchRazorpayOrderPayments(rzpOrderId);
        const captured = (list?.items || []).find((x) => x.status === 'captured');
        if (captured && !col('payments').some((x) => x.txnId === captured.id && x.status === 'success')) {
          update('payments', p.id, {
            status: 'success',
            txnId: captured.id,
            ref: rzpOrderId,
            method: captured.method || p.method,
            amount: round2((Number(captured.amount) || 0) / 100),
            raw: captured,
          });
        }
      } catch (e) {
        console.error('Razorpay reconciliation failed', p.txnId, e.message);
      }
    }
  }

  const after = syncOrderPayment(orderId);
  if (after) {
    await upsertRowDirect('orders', after).catch(() => {});
    await enqueueFulfilmentOnPaid(before, after);
  }
  return after;
}

r.post('/phonepe/verify', rateLimit({ windowMs: 60e3, max: 30 }), async (req, res) => {
  const o = findById('orders', String(req.body.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  const out = await reconcileOrder(o.id);
  const { internalNote, idempotencyKey, ...pub } = out;
  res.json({ order: pub });
});

r.post('/phonepe/callback', async (req, res) => {
  const b64 = req.body?.response;
  if (!verifyCallback(b64, req.headers['x-verify'])) return res.status(400).json({ ok: false });
  let data;
  try { data = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { return res.status(400).json({ ok: false }); }
  const txn = data?.data?.merchantTransactionId;
  const p = col('payments').find((x) => x.txnId === txn);
  if (p?.kind === 'refund') {
    update('payments', p.id, { status: data.code === 'PAYMENT_SUCCESS' ? 'success' : data.code === 'PAYMENT_PENDING' ? 'pending' : 'failed' });
    syncOrderPayment(p.orderId);
  } else if (p) {
    await reconcileOrder(p.orderId);
  }
  res.json({ ok: true });
});

// Reconciliation cron: sync pending PhonePe/Razorpay orders and release expired unpaid reservations.
export async function sweepUnpaid() {
  const st = getSettings();
  const mins = Number(st.unpaidCancelMinutes) || 15;
  const now = Date.now();
  const candidates = col('orders').filter((x) =>
    ['phonepe', 'razorpay'].includes(x.paymentMethod) &&
    x.status === 'placed' &&
    ['pending', 'failed'].includes(x.paymentStatus));

  for (const o of candidates) {
    const fresh = await reconcileOrder(o.id);
    if (!mins || !fresh || ['paid', 'partially_paid'].includes(fresh.paymentStatus)) continue;
    if (now - new Date(o.createdAt).getTime() < mins * 60e3) continue;
    restoreStock(fresh);
    const updated = update('orders', o.id, {
      status: 'cancelled',
      stockRestored: true,
      timeline: [...fresh.timeline, { status: 'cancelled', at: new Date().toISOString(), note: `Auto-cancelled: online payment not received within ${mins} minutes` }],
    });
    await upsertRowDirect('orders', updated).catch(() => {});
  }
}

export default r;
