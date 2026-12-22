// Store wallet: credit the shop gives (refunds, goodwill) that a customer can spend on orders.
// The balance is never stored on its own. It is always the sum of the rows in `walletTx`.
import { col, findById, insert, upsertRowDirect, update } from './db.js';
import { withLock } from './infra/redisClient.js';
import { fromPaise, round2, toPaise } from './pricing.js';
import { persistMoney, recordPayment, refundableNow, withOrderMoney } from './payments.js';
import { buildQuote } from './commerce.js';

export const withWallet = (userId, fn) => withLock(`wallet:${userId}`, fn, { ttlMs: 20000 });

const rowsOf = (userId) => (userId ? col('walletTx').filter((t) => t.userId === userId) : []);
export const walletBalance = (userId) => fromPaise(rowsOf(userId).reduce((a, t) => a + toPaise(t.amount), 0));

export function walletView(userId, limit = 100) {
  const rows = [...rowsOf(userId)].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return {
    balance: walletBalance(userId),
    transactions: rows.slice(0, limit).map(({ id, amount, reason, orderId, orderNumber, createdAt }) => ({ id, amount, reason, orderId, orderNumber, createdAt })),
  };
}

/** Adds (+) or takes (−) money. Call inside withWallet. The same `key` is only ever booked once. */
export async function moveWallet({ userId, amount, reason, key, by = 'system', order = null }) {
  const done = col('walletTx').find((t) => t.key === key);
  if (done) return done;
  const value = round2(amount);
  if (!value) throw Object.assign(new Error('Enter an amount.'), { status: 400 });
  if (value < 0 && walletBalance(userId) + value < -0.001) throw Object.assign(new Error('The wallet does not have enough balance.'), { status: 400 });
  const row = insert('walletTx', { userId, amount: value, reason, key, by, orderId: order?.id || null, orderNumber: order?.number || '' });
  await upsertRowDirect('walletTx', row).catch(() => {});
  return row;
}

/**
 * The quote when the customer ticks "use my wallet". If the wallet covers everything, the order is paid with
 * the method "wallet"; otherwise the wallet pays a part and the chosen method the rest.
 */
export function quoteWithWallet(args, userId) {
  const balance = walletBalance(userId);
  if (balance > 0) {
    const full = buildQuote({ ...args, paymentMethod: 'wallet' });
    if (!full.error && full.totals.total > 0 && balance + 0.001 >= full.totals.total) {
      return { method: 'wallet', q: full, wallet: { balance, used: full.totals.total, due: 0 } };
    }
  }
  const q = buildQuote(args);
  if (q.error) return { method: args.paymentMethod, q, wallet: { balance, used: 0, due: 0 } };
  // At least ₹1 stays for the payment page, which does not accept less.
  const used = balance > 0 ? round2(Math.max(0, Math.min(balance, q.totals.total - 1))) : 0;
  return { method: args.paymentMethod, q, wallet: { balance, used, due: round2(q.totals.total - used) } };
}

/** Takes the wallet part of a new order. Call inside withWallet, after the order is saved. */
export async function payFromWallet(order, amount, { full = false } = {}) {
  const tx = await moveWallet({ userId: order.userId, amount: -amount, reason: `Used on order ${order.number}`, key: `order:${order.id}`, order, by: 'customer' });
  update('orders', order.id, { walletUsed: amount, ...(full ? { paidStepsDue: true } : {}) });
  const row = recordPayment(order, { provider: 'wallet', method: 'wallet', amount, txnId: tx.id, note: 'Paid from wallet', by: 'customer' });
  return persistMoney(order.id, row.id);
}

/** Gives money back to the customer's wallet as a refund on the order. Call inside withOrderMoney. */
export async function refundToWallet({ order, amount, reason, by = 'system', key }) {
  if (!order.userId || !findById('users', order.userId)) throw Object.assign(new Error('This order has no customer account, so it has no wallet.'), { status: 400 });
  const tx = await withWallet(order.userId, () => moveWallet({ userId: order.userId, amount, reason: reason || `Refund for order ${order.number}`, key, by, order }));
  const booked = col('payments').find((p) => p.provider === 'wallet' && p.kind === 'refund' && p.txnId === tx.id);
  if (booked) return booked;
  const row = recordPayment(order, { kind: 'refund', provider: 'wallet', method: 'wallet', amount, txnId: tx.id, note: reason || 'Returned to wallet', by });
  await persistMoney(order.id, row.id);
  return row;
}

export const walletToReturn = (o) => o?.status === 'cancelled' && (o.walletUsed || 0) > 0 && !o.walletReturned;

/** A cancelled order gives its wallet part back by itself. Safe to call many times. */
export async function returnWalletMoney(orderId) {
  if (!walletToReturn(findById('orders', orderId))) return;
  await withOrderMoney(orderId, async () => {
    const o = findById('orders', orderId);
    if (!walletToReturn(o)) return;
    const amount = round2(Math.min(o.walletUsed, refundableNow(o)));
    if (amount > 0) await refundToWallet({ order: o, amount, reason: `Order ${o.number} cancelled`, key: `cancel:${o.id}` });
    update('orders', o.id, { walletReturned: true });
    await persistMoney(o.id);
  });
}
