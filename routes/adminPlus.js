// Admin: analytics, reports & exports, payments ledger, manual orders, bulk tools,
// abandoned checkouts, staff accounts and the audit log. Mounted inside routes/admin.js
// (after requireAdmin), so req.admin is always set here.
import { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import { col, findById, insert, update, remove, getSettings, slugify, uid, getPool, getPoolStats, getOutboxStats, retryFailedOutbox, getSnapshot } from '../lib/db.js';
import { VALID_ROLES, normalizeRole } from '../lib/infra/rbac.js';
import { runJsonBackup } from '../lib/infra/backup.js';
import { publicUser } from '../lib/auth.js';
import { adjustStock } from '../lib/stock.js';
import { recordPayment, syncOrderPayment } from '../lib/payments.js';
import { phonepeConfigured, refund as phonepeRefund, newTxnId } from '../lib/phonepe.js';
import { razorpayConfigured, refundRazorpayPayment } from '../lib/razorpay.js';
import { calculatePartialRefund } from '../lib/orderStateMachine.js';
import { cacheDelPrefix, enqueueJob, getAllCircuitBreakers, getCacheStats, getQueueStats, resetCircuitBreaker } from '../lib/infra/redisClient.js';
import { getLatencySummary } from '../lib/infra/observability.js';
import { nudgeOutboxDispatcher } from '../lib/workers.js';
import { buildQuote } from '../lib/commerce.js';
import { round2 } from '../lib/pricing.js';
import { notifyCustomer } from '../lib/notify.js';
import { sendMail, getSmtpConfig } from '../lib/mailer.js';
import { renderOtpEmail } from '../lib/emailTemplates.js';
import { ORDER_STATUSES, createOrder, restoreStock } from './orders.js';
import { reconcileOrder } from './payments.js';

const r = Router();
const str = (v, n = 500) => String(v ?? '').trim().slice(0, n);
const IST = 5.5 * 36e5;
const dayOf = (iso) => new Date(new Date(iso).getTime() + IST).toISOString().slice(0, 10);
const todayIST = () => dayOf(new Date().toISOString());
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5) + 1;
const managerOnly = (req, res, next) => (['owner', 'manager'].includes(req.admin.role || 'owner') ? next() : res.status(403).json({ error: 'Your staff role cannot do this. Ask the store owner.' }));
const ownerOnly = (req, res, next) => ((req.admin.role || 'owner') === 'owner' ? next() : res.status(403).json({ error: 'Only the store owner can do this.' }));

// ---------- Analytics ----------
function summarise(from, to) {
  const inRange = (iso) => { const d = dayOf(iso); return d >= from && d <= to; };
  const orders = col('orders').filter((o) => inRange(o.createdAt));
  const live = orders.filter((o) => !['cancelled'].includes(o.status));
  const refundsRows = col('payments').filter((p) => p.kind === 'refund' && p.status === 'success' && inRange(p.createdAt));
  const traffic = col('traffic').filter((t) => t.id >= from && t.id <= to);
  const sum = (list, f) => round2(list.reduce((a, x) => a + (Number(f(x)) || 0), 0));
  const gross = sum(live, (o) => o.subtotal);
  const discounts = sum(live, (o) => (o.accountDiscount || o.businessDiscount || 0) + (o.couponDiscount || 0) + (o.prepaidDiscount || 0));
  const shipping = sum(live, (o) => (o.shipping || 0) + (o.codFee || 0));
  const tax = sum(live, (o) => o.gst);
  const total = sum(live, (o) => o.total);
  const refunds = sum(refundsRows, (p) => p.amount);
  const cost = sum(live, (o) => o.items.reduce((a, i) => a + (findById('products', i.productId)?.costPrice || 0) * i.qty, 0));
  const sessions = traffic.reduce((a, t) => a + t.sessions, 0);
  const firstOrder = {};
  for (const o of [...col('orders')].reverse()) { const k = o.userId || o.address.email; if (!(k in firstOrder)) firstOrder[k] = o.createdAt; }
  const buyers = new Set(live.map((o) => o.userId || o.address.email));
  const returning = [...buyers].filter((k) => !inRange(firstOrder[k])).length;
  return {
    grossSales: gross, discounts, shipping, tax, totalSales: total, refunds, netSales: round2(total - refunds),
    orders: live.length, cancelled: orders.length - live.length, aov: live.length ? round2(total / live.length) : 0,
    units: live.reduce((a, o) => a + o.items.reduce((b, i) => b + i.qty, 0), 0),
    collected: sum(col('payments').filter((p) => p.kind === 'payment' && p.status === 'success' && inRange(p.createdAt)), (p) => p.amount),
    outstanding: sum(live, (o) => o.amountDue ?? (o.paymentStatus === 'paid' ? 0 : o.total)),
    grossProfit: cost ? round2(gross - discounts - cost) : null,
    customers: buyers.size, newCustomers: buyers.size - returning, returningCustomers: returning,
    returningRate: buyers.size ? Math.round((returning / buyers.size) * 100) : 0,
    sessions, pageviews: traffic.reduce((a, t) => a + t.pageviews, 0),
    addToCart: traffic.reduce((a, t) => a + t.addToCart, 0), checkouts: traffic.reduce((a, t) => a + t.checkouts, 0),
    conversionRate: sessions ? Math.min(100, round2((live.length / sessions) * 100)) : 0,
  };
}

