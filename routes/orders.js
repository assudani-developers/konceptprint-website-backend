import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { renderInvoicePdfBuffer } from '../lib/invoicePdf.js';
import {
  col, insert, findById, getSettings, setSettings, code, uid, update,
  withTransaction, atomicStockDelta, writeOutboxEvent, runIdempotent, upsertRowDirect,
} from '../lib/db.js';
import { optionalUser, requireUser, readTokenFromReq, signToken, publicUser } from '../lib/auth.js';
import { consumeCheckoutVerification, findLogin, mergeDeviceIntoUser } from './auth.js';
import { buildQuote, financialYear } from '../lib/commerce.js';
import { adjustStock } from '../lib/stock.js';
import { sendMail } from '../lib/mailer.js';
import { mayViewOrder, orderLink, ownsOrder } from '../lib/orderAccess.js';
import { rateLimit } from '../lib/rateLimit.js';
import { round2 } from '../lib/pricing.js';
import { ORDER_STATUSES, assertOrderTransition } from '../lib/orderStateMachine.js';
import { assessCodEligibility, recordCodVelocity } from '../lib/codShield.js';
import { emitRealtime } from '../lib/infra/realtime.js';
import { currentRequestId } from '../lib/infra/observability.js';
import { withLock } from '../lib/infra/redisClient.js';
import { cancelShipmentLater } from '../lib/shipments.js';
import { nudgeOutboxDispatcher } from '../lib/workers.js';

export { ORDER_STATUSES };
const r = Router();
const s = (v) => (typeof v === 'string' ? v.trim() : '');

export const PAY_METHODS = ['phonepe', 'razorpay', 'upi', 'cod', 'credit', 'bank', 'cash'];

const cleanAddress = (address = {}) => ({
  name: s(address.name), phone: s(address.phone), email: s(address.email).toLowerCase(),
  line1: s(address.line1), line2: s(address.line2), city: s(address.city), state: s(address.state), pincode: s(address.pincode),
});

// Six random digits repeat sooner than expected, and a repeated number was silently not saved.
function nextOrderNumber() {
  for (let i = 0; i < 50; i += 1) {
    const n = code('KP');
    if (!col('orders').some((o) => o.number === n)) return n;
  }
  return `KP-${Date.now().toString().slice(-9)}`;
}

function nextInvoiceNo() {
  const st = getSettings();
  const fy = financialYear();
  const seq = { ...(st.invoiceSeq || {}) };
  seq[fy] = (seq[fy] || 0) + 1;
  setSettings({ invoiceSeq: seq });
  return `${st.invoicePrefix || 'KP'}/${fy}/${String(seq[fy]).padStart(4, '0')}`;
}

function validateOrderInput(body, user, allowAnyMethod) {
  const addr = cleanAddress(body.address);
  for (const k of ['name', 'phone', 'email', 'line1', 'city', 'state', 'pincode']) {
    if (!addr[k]) return { error: `Please fill in ${k === 'line1' ? 'address' : k}.` };
  }
  if (!/^\d{6}$/.test(addr.pincode)) return { error: 'Please enter a valid 6-digit pincode.' };
  if (!/^[+\d\s-]{10,15}$/.test(addr.phone)) return { error: 'Please enter a valid phone number.' };
  if (!/^\S+@\S+\.\S+$/.test(addr.email)) return { error: 'Please enter a valid email.' };

  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) {
    return { error: 'Your cart must have between 1 and 50 line items.' };
  }
  for (const it of body.items) {
    const qty = Number(it.qty);
    if (!Number.isFinite(qty) || qty < 1 || qty > 1000000) {
      return { error: 'Invalid item quantity.' };
    }
  }

  const method = PAY_METHODS.includes(body.paymentMethod) ? body.paymentMethod : 'cod';
  const q = buildQuote({ items: body.items, user, email: addr.email, couponCode: body.couponCode, paymentMethod: method, state: addr.state });
  if (q.error) return { error: q.error };
  if (body.couponCode && q.couponError) return { error: q.couponError };
  if (!allowAnyMethod) {
    if (method === 'phonepe' && !q.payment.phonepe.enabled) return { error: 'PhonePe online payment is not available right now. Please choose another option.' };
    if (method === 'razorpay' && !q.payment.razorpay?.enabled) return { error: 'Razorpay online payment is not available right now. Please choose another option.' };
    if (method === 'cod' && !q.payment.cod.enabled) return { error: q.payment.cod.reason || 'Cash on delivery is not available for this order.' };
    if (method === 'credit' && !q.payment.credit.enabled) return { error: 'Pay-later is not enabled for your account.' };
    if (method === 'upi' && !q.payment.upi.enabled) return { error: 'Please choose another payment option.' };
    if (['bank', 'cash'].includes(method)) return { error: 'Please choose another payment option.' };
  }
  return { addr, method, q };
}

