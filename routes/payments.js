import { Router } from 'express';
import { findById, update, col, getSettings } from '../lib/db.js';
import { createPayment, verifyCallback, phonepeConfigured, checkStatus, newTxnId } from '../lib/phonepe.js';
import { recordPayment, syncOrderPayment } from '../lib/payments.js';
import { rateLimit } from '../lib/rateLimit.js';
import { restoreStock } from './orders.js';
import { round2 } from '../lib/pricing.js';

const r = Router();

r.get('/config', (_req, res) => {
  const st = getSettings();
  res.json({
    phonepe: phonepeConfigured(),
    prepaidDiscountPct: phonepeConfigured() ? Number(st.prepaidDiscountPct) || 0 : 0,
    codEnabled: st.codEnabled !== false, codFee: Number(st.codFee) || 0, codMaxOrder: Number(st.codMaxOrder) || 0,
    codAdvancePct: phonepeConfigured() ? Number(st.codAdvancePct) || 0 : 0,
    payAfterProof: st.payAfterProof !== false,
  });
});

// What the customer still has to pay online, decided by the server only.
function amountToCollect(o) {
  const due = round2(o.total - (o.amountPaid || 0));
  if (o.paymentMethod === 'cod' && o.advanceDue && (o.amountPaid || 0) < o.advanceDue) return round2(o.advanceDue - (o.amountPaid || 0));
  return due;
}

r.post('/phonepe/initiate', rateLimit({ windowMs: 10 * 60e3, max: 20 }), async (req, res) => {
  const o = findById('orders', String(req.body.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (o.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled.' });
  const amount = amountToCollect(o);
  if (amount <= 0) return res.status(400).json({ error: 'Nothing is due on this order.' });
  if (!phonepeConfigured()) return res.status(501).json({ error: 'Online payment is not set up yet.', configured: false });
  const txnId = newTxnId(o.number);
  try {
    const { url } = await createPayment({ order: o, amount, txnId });
    recordPayment(o, { provider: 'phonepe', method: 'online', amount, status: 'initiated', txnId, note: o.advanceDue && amount === o.advanceDue ? 'COD advance' : '' });
    res.json({ url, amount });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message });
  }
});

// Re-checks every open PhonePe attempt on an order with PhonePe itself.
export async function reconcileOrder(orderId) {
  if (!phonepeConfigured()) return findById('orders', orderId);
  const open = col('payments').filter((p) => p.orderId === orderId && p.provider === 'phonepe' && p.kind === 'payment' && ['initiated', 'pending'].includes(p.status));
  for (const p of open) {
    try {
      const st = await checkStatus(p.txnId);
      if (st.state === 'pending') continue;
      const mismatch = st.state === 'success' && Math.abs(st.amount - p.amount) > 0.01;
      update('payments', p.id, {
        status: mismatch ? 'review' : st.state, method: st.method || p.method, ref: st.providerRef, raw: st.raw,
        note: mismatch ? `Amount mismatch: PhonePe says ₹${st.amount}` : p.note,
      });
    } catch (e) {
      console.error('PhonePe status check failed', p.txnId, e.message);
    }
  }
  return syncOrderPayment(orderId);
}

// Called by the order page after the customer returns from PhonePe.
r.post('/phonepe/verify', rateLimit({ windowMs: 60e3, max: 30 }), async (req, res) => {
  const o = findById('orders', String(req.body.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  const out = await reconcileOrder(o.id);
  const { internalNote, idempotencyKey, ...pub } = out;
  res.json({ order: pub });
});

// PhonePe server-to-server callback: checksum first, then confirm with a fresh status check.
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
  } else if (p) await reconcileOrder(p.orderId);
  res.json({ ok: true });
});

// Background job: confirm pending online payments and release stock held by unpaid online orders.
export async function sweepUnpaid() {
  const st = getSettings();
  const mins = Number(st.unpaidCancelMinutes) || 0;
  const now = Date.now();
  for (const o of col('orders').filter((x) => x.paymentMethod === 'phonepe' && x.status === 'placed' && ['pending', 'failed'].includes(x.paymentStatus))) {
    const fresh = await reconcileOrder(o.id);
    if (!mins || fresh.paymentStatus === 'paid' || fresh.paymentStatus === 'partially_paid') continue;
    if (now - new Date(o.createdAt).getTime() < mins * 60e3) continue;
    restoreStock(fresh);
    update('orders', o.id, {
      status: 'cancelled', stockRestored: true,
      timeline: [...fresh.timeline, { status: 'cancelled', at: new Date().toISOString(), note: `Auto-cancelled: online payment not received within ${mins} minutes` }],
    });
  }
}

export default r;