r.get('/analytics', (req, res) => {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : todayIST();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : addDays(to, -29);
  const span = Math.max(1, Math.min(731, daysBetween(from, to)));
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(span - 1));
  const inRange = (iso) => { const d = dayOf(iso); return d >= from && d <= to; };
  const live = col('orders').filter((o) => inRange(o.createdAt) && o.status !== 'cancelled');
  const trafficByDay = Object.fromEntries(col('traffic').map((t) => [t.id, t]));

  const series = [...Array(span)].map((_, i) => {
    const d = addDays(from, i);
    const dayOrders = live.filter((o) => dayOf(o.createdAt) === d);
    return { date: d, sales: round2(dayOrders.reduce((a, o) => a + o.total, 0)), orders: dayOrders.length, sessions: trafficByDay[d]?.sessions || 0 };
  });
  const prevLive = col('orders').filter((o) => { const d = dayOf(o.createdAt); return d >= prevFrom && d <= prevTo && o.status !== 'cancelled'; });
  const previousSeries = [...Array(span)].map((_, i) => {
    const d = addDays(prevFrom, i);
    const dayOrders = prevLive.filter((o) => dayOf(o.createdAt) === d);
    return { date: d, sales: round2(dayOrders.reduce((a, o) => a + o.total, 0)), orders: dayOrders.length, sessions: trafficByDay[d]?.sessions || 0 };
  });

  const group = (keyFn, valFn = (o) => o.total) => {
    const m = {};
    for (const o of live) { const k = keyFn(o) || 'Unknown'; m[k] ||= { key: k, orders: 0, sales: 0 }; m[k].orders++; m[k].sales = round2(m[k].sales + valFn(o)); }
    return Object.values(m).sort((a, b) => b.sales - a.sales);
  };
  const products = {};
  const categories = {};
  const modes = { print: { key: 'Custom printed', units: 0, sales: 0 }, blank: { key: 'Blank wholesale', units: 0, sales: 0 } };
  for (const o of live) for (const i of o.items) {
    const p = (products[i.productId] ||= { id: i.productId, name: i.name, units: 0, sales: 0, orders: 0 });
    p.units += i.qty; p.sales = round2(p.sales + i.total); p.orders++;
    const catId = i.categoryId || findById('products', i.productId)?.categoryId;
    const cName = col('categories').find((c) => c.id === catId)?.name || 'Other';
    const c = (categories[cName] ||= { key: cName, units: 0, sales: 0 });
    c.units += i.qty; c.sales = round2(c.sales + i.total);
    const m = modes[i.mode === 'blank' ? 'blank' : 'print']; m.units += i.qty; m.sales = round2(m.sales + i.total);
  }
  const views = {};
  for (const t of col('traffic').filter((t) => t.id >= from && t.id <= to)) for (const [id, n] of Object.entries(t.productViews || {})) views[id] = (views[id] || 0) + n;
  const merge = (field) => {
    const m = {};
    for (const t of col('traffic').filter((t) => t.id >= from && t.id <= to)) for (const [k, n] of Object.entries(t[field] || {})) m[k] = (m[k] || 0) + n;
    return Object.entries(m).map(([key, n]) => ({ key, sessions: n })).sort((a, b) => b.sessions - a.sessions);
  };
  const customers = {};
  for (const o of live) {
    const k = o.userId || o.address.email;
    const c = (customers[k] ||= { key: k, id: o.userId, name: o.company || o.address.name, type: o.customerType, orders: 0, sales: 0 });
    c.orders++; c.sales = round2(c.sales + o.total);
  }
  const hours = Array(24).fill(0);
  for (const o of live) hours[new Date(new Date(o.createdAt).getTime() + IST).getUTCHours()]++;

  res.json({
    range: { from, to, prevFrom, prevTo, days: span },
    summary: summarise(from, to),
    previous: summarise(prevFrom, prevTo),
    series,
    previousSeries,
    byProduct: Object.values(products).map((p) => ({ ...p, views: views[p.id] || 0, conversion: views[p.id] ? round2((p.orders / views[p.id]) * 100) : null })).sort((a, b) => b.sales - a.sales),
    mostViewed: Object.entries(views).map(([id, n]) => ({ id, name: findById('products', id)?.name || id, views: n, sales: products[id]?.sales || 0 })).sort((a, b) => b.views - a.views).slice(0, 10),
    byCategory: Object.values(categories).sort((a, b) => b.sales - a.sales),
    byMode: Object.values(modes),
    byCustomerType: group((o) => o.customerType),
    byPaymentMethod: group((o) => o.paymentMethod),
    byPaymentStatus: group((o) => o.paymentStatus),
    byState: group((o) => o.address.state),
    byCity: group((o) => o.address.city).slice(0, 15),
    byCoupon: group((o) => o.couponCode).filter((x) => x.key !== 'Unknown'),
    bySource: merge('sources'),
    byDevice: merge('devices'),
    topPages: merge('pages').slice(0, 10).map((x) => ({ key: x.key, views: x.sessions })),
    topCustomers: Object.values(customers).sort((a, b) => b.sales - a.sales).slice(0, 10),
    hours,
    funnel: (() => { const s = summarise(from, to); return [
      { step: 'Sessions', n: s.sessions }, { step: 'Added to cart', n: s.addToCart }, { step: 'Reached checkout', n: s.checkouts }, { step: 'Ordered', n: s.orders },
    ]; })(),
  });
});