export async function createOrderAtomic(body, user, { by = 'customer', allowAnyMethod = false, idempotencyKey = '', clientIp = '', userAgent = '' } = {}) {
  const checked = validateOrderInput(body, user, allowAnyMethod);
  if (checked.error) return { statusCode: 400, body: { error: checked.error } };
  const { addr, method, q } = checked;

  if (!allowAnyMethod && method === 'cod') {
    const codCheck = await assessCodEligibility({ phone: addr.phone, email: addr.email, ip: clientIp, user });
    if (!codCheck.allowed) return { statusCode: 400, body: { error: codCheck.reason } };
  }

  const key = s(idempotencyKey || body.idempotencyKey).slice(0, 128);
  const couponLockName = q.coupon?.code ? `coupon:${q.coupon.code}` : null;

  // Orders using the same coupon go one at a time, so a usage limit cannot be passed by ordering twice at once.
  const execCreate = () => (couponLockName
    ? withLock(couponLockName, async () => {
      const recheck = validateOrderInput(body, user, allowAnyMethod);
      return recheck.error ? { statusCode: 400, body: { error: recheck.error } } : placeOrder();
    }, { ttlMs: 20000 })
    : placeOrder());

  const placeOrder = async () => {
      const settings = getSettings();
      const isOrg = ['business', 'reseller'].includes(user?.accountType);
      const advance = method === 'cod' && q.payment.cod.advancePct ? Math.round((q.totals.total * q.payment.cod.advancePct) / 100) : 0;
      const now = new Date().toISOString();

      const orderId = uid();
      const orderNumber = nextOrderNumber();
      const correlationId = currentRequestId() || '';

      const orderDoc = {
        id: orderId,
        number: orderNumber,
        invoiceNo: nextInvoiceNo(),
        viewToken: crypto.randomBytes(16).toString('hex'),
        metaEventId: `kp_purchase_${orderId}`,
        idempotencyKey: key || undefined,
        cartId: s(body.cartId).slice(0, 64) || undefined,
        userId: user?.id || null,
        emailVerificationPending: body?.verifyLater === true ? true : undefined,
        customerType: user?.accountType || 'guest',
        company: isOrg ? user.company || s(body.company) : s(body.company),
        gstin: (isOrg && user.gstin ? user.gstin : s(body.gstin)).toUpperCase(),
        items: q.lines,
        address: addr,
        notes: s(body.notes).slice(0, 1000),
        couponCode: q.coupon?.code || null,
        couponMeta: q.coupon ? { code: q.coupon.code, type: q.coupon.type, value: q.coupon.value, minOrder: q.coupon.minOrder || 0 } : null,
        ...q.totals,
        shippingZone: q.shippingZone.name,
        paymentMethod: method,
        paymentStatus: 'pending',
        amountPaid: 0,
        amountDue: q.totals.total,
        advanceDue: advance,
        creditDueAt: method === 'credit' ? new Date(Date.now() + q.payment.credit.days * 864e5).toISOString() : null,
        status: 'placed',
        source: s(body.source).slice(0, 20) || 'web',
        adsConsent: body.adsConsent === true,
        createdBy: by,
        timeline: [{ status: 'placed', at: now, note: by === 'customer' ? 'Order placed' : `Order created by ${by}` }],
      };

      const list = q.lines.map((l) => `• ${l.name}${l.mode === 'blank' ? ' (blank)' : ''} × ${l.qty} — ₹${l.total}`).join('\n');
      const payLine = ['phonepe', 'razorpay'].includes(method) ? 'Complete the online payment to confirm your order.'
        : method === 'cod' ? (advance ? `Pay an advance of ₹${advance} online to confirm; the rest on delivery.` : 'Pay on delivery after WhatsApp confirmation.')
          : method === 'credit' ? 'Payment on your account terms.' : "We'll share a UPI link after you approve the design proof.";

      const outboxEvents = [];
      if (method === 'cod') {
        outboxEvents.push({ eventType: 'wa_order_confirm', payload: { orderId, mode: 'cod_verify' } });
      } else if (!['phonepe', 'razorpay'].includes(method)) {
        outboxEvents.push({ eventType: 'wa_order_confirm', payload: { orderId, mode: 'confirm' } });
        outboxEvents.push({ eventType: 'meta_capi', payload: { orderId, eventName: 'Purchase', eventId: `kp_purchase_${orderId}`, clientIp, userAgent } });
      }
      if (!['phonepe', 'razorpay'].includes(method)) {
        outboxEvents.push({
          eventType: 'mail',
          payload: {
            to: addr.email,
            subject: `Order ${orderNumber} received — ${settings.storeName || 'Koncept Print'}`,
            text: `Hi ${addr.name},\n\nThanks for your order!\n\n${list}\n\nTotal: ₹${q.totals.total}\n${payLine}\n\nWe'll share a design proof before printing.\nTrack it here: ${orderLink(orderDoc)}`,
          },
        });
        if (settings.email) {
          outboxEvents.push({
            eventType: 'mail',
            payload: {
              to: settings.email,
              subject: `New order ${orderNumber} — ₹${q.totals.total} (${method.toUpperCase()})`,
              text: `${addr.name} (${addr.phone}, ${addr.city})\n${list}`,
            },
          });
        }
      }

      try {
        await withTransaction(async (client) => {
          await atomicStockDelta(client, q.lines);
          for (const ev of outboxEvents) {
            await writeOutboxEvent(client, { eventType: ev.eventType, aggregateId: orderId, payload: ev.payload, correlationId });
          }
        });
      } catch (err) {
        return { statusCode: err.status || 409, body: { error: err.message } };
      }

      const order = insert('orders', orderDoc);
      await upsertRowDirect('orders', findById('orders', order.id)).catch(() => {});

      for (const l of q.lines) {
        const p = findById('products', l.productId);
        if (p?.trackStock) {
          const mv = insert('stockMoves', {
            productId: p.id, productName: p.name, sku: p.sku || '',
            change: -l.qty, before: Number(p.stock) + l.qty, after: Number(p.stock),
            reason: 'Order', note: '', ref: order.number, by,
          });
          await upsertRowDirect('stockMoves', mv).catch(() => {});
        }
      }

      if (order.cartId) {
        const c = findById('carts', order.cartId);
        if (c) update('carts', c.id, { orderId: order.id, convertedAt: now });
      }

      if (method === 'cod') {
        await recordCodVelocity({ phone: addr.phone, ip: clientIp });
      }

      nudgeOutboxDispatcher().catch(() => {});
      emitRealtime('admins', 'order:created', { id: order.id, number: order.number, total: order.total, status: order.status });
      emitRealtime('admins', 'stock:changed', { orderId: order.id });

      return { statusCode: 200, body: { order: findById('orders', order.id) } };
  };

  if (key) {
    return runIdempotent({
      key,
      scope: 'orders:create',
      payload: { items: body.items, address: addr, couponCode: body.couponCode || '', paymentMethod: method },
      fn: execCreate,
    });
  }
  return execCreate();
}

