// Refunds through a payment gateway. The ledger row is written before the gateway is called, so a
// lost answer leaves a "pending" refund that is looked up later instead of being sent a second time.
import { col, insert } from './db.js';
import { logPayment, persistMoney, savePayment } from './payments.js';
import { checkRefund, newTxnId, refund as phonepeRefund } from './phonepe.js';
import { round2 } from './pricing.js';
import { fetchRazorpayRefunds, refundRazorpayPayment } from './razorpay.js';

const NAMES = { razorpay: 'Razorpay', phonepe: 'PhonePe' };
export const gatewayPaymentId = (p) => (p.provider === 'razorpay' && !/^pay_/.test(p.txnId || '') ? p.ref : p.txnId);

/** An online payment on this order that still has `amount` left to refund. */
export function refundablePayment(orderId, provider, amount) {
  const rows = col('payments').filter((p) => p.orderId === orderId && p.provider === provider);
  return rows.find((p) => {
    if (p.kind !== 'payment' || p.status !== 'success') return false;
    const id = gatewayPaymentId(p);
    if (!id || (provider === 'razorpay' && !/^pay_/.test(id))) return false;
    const used = rows.filter((x) => x.kind === 'refund' && x.ref === id && ['success', 'pending'].includes(x.status)).reduce((a, x) => a + x.amount, 0);
    return round2(p.amount - used) >= amount - 0.001;
  }) || null;
}

/** Call inside withOrderMoney. Returns the ledger row; throws if the gateway clearly refused. */
export async function refundOnline({ order, payment, amount, reason, by }) {
  const paymentId = gatewayPaymentId(payment);
  const phonepeTxn = payment.provider === 'phonepe' ? newTxnId(`R${order.number}`) : '';
  const row = insert('payments', {
    orderId: order.id, orderNumber: order.number, customer: order.address?.name || '', kind: 'refund', provider: payment.provider, method: 'online',
    amount, status: 'pending', txnId: phonepeTxn, ref: paymentId, note: reason, by, raw: null,
  });
  logPayment(row, 'created', { by });
  await persistMoney(order.id, row.id);
  try {
    if (payment.provider === 'razorpay') {
      const out = await refundRazorpayPayment({ paymentId, amountRs: amount, notes: { reason, ledgerId: row.id }, idempotencyKey: `koncept-${row.id}` });
      await savePayment(row, { status: out.status === 'failed' ? 'failed' : 'success', txnId: out.id, raw: out });
      if (out.status === 'failed') throw Object.assign(new Error('Razorpay could not make this refund.'), { status: 400 });
    } else {
      const out = await phonepeRefund({ originalTxnId: paymentId, refundTxnId: phonepeTxn, amount });
      await savePayment(row, { status: out.state, raw: out.raw });
    }
    return row;
  } catch (e) {
    const refused = e.circuitOpen || e.status === 501 || (e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status));
    if (refused) {
      await savePayment(row, { status: 'failed', note: `${reason ? `${reason} · ` : ''}${e.message}`.slice(0, 300) });
      // 401 would log the admin out of our panel; here it means the gateway keys are wrong.
      throw Object.assign(new Error(e.status === 401 ? `${NAMES[payment.provider]} rejected the API keys. Check them under Integrations.` : e.message), { status: e.status === 401 || e.circuitOpen ? 502 : e.status });
    }
    await savePayment(row, { note: `${reason ? `${reason} · ` : ''}Waiting for ${NAMES[payment.provider]} to confirm`.slice(0, 300) });
    return row;
  }
}

/** Finds out what happened to refunds whose answer was lost. Call inside withOrderMoney. */
export async function settlePendingRefunds(orderId) {
  const open = col('payments').filter((p) => p.orderId === orderId && p.kind === 'refund' && p.status === 'pending');
  for (const p of open) {
    try {
      if (p.provider === 'razorpay') {
        const list = (await fetchRazorpayRefunds(p.ref))?.items || [];
        const hit = list.find((x) => x.id === p.txnId || x.notes?.ledgerId === p.id);
        if (hit) await savePayment(p, { status: hit.status === 'failed' ? 'failed' : 'success', txnId: hit.id, raw: hit });
        else if (Date.now() - new Date(p.createdAt).getTime() > 15 * 60e3) await savePayment(p, { status: 'failed', note: 'Razorpay never received this refund. It is safe to try again.' });
      } else if (p.provider === 'phonepe') {
        const st = await checkRefund(p.txnId);
        if (st.state === 'missing') {
          if (Date.now() - new Date(p.createdAt).getTime() > 15 * 60e3) await savePayment(p, { status: 'failed', note: 'PhonePe never received this refund. It is safe to try again.' });
        } else if (st.state !== 'pending') await savePayment(p, { status: st.state, raw: st.raw });
      }
    } catch (e) {
      console.error('Refund status check failed', p.id, e.message);
    }
  }
}
