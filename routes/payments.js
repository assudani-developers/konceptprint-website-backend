import { Router } from 'express';
import { findById, update, col, getSettings, upsertRowDirect, withTransaction, writeOutboxEvent } from '../lib/db.js';
import { createPayment, verifyCallback, phonepeConfigured, phonepeTestMode, checkStatus, newTxnId } from '../lib/phonepe.js';
import {
  razorpayConfigured,
  razorpayOffered,
  razorpayKeyId,
  createRazorpayOrder,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
  fetchRazorpayOrder,
  fetchRazorpayOrderPayments,
  fetchRazorpayPayment,
  captureRazorpayPayment,
} from '../lib/razorpay.js';
import { keepPayment, persistMoney, recordPayment, savePayment, withOrderMoney } from '../lib/payments.js';
import { sendMail } from '../lib/mailer.js';
import { settlePendingRefunds } from '../lib/refunds.js';
import { optionalUser } from '../lib/auth.js';
import { rateLimit } from '../lib/rateLimit.js';
import { canAccessOrder, publicOrder, restoreStock } from './orders.js';
import { loginNote, orderLink } from '../lib/orderAccess.js';
import { round2 } from '../lib/pricing.js';
import { currentRequestId } from '../lib/infra/observability.js';
import { nudgeOutboxDispatcher } from '../lib/workers.js';
import { returnWalletMoney, walletToReturn } from '../lib/wallet.js';

const r = Router();