// Legacy synchronous wrapper kept for admin manual orders
export function createOrder(body, user, opts = {}) {
  const checked = validateOrderInput(body, user, !!opts.allowAnyMethod);
  if (checked.error) return { error: checked.error };
  const { addr, method, q } = checked;
  const key = s(body.idempotencyKey).slice(0, 64);
  if (key) {
    const dup = col('orders').find((o) => o.idempotencyKey === key);
    if (dup) return { order: dup, duplicate: true };
  }
  const settings = getSettings();
  const isOrg = ['business', 'reseller'].includes(user?.accountType);
  const advance = method === 'cod' && q.payment.cod.advancePct ? Math.round((q.totals.total * q.payment.cod.advancePct) / 100) : 0;
  const now = new Date().toISOString();
  const order = insert('orders', {
    number: nextOrderNumber(), invoiceNo: nextInvoiceNo(), viewToken: crypto.randomBytes(16).toString('hex'), idempotencyKey: key || undefined,
    cartId: s(body.cartId).slice(0, 64) || undefined, userId: user?.id || null,
    customerType: user?.accountType || 'guest', company: isOrg ? user.company || s(body.company) : s(body.company),
    gstin: (isOrg && user.gstin ? user.gstin : s(body.gstin)).toUpperCase(),
    items: q.lines, address: addr, notes: s(body.notes).slice(0, 1000), couponCode: q.coupon?.code || null,
    ...q.totals, shippingZone: q.shippingZone.name, paymentMethod: method, paymentStatus: 'pending',
    amountPaid: 0, amountDue: q.totals.total, advanceDue: advance,
    creditDueAt: method === 'credit' ? new Date(Date.now() + q.payment.credit.days * 864e5).toISOString() : null,
    status: 'placed', source: s(body.source).slice(0, 20) || 'web', createdBy: opts.by || 'customer',
    timeline: [{ status: 'placed', at: now, note: opts.by === 'admin' ? 'Order created by admin' : 'Order placed' }],
  });
  for (const l of q.lines) {
    const p = findById('products', l.productId);
    if (p?.trackStock) adjustStock(p.id, -l.qty, 'Order', { ref: order.number });
  }
  emitRealtime('admins', 'order:created', { id: order.id, number: order.number, total: order.total, status: order.status });
  return { order };
}