// ---------- CSV export / import ----------
const csvCell = (v) => {
  const t = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t;
};
const toCsv = (rows, cols) => [cols.map((c) => c[0]).join(','), ...rows.map((row) => cols.map((c) => csvCell(c[1](row))).join(','))].join('\n');

const EXPORTS = {
  orders: () => [col('orders'), [
    ['Order', (o) => o.number], ['Invoice', (o) => o.invoiceNo], ['Date', (o) => o.createdAt], ['Status', (o) => o.status], ['Payment status', (o) => o.paymentStatus],
    ['Payment method', (o) => o.paymentMethod], ['Customer', (o) => o.address.name], ['Phone', (o) => o.address.phone], ['Email', (o) => o.address.email],
    ['Company', (o) => o.company], ['GSTIN', (o) => o.gstin], ['City', (o) => o.address.city], ['State', (o) => o.address.state], ['Pincode', (o) => o.address.pincode],
    ['Type', (o) => o.customerType], ['Items', (o) => o.items.map((i) => `${i.name}${i.mode === 'blank' ? ' [blank]' : ''} x${i.qty}`).join('; ')],
    ['Units', (o) => o.items.reduce((a, i) => a + i.qty, 0)], ['Subtotal', (o) => o.subtotal], ['Discount', (o) => (o.accountDiscount || 0) + (o.couponDiscount || 0) + (o.prepaidDiscount || 0)],
    ['Coupon', (o) => o.couponCode], ['Shipping', (o) => o.shipping], ['COD fee', (o) => o.codFee || 0], ['GST', (o) => o.gst], ['Total', (o) => o.total],
    ['Paid', (o) => o.amountPaid || 0], ['Refunded', (o) => o.amountRefunded || 0], ['Due', (o) => o.amountDue ?? ''], ['Courier', (o) => o.courier], ['Tracking', (o) => o.trackingId],
  ]],
  customers: () => [col('users'), [
    ['Name', (u) => u.name], ['Email', (u) => u.email], ['Phone', (u) => u.phone], ['Type', (u) => u.accountType], ['Company', (u) => u.company], ['GSTIN', (u) => u.gstin],
    ['City', (u) => u.city || u.addresses?.[0]?.city], ['Login ID', (u) => u.loginId], ['Tags', (u) => (u.tags || []).join(' ')], ['Joined', (u) => u.createdAt],
    ['Orders', (u) => col('orders').filter((o) => o.userId === u.id).length],
    ['Spent', (u) => col('orders').filter((o) => o.userId === u.id && o.status !== 'cancelled').reduce((a, o) => a + o.total, 0)],
  ]],
  products: () => [col('products'), [
    ['SKU', (p) => p.sku], ['Name', (p) => p.name], ['Category', (p) => col('categories').find((c) => c.id === p.categoryId)?.name], ['Active', (p) => (p.active ? 'yes' : 'no')],
    ['From price', (p) => Math.min(...p.tiers.map((t) => t.price))], ['Min qty', (p) => Math.min(...p.tiers.map((t) => t.min))],
    ['Blank wholesale', (p) => (p.blankEnabled ? 'yes' : 'no')], ['HSN', (p) => p.hsn], ['GST %', (p) => p.gstRate ?? ''], ['Cost price', (p) => p.costPrice ?? ''],
    ['Track stock', (p) => (p.trackStock ? 'yes' : 'no')], ['Stock', (p) => p.stock], ['Low stock at', (p) => p.lowStock],
  ]],
  payments: () => [col('payments'), [
    ['Date', (p) => p.createdAt], ['Order', (p) => p.orderNumber], ['Customer', (p) => p.customer], ['Type', (p) => p.kind], ['Provider', (p) => p.provider],
    ['Method', (p) => p.method], ['Amount', (p) => p.amount], ['Status', (p) => p.status], ['Transaction', (p) => p.txnId], ['Reference', (p) => p.ref], ['By', (p) => p.by], ['Note', (p) => p.note],
  ]],
  inventory: () => [col('stockMoves'), [
    ['Date', (m) => m.createdAt], ['SKU', (m) => m.sku], ['Product', (m) => m.productName], ['Change', (m) => m.change], ['Before', (m) => m.before], ['After', (m) => m.after],
    ['Reason', (m) => m.reason], ['Ref', (m) => m.ref], ['Note', (m) => m.note], ['By', (m) => m.by],
  ]],
};
r.get('/export/:kind', managerOnly, (req, res) => {
  const make = EXPORTS[req.params.kind];
  if (!make) return res.status(404).json({ error: 'Unknown export' });
  let [rows, cols] = make();
  const { from, to } = req.query;
  if (from || to) rows = rows.filter((x) => { const d = dayOf(x.createdAt); return (!from || d >= from) && (!to || d <= to); });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="koncept-${req.params.kind}-${todayIST()}.csv"`);
  res.send('﻿' + toCsv(rows, cols));
});

// Bulk stock / price update from a CSV with a header row: sku, stock, price (price = first tier), active
r.post('/import/products', managerOnly, (req, res) => {
  const text = String(req.body.csv || '');
  const [head, ...rows] = text.split(/\r?\n/).filter((l) => l.trim());
  if (!head) return res.status(400).json({ error: 'The file is empty.' });
  const cols = head.split(',').map((h) => h.trim().toLowerCase());
  const at = (k) => cols.indexOf(k);
  if (at('sku') === -1) return res.status(400).json({ error: 'The first row must have a "sku" column.' });
  const result = { updated: 0, skipped: [] };
  for (const line of rows) {
    const cells = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    const p = col('products').find((x) => (x.sku || '').toLowerCase() === (cells[at('sku')] || '').toLowerCase());
    if (!p) { result.skipped.push(cells[at('sku')]); continue; }
    if (at('stock') > -1 && cells[at('stock')] !== '' && !Number.isNaN(Number(cells[at('stock')]))) {
      const change = Number(cells[at('stock')]) - (Number(p.stock) || 0);
      if (change) adjustStock(p.id, change, 'CSV import', { by: req.admin.name });
      if (!p.trackStock) update('products', p.id, { trackStock: true });
    }
    if (at('price') > -1 && Number(cells[at('price')]) > 0) {
      const tiers = [...p.tiers].sort((a, b) => a.min - b.min);
      const f = Number(cells[at('price')]) / tiers[0].price;
      update('products', p.id, { tiers: tiers.map((t) => ({ min: t.min, price: round2(t.price * f) })) });
    }
    if (at('active') > -1 && cells[at('active')]) update('products', p.id, { active: /^(yes|true|1)$/i.test(cells[at('active')]) });
    result.updated++;
  }
  res.json(result);
});

// ---------- Payments ledger ----------
r.get('/payments', (req, res) => {
  let list = col('payments');
  if (req.query.orderId) list = list.filter((p) => p.orderId === req.query.orderId);
  res.json({ list: list.slice(0, 500), phonepe: phonepeConfigured() });
});
r.post('/orders/:id/payments', (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const amount = round2(Number(req.body.amount) || 0);
  if (amount <= 0) return res.status(400).json({ error: 'Enter the amount received.' });
  if (amount > round2(o.total - (o.amountPaid || 0)) + 0.5) return res.status(400).json({ error: `Only ₹${round2(o.total - (o.amountPaid || 0))} is due on this order.` });
  recordPayment(o, { provider: 'manual', method: str(req.body.method, 20) || 'upi', amount, ref: str(req.body.ref, 80), note: str(req.body.note), by: req.admin.name });
  res.json(findById('orders', o.id));
});
r.post('/orders/:id/refund', managerOnly, async (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const amount = round2(Number(req.body.amount) || 0);
  const refundable = round2((o.amountPaid || 0) - (o.amountRefunded || 0));
  if (amount <= 0 || amount > refundable + 0.01) return res.status(400).json({ error: `You can refund up to ₹${refundable}.` });
  const reason = str(req.body.reason, 200);
  const original = col('payments').find((p) => p.orderId === o.id && p.provider === 'phonepe' && p.kind === 'payment' && p.status === 'success' && p.amount >= amount);
  if (req.body.via === 'phonepe') {
    if (!original) return res.status(400).json({ error: 'No online payment large enough to refund through PhonePe. Refund manually instead.' });
    const txnId = newTxnId(`R${o.number}`);
    try {
      const out = await phonepeRefund({ originalTxnId: original.txnId, refundTxnId: txnId, amount, userId: o.userId || `G${o.id}` });
      recordPayment(o, { kind: 'refund', provider: 'phonepe', method: 'online', amount, status: out.state, txnId, note: reason, by: req.admin.name, raw: out.raw });
    } catch (e) {
      return res.status(e.status || 502).json({ error: e.message });
    }
  } else {
    recordPayment(o, { kind: 'refund', provider: 'manual', method: str(req.body.method, 20) || 'upi', amount, ref: str(req.body.ref, 80), note: reason, by: req.admin.name });
  }
  if (req.body.restock && !o.stockRestored) restoreStock(o);
  update('orders', o.id, { refundDue: false });
  sendMail({ to: o.address.email, subject: `Refund for order ${o.number}`, text: `Hi ${o.address.name},\n\nWe have refunded ₹${amount} for order ${o.number}${reason ? ` (${reason})` : ''}. It usually reaches your account in 5–7 working days.\n\n— Koncept Print` });
  res.json(findById('orders', o.id));
});
r.post('/orders/:id/reconcile', async (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  res.json(await reconcileOrder(o.id));
});

r.post('/orders/:id/partial-refund', managerOnly, async (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const returnItems = Array.isArray(req.body.returnItems) ? req.body.returnItems : [];
  if (!returnItems.length) return res.status(400).json({ error: 'Provide returnItems [{ productId, qty }].' });

  const calc = calculatePartialRefund({ order: o, returnItems });
  if (req.body.dryRun) return res.json(calc);
  if (calc.refundableAmount <= 0) {
    return res.status(400).json({ error: 'Refundable amount after coupon adjustment is ₹0.', ...calc });
  }

  const reason = str(req.body.reason, 200) || (calc.couponClawback > 0 ? `Partial return (₹${calc.couponClawback} coupon adjusted)` : 'Partial return');
  const rzpOrig = col('payments').find((p) => p.orderId === o.id && p.provider === 'razorpay' && p.kind === 'payment' && p.status === 'success' && p.amount >= calc.refundableAmount);
  if (req.body.via === 'razorpay' || (!req.body.via && razorpayConfigured() && rzpOrig)) {
    if (!rzpOrig) return res.status(400).json({ error: 'No Razorpay capture large enough for partial refund.' });
    try {
      const ref = await refundRazorpayPayment({ paymentId: rzpOrig.txnId, amountRs: calc.refundableAmount, notes: { reason } });
      recordPayment(o, { kind: 'refund', provider: 'razorpay', method: 'online', amount: calc.refundableAmount, status: 'success', txnId: ref.id, ref: rzpOrig.txnId, note: reason, by: req.admin.name, raw: ref });
    } catch (e) {
      return res.status(e.status || 502).json({ error: e.message });
    }
  } else {
    recordPayment(o, { kind: 'refund', provider: 'manual', method: str(req.body.method, 20) || 'upi', amount: calc.refundableAmount, note: reason, by: req.admin.name });
  }
  res.json({ order: findById('orders', o.id), ...calc });
});

r.post('/orders/:id/shiprocket', async (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const jobId = await enqueueJob('shiprocket_create', { orderId: o.id });
  res.json({ ok: true, jobId });
});

r.get('/queue/status', async (_req, res) => {
  res.json(await getQueueStats());
});

r.get('/observability', managerOnly, async (_req, res) => {
  const [queue, outbox] = await Promise.all([getQueueStats(), getOutboxStats()]);
  const mem = process.memoryUsage();
  res.json({
    latency: getLatencySummary(),
    cache: getCacheStats(),
    dbPool: getPoolStats(),
    queue,
    outbox,
    circuitBreakers: getAllCircuitBreakers(),
    memoryMb: {
      rss: Math.round(mem.rss / 1048576),
      heapUsed: Math.round(mem.heapUsed / 1048576),
      heapTotal: Math.round(mem.heapTotal / 1048576),
    },
  });
});

r.post('/cache/clear', managerOnly, async (_req, res) => {
  await cacheDelPrefix('api:');
  res.json({ ok: true, cache: getCacheStats() });
});

r.post('/circuit-breakers/:provider/reset', managerOnly, (req, res) => {
  const provider = str(req.params.provider, 40);
  res.json({ ok: true, provider, breaker: resetCircuitBreaker(provider) });
});

r.post('/outbox/retry', managerOnly, async (_req, res) => {
  const requeued = await retryFailedOutbox();
  await nudgeOutboxDispatcher().catch(() => {});
  res.json({ ok: true, requeued, outbox: await getOutboxStats() });
});

r.post('/smtp/test', managerOnly, async (req, res) => {
  const to = str(req.body?.to || req.admin.email || getSettings().email, 160).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(to)) return res.status(400).json({ error: 'Enter a valid recipient email address.' });
  const cfg = getSmtpConfig();
  if (!cfg.configured) return res.status(400).json({ error: 'Configure SMTP Host, User, and Password first (or set them in server .env).' });
  const result = await sendMail({
    to,
    subject: 'Koncept Print SMTP & OTP Template Test',
    text: 'Test verification code: 482910. Your SMTP settings are working cleanly.',
    html: renderOtpEmail({ purpose: 'login', otp: '482910', expiresMinutes: 10 }),
  });
  if (!result.sent) return res.status(502).json({ error: result.error || 'SMTP delivery failed.' });
  res.json({ ok: true, to });
});

// ---------- Orders: manual (draft) orders & bulk actions ----------
r.post('/orders/quote', (req, res) => {
  const user = req.body.customerId ? findById('users', req.body.customerId) : null;
  const q = buildQuote({ items: req.body.items, user, couponCode: req.body.couponCode, paymentMethod: req.body.paymentMethod, state: req.body.state });
  q.error ? res.status(400).json({ error: q.error }) : res.json(q);
});
r.post('/orders', (req, res) => {
  const user = req.body.customerId ? findById('users', req.body.customerId) : null;
  const out = createOrder({ ...req.body, source: 'admin' }, user, { by: req.admin.name, allowAnyMethod: true });
  if (out.error) return res.status(400).json({ error: out.error });
  if (req.body.markPaid) recordPayment(out.order, { provider: 'manual', method: str(req.body.paidVia, 20) || req.body.paymentMethod, amount: out.order.total, ref: str(req.body.paidRef, 80), by: req.admin.name });
  res.json(findById('orders', out.order.id));
});
r.post('/orders/bulk', (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const status = req.body.status;
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Pick a status.' });
  let n = 0;
  for (const id of ids) {
    const o = findById('orders', id);
    if (!o || o.status === status) continue;
    if (status === 'cancelled') restoreStock(o);
    const out = update('orders', o.id, { status, timeline: [...(o.timeline || []), { status, at: new Date().toISOString(), note: `Bulk update by ${req.admin.name}` }] });
    notifyCustomer(out, status);
    n++;
  }
  res.json({ updated: n });
});

// ---------- Products: duplicate & bulk ----------
r.post('/products/:id/duplicate', (req, res) => {
  const p = findById('products', req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const { id, createdAt, updatedAt, ...rest } = p;
  let slug = `${p.slug}-copy`;
  while (col('products').some((x) => x.slug === slug)) slug += '-1';
  const copy = insert('products', { ...structuredClone(rest), name: `${p.name} (copy)`, slug: slugify(slug), sku: `${p.sku || 'KP'}-C${uid().slice(0, 3).toUpperCase()}`, active: false, stock: 0, featured: false });
  res.json(copy);
});
r.post('/products/bulk', (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const action = req.body.action;
  if (action === 'delete' && !['owner', 'manager'].includes(req.admin.role || 'owner')) return res.status(403).json({ error: 'Your staff role cannot delete products.' });
  const patches = { activate: { active: true }, deactivate: { active: false }, feature: { featured: true }, unfeature: { featured: false }, blankOn: { blankEnabled: true }, blankOff: { blankEnabled: false } };
  let n = 0;
  for (const id of ids) {
    if (action === 'delete') n += remove('products', id) ? 1 : 0;
    else if (patches[action]) n += update('products', id, patches[action]) ? 1 : 0;
    else if (action === 'category' && req.body.categoryId) n += update('products', id, { categoryId: str(req.body.categoryId, 40) }) ? 1 : 0;
  }
  res.json({ updated: n });
});

// ---------- Abandoned checkouts ----------
r.get('/carts', (_req, res) => {
  const mins = Number(getSettings().abandonedAfterMinutes) || 60;
  const cutoff = Date.now() - mins * 60e3;
  res.json(col('carts')
    .filter((c) => !c.orderId && c.items?.length && new Date(c.updatedAt || c.createdAt).getTime() < cutoff)
    .map((c) => ({ ...c, recoverUrl: `${process.env.STORE_URL || 'http://localhost:3000'}/cart?restore=${c.id}`, items: c.items.map((i) => ({ ...i, name: findById('products', i.productId)?.name || 'Removed product' })) })));
});
r.post('/carts/:id/remind', (req, res) => {
  const c = findById('carts', req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  if (!c.email) return res.status(400).json({ error: 'No email on this checkout. Use WhatsApp instead.' });
  const url = `${process.env.STORE_URL || 'http://localhost:3000'}/cart?restore=${c.id}`;
  sendMail({ to: c.email, subject: 'You left something in your cart', text: `Hi ${c.name || 'there'},\n\nYour cart at Koncept Print is saved. Pick up where you left off:\n${url}\n\n${str(req.body.message, 500)}\n\nQuestions? Just reply to this email.` });
  res.json(update('carts', c.id, { remindedAt: new Date().toISOString(), reminders: (c.reminders || 0) + 1 }));
});
r.delete('/carts/:id', (req, res) => res.json({ ok: remove('carts', req.params.id) }));

// ---------- Staff accounts & Koncept Print RBAC ----------
const ROLES = VALID_ROLES;
r.get('/roles', ownerOnly, async (_req, res, next) => {
  try {
    const p = getPool();
    const [{ rows: roles }, { rows: permissions }, { rows: mappings }] = await Promise.all([
      p.query('SELECT id, name, description FROM roles ORDER BY id'),
      p.query('SELECT id, key, description, module FROM permissions ORDER BY module, key'),
      p.query('SELECT rp.role_id, pm.key FROM role_permissions rp JOIN permissions pm ON pm.id = rp.permission_id'),
    ]);
    res.json({ roles, permissions, mappings });
  } catch (err) {
    next(err);
  }
});
r.get('/staff', ownerOnly, (_req, res) => res.json(col('admins').map(publicUser)));
r.post('/staff', ownerOnly, (req, res) => {
  const email = str(req.body.email).toLowerCase();
  if (!str(req.body.name) || !/^\S+@\S+\.\S+$/.test(email) || String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Name, email and a 6+ character password are required.' });
  if (col('admins').some((a) => a.email === email)) return res.status(409).json({ error: 'A staff account with this email exists.' });
  const role = req.body.role ? normalizeRole(req.body.role) : 'sales';
  const a = insert('admins', { name: str(req.body.name), email, role: ROLES.includes(role) ? role : 'sales', active: true, passwordHash: bcrypt.hashSync(req.body.password, 10) });
  res.json(publicUser(a));
});
r.patch('/staff/:id', ownerOnly, (req, res) => {
  const a = findById('admins', req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  const patch = {};
  if (req.body.role) {
    const rNorm = normalizeRole(req.body.role);
    if (ROLES.includes(rNorm)) patch.role = rNorm;
  }
  if ('active' in req.body) patch.active = !!req.body.active;
  if ('name' in req.body && str(req.body.name)) patch.name = str(req.body.name);
  if ('email' in req.body) {
    const email = str(req.body.email).toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email / login ID.' });
    if (col('admins').some((x) => x.id !== a.id && x.email === email)) return res.status(409).json({ error: 'Another admin account already uses this email.' });
    patch.email = email;
  }
  if (req.body.password) {
    if (String(req.body.password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    patch.passwordHash = bcrypt.hashSync(req.body.password, 10);
  }
  const owners = col('admins').filter((x) => (x.role || 'owner') === 'owner' && x.active !== false && x.id !== a.id);
  if ((a.role || 'owner') === 'owner' && ((patch.role && patch.role !== 'owner') || patch.active === false) && !owners.length) return res.status(400).json({ error: 'Keep at least one active owner.' });
  res.json(publicUser(update('admins', a.id, patch)));
});
r.delete('/staff/:id', ownerOnly, (req, res) => {
  if (req.params.id === req.admin.id) return res.status(400).json({ error: 'You cannot delete yourself.' });
  res.json({ ok: remove('admins', req.params.id) });
});

r.get('/audit', managerOnly, (_req, res) => res.json(col('audit').slice(0, 500)));

r.get('/errors', managerOnly, async (_req, res, next) => {
  try {
    const { rows } = await getPool().query('SELECT id, service, level, method, path, status_code, message, request_id, user_id, ip, created_at FROM error_logs ORDER BY created_at DESC LIMIT 200');
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

r.post('/backup', ownerOnly, async (_req, res, next) => {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups');
    const info = await runJsonBackup({ backupDir, serviceName: 'website-backend', getSnapshot });
    res.json({ ok: true, ...info, file: path.basename(info.file) });
  } catch (err) {
    next(err);
  }
});

export default r;