r.get('/config', (_req, res) => {
  const st = getSettings();
  const online = phonepeConfigured() || razorpayOffered();
  res.json({
    phonepe: phonepeConfigured(),
    phonepeTest: phonepeConfigured() && phonepeTestMode() ? true : undefined,
    razorpay: razorpayOffered(),
    razorpayKeyId: (razorpayOffered() && razorpayKeyId()) || undefined,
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
  // After a refund the balance is settled by staff, not collected again online.
  if ((o.amountRefunded || 0) > 0 || (o.refundPending || 0) > 0) return 0;
  const due = round2(o.total - (o.amountPaid || 0));
  if (o.paymentMethod === 'cod' && o.advanceDue && (o.amountPaid || 0) < o.advanceDue) {
    return round2(o.advanceDue - (o.amountPaid || 0));
  }
  return due;
}

/**
 * Queues everything that follows an online payment: shipment and emails. `paidStepsDue` stays on the
 * order until that is safely stored, so a database hiccup only delays it; the sweep tries again.
 */
async function enqueueFulfilmentOnPaid(orderId) {
  const after = findById('orders', orderId);
  if (!after?.paidStepsDue || after.paymentStatus !== 'paid') return;
  const correlationId = currentRequestId() || '';
  const eventId = after.metaEventId || `kp_purchase_${after.id}`;
  const st = getSettings();
  const list = (after.items || []).map((l) => `• ${l.name}${l.mode === 'blank' ? ' (blank)' : ''} × ${l.qty} — ₹${l.total}`).join('\n');
  const store = st.storeName || 'Koncept Print';
  const name = after.address?.name || 'Customer';
  const cancelled = ['cancelled', 'returned'].includes(after.status);
  try {
    await withTransaction(async (client) => {
      const add = (eventType, payload) => writeOutboxEvent(client, { eventType, aggregateId: after.id, payload, correlationId });
      const mail = (to, subject, text) => (to ? add('mail', { to, subject, text }) : null);
      // One marker per order: if we stopped after this was stored, the next try must not send it all twice.
      const done = await client.query("SELECT 1 FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'meta_capi' AND payload->>'paidOnline' = 'true' LIMIT 1", [after.id]);
      if (done.rows.length) return;
      if (cancelled) {
        // The money arrived after the order was cancelled: nothing is shipped, and it has to go back.
        await add('meta_capi', { orderId: '', paidOnline: true });
        await mail(after.address?.email, `Payment received for cancelled order ${after.number} — ${store}`, `Hi ${name},\n\nWe received ₹${after.amountPaid} for order ${after.number}, but this order was already cancelled. We will refund the money. Please do not pay again.\n\nOrder details: ${orderLink(after)}`);
        await mail(st.email, `REFUND NEEDED: ${after.number} was paid after it was cancelled`, `${name} (${after.address?.phone || ''}) paid ₹${after.amountPaid} online after order ${after.number} was cancelled. Open the order in the admin panel and refund it.`);
        return;
      }
      await add('shiprocket_create', { orderId: after.id });
      await add('meta_capi', { orderId: after.id, eventName: 'Purchase', eventId, paidOnline: true });
      if (['phonepe', 'razorpay', 'wallet'].includes(after.paymentMethod)) {
        await mail(after.address?.email, `Order ${after.number} confirmed — ${store}`, `Hi ${name},\n\nPayment received and your order is confirmed!\n\n${list}\n\nTotal paid: ₹${after.total}\n\nTrack it here: ${orderLink(after)}${loginNote(after)}`);
        await mail(st.email, `New paid order ${after.number} — ₹${after.total} (${String(after.paymentMethod || '').toUpperCase()})`, `${after.address?.name || ''} (${after.address?.phone || ''}, ${after.address?.city || ''})\n${list}`);
      }
    });
  } catch (e) {
    console.error('Could not queue the steps after a payment, will try again:', after.number, e.message);
    return;
  }
  update('orders', after.id, { paidStepsDue: false });
  nudgeOutboxDispatcher().catch(() => {});
}

/** The paid amount is not what we asked for. A person has to look, so tell the owner straight away. */
function tellOwnerToReview(order, text) {
  const to = getSettings().email;
  if (to) sendMail({ to, subject: `CHECK PAYMENT: order ${order.number}`, text: `${text}\n\nThe order was not marked paid. Open Payments in the admin panel to check it.` });
}

const OPEN = ['initiated', 'pending'];
const isRzpPayment = (p) => p.kind === 'payment' && p.provider === 'razorpay';
const rzpOrderIdOf = (p) => (/^order_/.test(p.ref || '') ? p.ref : p.txnId);
const rzpRowsFor = (rzpOrderId) => (rzpOrderId ? col('payments').filter((p) => isRzpPayment(p) && (p.txnId === rzpOrderId || p.ref === rzpOrderId)) : []);
const paidRowFor = (paymentId) => col('payments').find((p) => isRzpPayment(p) && p.status === 'success' && (p.txnId === paymentId || p.ref === paymentId));

/** Order details only go to someone who may see the order; anyone else just learns the payment state. */
const orderReply = (req, o) => (canAccessOrder(req, o) ? publicOrder(o) : { id: o.id, number: o.number, status: o.status, paymentStatus: o.paymentStatus });

/** Shared checks before any online payment starts. Runs inside withOrderMoney. */
async function readyToCollect(orderId) {
  // An earlier attempt may have gone through without us hearing about it; never charge twice for that.
  if (col('payments').some((p) => p.orderId === orderId && p.kind === 'payment' && OPEN.includes(p.status))) await reconcileInLock(orderId);
  const o = findById('orders', orderId);
  if (['cancelled', 'returned'].includes(o.status)) throw Object.assign(new Error('This order was cancelled.'), { status: 400 });
  const amount = amountToCollect(o);
  if (amount <= 0) throw Object.assign(new Error('This order is already paid. Nothing is due.'), { status: 400 });
  return { o, amount };
}

function findPayableOrder(req, res) {
  const o = findById('orders', String(req.body?.orderId || ''));
  if (!o) res.status(404).json({ error: 'Order not found' });
  else if (!canAccessOrder(req, o)) res.status(403).json({ error: 'Open this order from your order link, or log in to pay.' });
  else return o;
  return null;
}

const sendFail = (res, e) => res.status(e.status && e.status !== 401 ? e.status : 502).json({ error: e.status === 401 ? 'Online payment is not available right now. Please try again later.' : e.message, ...(e.confirming ? { confirming: true } : {}) });

r.post('/phonepe/initiate', optionalUser, rateLimit({ tier: 'pp-init', windowMs: 10 * 60e3, max: 20 }), async (req, res) => {
  const found = findPayableOrder(req, res);
  if (!found) return;
  if (!phonepeConfigured()) return res.status(501).json({ error: 'PhonePe online payment is not configured.', configured: false });
  try {
    res.json(await withOrderMoney(found.id, async () => {
      const { o, amount } = await readyToCollect(found.id);
      // One pay page per amount: pressing "Pay" twice or paying from two tabs cannot take the money twice.
      const open = col('payments').find((p) => p.orderId === o.id && p.kind === 'payment' && p.provider === 'phonepe' && OPEN.includes(p.status) && Math.abs(p.amount - amount) < 0.01);
      if (open) {
        const now = await checkStatus(open.txnId);
        if (now.trying || now.state === 'success') throw Object.assign(new Error('Your last payment is still being confirmed by your bank. Please wait a few minutes. Do not pay again.'), { status: 409, confirming: true });
        if (now.state === 'pending') {
          try { return { url: (await createPayment({ order: o, amount, txnId: open.txnId })).url, amount }; } catch (e) {
            // PhonePe refuses to reopen a page that was already used. Anything else is a real problem.
            if (e.status !== 400 && e.status !== 409 && e.status !== 417) throw e;
          }
        }
      }
      const txnId = newTxnId(o.number);
      // Written first: if the customer pays and our answer is lost, the sweep still finds the payment.
      const row = recordPayment(o, { provider: 'phonepe', method: 'online', amount, status: 'initiated', txnId, note: o.advanceDue && amount === o.advanceDue ? 'COD advance' : '' });
      try {
        await keepPayment(row);
        const { url } = await createPayment({ order: o, amount, txnId });
        await persistMoney(o.id, row.id);
        return { url, amount };
      } catch (e) {
        await savePayment(row, { status: 'failed', note: String(e.message).slice(0, 200) });
        throw e;
      }
    }));
  } catch (e) { sendFail(res, e); }
});

// ---------- Razorpay Checkout & Webhook (Single Source of Truth) ----------
r.post('/razorpay/create-order', optionalUser, rateLimit({ tier: 'rzp-init', windowMs: 10 * 60e3, max: 25 }), async (req, res) => {
  const found = findPayableOrder(req, res);
  if (!found) return;
  if (!razorpayOffered()) return res.status(501).json({ error: 'Razorpay is not available.', configured: false });
  try {
    res.json(await withOrderMoney(found.id, async () => {
      const { o, amount } = await readyToCollect(found.id);
      // One gateway order per amount: Razorpay accepts only one successful payment on it, so
      // clicking "Pay" twice or paying from two tabs cannot take the money twice.
      const open = col('payments').find((p) => p.orderId === o.id && isRzpPayment(p) && OPEN.includes(p.status) && Math.abs(p.amount - amount) < 0.01 && p.gatewayKey === razorpayKeyId());
      let rzpOrderId = open && rzpOrderIdOf(open);
      if (!rzpOrderId) {
        const rzpOrder = await createRazorpayOrder({ order: o, amountRs: amount });
        rzpOrderId = rzpOrder.id;
        const row = recordPayment(o, {
          provider: 'razorpay', method: 'online', amount, status: 'initiated', txnId: rzpOrderId, ref: rzpOrderId,
          note: o.advanceDue && amount === o.advanceDue ? 'COD advance' : 'Razorpay order created',
        });
        await savePayment(row, { gatewayKey: razorpayKeyId() });
      }
      return {
        razorpayOrderId: rzpOrderId,
        amountPaise: Math.round(amount * 100),
        currency: 'INR',
        keyId: razorpayKeyId(),
        orderNumber: o.number,
        prefill: { name: o.address?.name || '', email: o.address?.email || '', contact: o.address?.phone || '' },
      };
    }));
  } catch (e) { sendFail(res, e); }
});

/** Turns an authorised payment into a captured one, so the money is really ours. */
async function captured(payment) {
  if (payment?.status !== 'authorized') return payment;
  try {
    return await captureRazorpayPayment(payment);
  } catch {
    return fetchRazorpayPayment(payment.id); // captured by the dashboard's auto-capture in the meantime
  }
}

/** Books one captured Razorpay payment exactly once. Call inside withOrderMoney. */
async function bookRazorpay(orderId, rzpOrderId, payment, by) {
  if (paidRowFor(payment.id)) return findById('orders', orderId);
  const before = findById('orders', orderId);
  const open = rzpRowsFor(rzpOrderId).find((p) => p.orderId === orderId && OPEN.includes(p.status));
  const amount = round2((Number(payment.amount) || 0) / 100);
  const wrongCurrency = payment.currency && payment.currency !== 'INR';
  const patch = {
    status: wrongCurrency ? 'review' : 'success', txnId: payment.id, ref: rzpOrderId, method: payment.method || 'online', amount, by, raw: payment,
    ...(wrongCurrency ? { note: `Paid in ${payment.currency}. Check it in Razorpay.` } : {}),
  };
  const row = open || recordPayment(before, { ...patch, provider: 'razorpay', status: 'pending' });
  await savePayment(row, patch);
  if (wrongCurrency) tellOwnerToReview(before, patch.note);
  await enqueueFulfilmentOnPaid(orderId);
  return findById('orders', orderId);
}

r.post('/razorpay/verify', optionalUser, rateLimit({ tier: 'rzp-verify', windowMs: 60e3, max: 30 }), async (req, res) => {
  const razorpayOrderId = String(req.body?.razorpay_order_id || '');
  const razorpayPaymentId = String(req.body?.razorpay_payment_id || '');
  const signature = String(req.body?.razorpay_signature || '');
  const o = findById('orders', String(req.body?.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (!verifyRazorpayCheckoutSignature({ razorpayOrderId, razorpayPaymentId, signature })) {
    return res.status(400).json({ error: 'Payment signature verification failed.' });
  }
  // The signature proves the payment is real, not that it is for this order. Our own ledger decides that.
  if (!rzpRowsFor(razorpayOrderId).some((p) => p.orderId === o.id)) {
    return res.status(400).json({ error: 'This payment does not belong to this order.' });
  }
  try {
    const out = await withOrderMoney(o.id, async () => {
      if (paidRowFor(razorpayPaymentId)) return { order: findById('orders', o.id) };
      let payment;
      try {
        payment = await captured(await fetchRazorpayPayment(razorpayPaymentId));
      } catch {
        // Razorpay did not answer. The webhook or the sweep books it within minutes.
        return { order: findById('orders', o.id), pending: true };
      }
      if (payment.id !== razorpayPaymentId || payment.order_id !== razorpayOrderId) throw Object.assign(new Error('This payment does not belong to this order.'), { status: 400 });
      if (payment.status === 'failed') throw Object.assign(new Error('This payment did not go through. You can try again.'), { status: 400 });
      if (payment.status !== 'captured') return { order: findById('orders', o.id), pending: true };
      return { order: await bookRazorpay(o.id, razorpayOrderId, payment, 'razorpay-checkout') };
    });
    res.json({ order: orderReply(req, out.order), ...(out.pending ? { pending: true } : {}) });
  } catch (e) { sendFail(res, e); }
});

r.post('/razorpay/webhook', async (req, res) => {
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  if (!verifyRazorpayWebhookSignature(rawBody, req.headers['x-razorpay-signature'])) {
    return res.status(400).json({ ok: false, error: 'Invalid webhook signature' });
  }

  const evt = req.body || {};
  const eventName = String(evt.event || '');
  const payEntity = evt.payload?.payment?.entity;
  const refund = evt.payload?.refund?.entity;
  const rzpOrderId = payEntity?.order_id || evt.payload?.order?.entity?.id || '';

  try {
    // Our ledger says which order a payment is for. Notes on the payment can be set in the browser, so they
    // are not used; notes on the Razorpay order are ours, and cover a ledger row lost in a crash.
    let orderId = rzpRowsFor(rzpOrderId)[0]?.orderId || (refund && paidRowFor(refund.payment_id)?.orderId);
    if (!orderId && rzpOrderId) orderId = (evt.payload?.order?.entity || await fetchRazorpayOrder(rzpOrderId))?.notes?.orderId;
    const linkedOrder = orderId && findById('orders', String(orderId));
    if (!linkedOrder) return res.json({ ok: true, ignored: 'order_not_found' });

    const out = await withOrderMoney(linkedOrder.id, async () => {
      if (['payment.captured', 'payment.authorized', 'order.paid'].includes(eventName) && payEntity?.id) {
        if (paidRowFor(payEntity.id)) return { duplicate: true };
        const payment = await captured(payEntity);
        if (payment?.status === 'captured') await bookRazorpay(linkedOrder.id, rzpOrderId, payment, 'razorpay-webhook');
      } else if (eventName === 'payment.failed' && payEntity?.id) {
        if (col('payments').some((p) => p.txnId === payEntity.id)) return { duplicate: true };
        const row = recordPayment(linkedOrder, {
          raw: payEntity, provider: 'razorpay', method: payEntity.method || 'online', amount: round2((Number(payEntity.amount) || 0) / 100), status: 'failed',
          txnId: payEntity.id, ref: rzpOrderId, note: payEntity.error_description || 'Payment failed', by: 'razorpay-webhook',
        });
        await persistMoney(linkedOrder.id, row.id);
      } else if (['refund.processed', 'refund.failed'].includes(eventName) && refund?.id) {
        const status = eventName === 'refund.failed' ? 'failed' : 'success';
        const row = col('payments').find((p) => p.kind === 'refund' && (p.txnId === refund.id || p.id === refund.notes?.ledgerId));
        if (row) {
          if (row.status === status && row.txnId === refund.id) return { duplicate: true };
          await savePayment(row, { status, txnId: refund.id, ...(status === 'failed' ? { note: `${row.note ? `${row.note} · ` : ''}Razorpay could not complete this refund` } : {}) });
        } else if (status === 'success') {
          // Refunded from the Razorpay dashboard.
          const made = recordPayment(linkedOrder, {
            kind: 'refund', provider: 'razorpay', method: 'online', amount: round2((Number(refund.amount) || 0) / 100), status, txnId: refund.id, ref: refund.payment_id || '', by: 'razorpay-webhook',
          });
          await persistMoney(linkedOrder.id, made.id);
        }
      }
      return {};
    });
    res.json({ ok: true, ...out });
  } catch (e) {
    // A 5xx makes Razorpay send the event again later.
    console.error('Razorpay webhook failed:', e.message);
    res.status(503).json({ ok: false });
  }
});

/**
 * Asks the gateways about every open attempt. `unsure` means at least one could not be answered.
 * `trying` means money may be on its way; false means the customer left the pay page without paying.
 */
async function reconcileInLock(orderId, { recheckTxn = '' } = {}) {
  let unsure = false;
  let trying = false;
  const rows = col('payments').filter((p) => p.orderId === orderId && p.kind === 'payment' && (OPEN.includes(p.status) || (p.status === 'failed' && recheckTxn && p.txnId === recheckTxn)));

  if (phonepeConfigured()) {
    for (const p of rows.filter((x) => x.provider === 'phonepe')) {
      try {
        const st = await checkStatus(p.txnId);
        if (st.state === 'pending') { unsure = true; trying ||= st.trying; continue; }
        const mismatch = st.state === 'success' && Math.abs(st.amount - p.amount) > 0.01;
        await savePayment(p, {
          status: mismatch ? 'review' : st.state,
          method: st.method || p.method,
          ref: st.providerRef,
          raw: st.raw,
          note: mismatch ? `Amount mismatch: PhonePe says ₹${st.amount}` : p.note,
        });
        if (mismatch) tellOwnerToReview(findById('orders', orderId), `We asked for ₹${p.amount} but PhonePe says ₹${st.amount} was paid (${p.txnId}).`);
      } catch (e) {
        unsure = true;
        trying = true;
        console.error('PhonePe status check failed', p.txnId, e.message);
      }
    }
  }

  if (razorpayConfigured()) {
    for (const p of rows.filter((x) => x.provider === 'razorpay')) {
      const rzpOrderId = rzpOrderIdOf(p);
      try {
        const items = (await fetchRazorpayOrderPayments(rzpOrderId))?.items || [];
        for (const x of items.filter((i) => ['captured', 'authorized'].includes(i.status))) {
          const payment = await captured(x);
          if (payment?.status === 'captured') await bookRazorpay(orderId, rzpOrderId, payment, 'razorpay-check');
          else { unsure = true; trying = true; }
        }
      } catch (e) {
        unsure = true;
        trying = true;
        console.error('Razorpay reconciliation failed', p.txnId, e.message);
      }
    }
  }

  await settlePendingRefunds(orderId);
  const after = await persistMoney(orderId);
  await enqueueFulfilmentOnPaid(orderId);
  return { order: after, unsure, trying };
}

// Re-checks open PhonePe & Razorpay attempts for an order directly against gateway APIs.
export async function reconcileOrder(orderId, opts) {
  return (await checkOrder(orderId, opts))?.order || null;
}
const checkOrder = async (orderId, opts) => (findById('orders', orderId) ? withOrderMoney(orderId, () => reconcileInLock(orderId, opts)) : null);

r.post('/phonepe/verify', optionalUser, rateLimit({ tier: 'pp-verify', windowMs: 60e3, max: 30 }), async (req, res) => {
  const o = findById('orders', String(req.body?.orderId || ''));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  try {
    const { order, trying } = await checkOrder(o.id);
    res.json({ order: orderReply(req, order), trying });
  } catch (e) { sendFail(res, e); }
});

r.post('/phonepe/callback', async (req, res) => {
  if (!verifyCallback(req.headers.authorization)) return res.status(401).json({ ok: false });
  const d = req.body?.payload || req.body || {};
  const ids = [d.merchantRefundId, d.merchantOrderId, d.originalMerchantOrderId].filter((x) => typeof x === 'string' && x);
  const p = col('payments').find((x) => x.provider === 'phonepe' && ids.includes(x.txnId));
  try {
    // The webhook is only a nudge: the real state always comes from PhonePe's status API.
    // PhonePe wants an answer within 3 seconds; a slower check simply finishes afterwards.
    if (p) {
      const work = reconcileOrder(p.orderId, { recheckTxn: p.txnId });
      work.catch((e) => console.error('PhonePe webhook check failed:', e.message));
      await Promise.race([work, new Promise((ok) => { setTimeout(ok, 2500).unref(); })]);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('PhonePe callback failed:', e.message);
    res.status(503).json({ ok: false });
  }
});

// Reconciliation cron: sync pending PhonePe/Razorpay orders and release expired unpaid reservations.
let sweeping = false;
export async function sweepUnpaid() {
  if (sweeping) return;
  sweeping = true;
  try {
    const st = getSettings();
    // 0 means "never cancel", as Settings says.
    const saved = Number(st.unpaidCancelMinutes ?? 60);
    const mins = Number.isFinite(saved) ? Math.max(0, saved) : 60;
    const waiting = col('orders').filter((x) =>
      ['phonepe', 'razorpay'].includes(x.paymentMethod) &&
      x.status === 'placed' &&
      ['pending', 'failed'].includes(x.paymentStatus)).map((x) => x.id);
    // Also COD advances, balances, payments on cancelled orders, and refunds still on their way.
    const recent = Date.now() - 3 * 864e5;
    const open = col('payments').filter((p) => OPEN.includes(p.status) && ['phonepe', 'razorpay'].includes(p.provider) && (p.kind === 'refund' || new Date(p.createdAt).getTime() > recent)).map((p) => p.orderId);

    // Paid orders whose shipment and emails could not be queued the first time.
    const steps = col('orders').filter((x) => x.paidStepsDue).map((x) => x.id);

    // Cancelled orders whose wallet part has not gone back yet.
    const wallets = col('orders').filter(walletToReturn).map((x) => x.id);

    for (const id of new Set([...waiting, ...open, ...steps, ...wallets])) {
      if (!findById('orders', id)) continue;
      try {
        await withOrderMoney(id, async () => {
          const { order: fresh, unsure } = await reconcileInLock(id);
          const age = Date.now() - new Date(fresh.createdAt).getTime();
          if (!mins || !waiting.includes(id) || fresh.status !== 'placed' || !['pending', 'failed'].includes(fresh.paymentStatus) || age < mins * 60e3) return;
          // The gateway may be holding the customer's money. Give it a day before letting the order go.
          if (unsure && age < 864e5) return;
          restoreStock(fresh);
          const updated = update('orders', id, {
            status: 'cancelled',
            stockRestored: true,
            timeline: [...fresh.timeline, { status: 'cancelled', at: new Date().toISOString(), note: `Auto-cancelled: online payment not received within ${mins} minutes` }],
          });
          await upsertRowDirect('orders', updated).catch(() => {});
        });
        await returnWalletMoney(id);
      } catch (e) {
        console.error('Payment sweep skipped an order:', e.message);
      }
    }
  } finally { sweeping = false; }
}

export default r;