function checkRetailAccess(user) {
  const settings = getSettings();
  if (settings.maintenanceMode === true) {
    return {
      status: 503,
      message: settings.maintenanceMessage || 'Checkout is temporarily paused for store maintenance. Please try again shortly.',
    };
  }
  if (user?.accountType === 'reseller' && settings.resellerEnabled === false) {
    return { status: 403, message: 'The Reseller ordering portal is currently paused by the store admin.' };
  }
  if (user?.accountType === 'business' && settings.businessEnabled === false) {
    return { status: 403, message: 'Corporate & Business ordering is currently paused by the store admin.' };
  }
  if (settings.retailEnabled === false && !['business', 'reseller'].includes(user?.accountType)) {
    return { status: 403, message: 'Direct retail checkout is currently paused. Order via a Business or Reseller account, or request a bulk quote.' };
  }
  return null;
}

r.post('/quote', optionalUser, rateLimit({ tier: 'quote', windowMs: 60e3, max: 120 }), async (req, res) => {
  const blocked = checkRetailAccess(req.user);
  if (blocked) return res.status(blocked.status).json({ error: blocked.message });
  const q = buildQuote({
    items: req.body.items, user: req.user, email: s(req.body.email).toLowerCase(), couponCode: req.body.couponCode,
    paymentMethod: req.body.paymentMethod, state: req.body.state,
  });
  if (q.error) return res.status(400).json({ error: q.error });
  const codCheck = await assessCodEligibility({ phone: req.body.phone, email: req.body.email, ip: req.ip, user: req.user });
  if (!codCheck.allowed && q.payment?.cod) {
    q.payment.cod.enabled = false;
    q.payment.cod.reason = codCheck.reason;
  }
  res.json({ ...q, lines: q.lines.map(({ productId, mode, qty, unit, total, gstRate }) => ({ productId, mode, qty, unit, total, gstRate })) });
});

r.post('/', optionalUser, rateLimit({ tier: 'order', windowMs: 10 * 60e3, max: 40 }), async (req, res, next) => {
  try {
    const blocked = checkRetailAccess(req.user);
    if (blocked) return res.status(blocked.status).json({ error: blocked.message });

    let actingUser = req.user;
    let authPayload = {};
    const verifyLater = !req.user && req.body?.verifyLater === true && req.body?.requireEmailOtp !== true && !req.body?.verificationToken;
    const requiresOtp = !req.user && !verifyLater && (process.env.NODE_ENV !== 'test' || req.body?.requireEmailOtp === true || Boolean(req.body?.verificationToken));

    if (verifyLater) {
      const addrEmail = s(req.body?.address?.email).toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(addrEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      const pw = String(req.body?.checkoutPassword || '');
      if (pw && pw.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters, or leave it blank to verify later.' });
      }
      const existingAccount = findLogin(addrEmail);
      const cleanAddr = cleanAddress(req.body?.address);
      if (!existingAccount) {
        const company = s(req.body?.company);
        const created = insert('users', {
          name: cleanAddr.name || addrEmail.split('@')[0],
          email: addrEmail,
          phone: cleanAddr.phone,
          accountType: company ? 'business' : 'personal',
          company,
          gstin: s(req.body?.gstin).toUpperCase(),
          addresses: [{ id: code('AD'), label: 'Home', ...cleanAddr }],
          wishlist: [],
          tags: [],
          active: true,
          emailVerified: false,
          passwordHash: pw.length >= 6 ? bcrypt.hashSync(pw, 10) : null,
        });
        const did = String(req.body?.deviceId || req.headers['x-device-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        const syncedAccount = did.length >= 8 ? (mergeDeviceIntoUser(created.id, did) || created) : created;
        actingUser = syncedAccount;
        authPayload = { token: signToken({ sub: syncedAccount.id, role: 'customer' }), user: publicUser(syncedAccount) };
      } else {
        // Keep guest pricing/privileges until email ownership is verified via OTP/login.
        actingUser = null;
      }
    } else if (requiresOtp) {
      const addrEmail = s(req.body?.address?.email).toLowerCase();
      const otpCheck = consumeCheckoutVerification(addrEmail, req.body?.verificationToken);
      if (!otpCheck.ok) return res.status(400).json({ error: otpCheck.error });

      let account = findLogin(addrEmail);
      const pw = String(req.body?.checkoutPassword || '');
      const cleanAddr = cleanAddress(req.body?.address);
      if (!account) {
        if (pw.length < 6) {
          return res.status(400).json({ error: 'Create or generate a password (at least 6 characters) to complete your order.' });
        }
        const company = s(req.body?.company);
        account = insert('users', {
          name: cleanAddr.name || addrEmail.split('@')[0],
          email: addrEmail,
          phone: cleanAddr.phone,
          accountType: company ? 'business' : 'personal',
          company,
          gstin: s(req.body?.gstin).toUpperCase(),
          addresses: [{ id: code('AD'), label: 'Home', ...cleanAddr }],
          wishlist: [],
          tags: [],
          active: true,
          emailVerified: true,
          passwordHash: bcrypt.hashSync(pw, 10),
        });
      } else {
        const savedAddrs = Array.isArray(account.addresses) ? [...account.addresses] : [];
        if (!savedAddrs.some((a) => a.line1 === cleanAddr.line1 && a.pincode === cleanAddr.pincode)) {
          savedAddrs.push({ id: code('AD'), label: savedAddrs.length ? 'Other' : 'Home', ...cleanAddr });
        }
        account = update('users', account.id, {
          emailVerified: true,
          lastLoginAt: new Date().toISOString(),
          addresses: savedAddrs.slice(0, 10),
          ...(pw.length >= 6 && !account.passwordHash ? { passwordHash: bcrypt.hashSync(pw, 10) } : {}),
        });
      }
      const did = String(req.body?.deviceId || req.headers['x-device-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const syncedAccount = did.length >= 8 ? (mergeDeviceIntoUser(account.id, did) || account) : account;
      actingUser = syncedAccount;
      authPayload = { token: signToken({ sub: syncedAccount.id, role: 'customer' }), user: publicUser(syncedAccount) };
    }

    const headerKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']) : '';
    const result = await createOrderAtomic(req.body, actingUser, {
      idempotencyKey: headerKey,
      clientIp: req.ip,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
    });
    return res.status(result.statusCode || 200).json({ ...result.body, ...authPayload });
  } catch (err) {
    next(err);
  }
});

r.get('/mine', requireUser, (req, res) => {
  const mine = col('orders')
    .filter((o) => ownsOrder(o, req.user))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  res.json(mine.map(publicOrder));
});

r.get('/track', rateLimit({ tier: 'track', windowMs: 10 * 60e3, max: 60 }), (req, res) => {
  const number = s(req.query.number).toUpperCase();
  const contact = s(req.query.contact).toLowerCase().replace(/\s/g, '');
  const o = col('orders').find((x) => x.number === number);
  // Compare the full email or all 10 phone digits; an empty or partial value must never match.
  const digits = contact.replace(/\D/g, '').slice(-10);
  const byEmail = contact.includes('@') && String(o?.address?.email || '').toLowerCase() === contact;
  const byPhone = !contact.includes('@') && digits.length === 10 && String(o?.address?.phone || '').replace(/\D/g, '').slice(-10) === digits;
  if (!byEmail && !byPhone) return res.status(404).json({ error: 'No order found with those details.' });
  const pub = publicOrder(o);
  res.json({ order: pub });
});

export function canAccessOrder(req, o) {
  return mayViewOrder(o, { key: s(req.query.k || req.headers['x-order-key']), user: req.user, token: readTokenFromReq(req) });
}

// Staff notes and courier costs stay in the admin panel.
export const publicOrder = ({ internalNote, idempotencyKey, ndrAnswer, courierFreight, courierId, tags, returnShipment: ret, ...pub }) => ({
  ...pub,
  ...(ret ? { returnShipment: { status: ret.status, courier: ret.courier || '', awb: ret.awb || '', trackingUrl: ret.trackingUrl || '', arrivedAt: ret.arrivedAt || null } } : {}),
});

r.get('/:id/invoice.pdf', optionalUser, async (req, res, next) => {
  try {
    const o = findById('orders', req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found' });
    if (!canAccessOrder(req, o)) return res.status(403).json({ error: 'Order access key or login required.' });
    const pdf = await renderInvoicePdfBuffer(o, getSettings());
    const safeNo = String(o.invoiceNo || o.number || o.id).replace(/[^a-zA-Z0-9_-]+/g, '-');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Koncept-Invoice-${safeNo}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) {
    next(err);
  }
});

r.get('/:id', optionalUser, (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (!canAccessOrder(req, o)) {
    return res.status(403).json({ error: 'Order access key or login required.' });
  }
  const pub = publicOrder(o);
  res.json({ order: pub });
});

r.post('/:id/cancel', requireUser, (req, res) => {
  const o = findById('orders', req.params.id);
  const canCancel = o && ownsOrder(o, req.user);
  if (!canCancel) return res.status(404).json({ error: 'Order not found' });
  if (!['placed', 'confirmed'].includes(o.status)) return res.status(400).json({ error: 'This order is already in production and can’t be cancelled online. Please call us.' });
  try { assertOrderTransition(o.status, 'cancelled'); } catch (e) { return res.status(e.status || 409).json({ error: e.message }); }
  restoreStock(o);
  const note = o.amountPaid > 0 ? `Cancelled by customer · refund of ₹${round2(o.amountPaid - (o.amountRefunded || 0))} due` : 'Cancelled by customer';
  const out = update('orders', o.id, { status: 'cancelled', refundDue: o.amountPaid > 0, timeline: [...o.timeline, { status: 'cancelled', at: new Date().toISOString(), note }] });
  cancelShipmentLater(out);
  sendMail({ to: getSettings().email, subject: `Order ${o.number} cancelled by customer`, text: note });
  res.json({ order: publicOrder(out) });
});

export function restoreStock(o) {
  if (o.stockRestored) return;
  for (const l of o.items) {
    const p = findById('products', l.productId);
    if (p?.trackStock) adjustStock(p.id, l.qty, 'Order cancelled', { ref: o.number });
  }
  o.stockRestored = true;
}

export default r;
