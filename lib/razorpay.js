import crypto from 'crypto';
import { getSettings } from './db.js';
import { toPaise } from './pricing.js';
import { runWithResilience } from './infra/redisClient.js';

function cfg() {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  return {
    keyId: st.razorpayKeyId || process.env.RAZORPAY_KEY_ID || '',
    keySecret: st.razorpayKeySecret || process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: st.razorpayWebhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || '',
  };
}

export function razorpayConfigured() {
  const c = cfg();
  return Boolean(c.keyId && c.keySecret);
}

/** PhonePe is the store's gateway. Razorpay only takes new payments if it is switched on in Integrations. */
export function razorpayOffered() {
  let on = false;
  try { on = getSettings()?.razorpayEnabled === true; } catch {}
  return on && razorpayConfigured();
}

export function razorpayKeyId() {
  return cfg().keyId;
}

function safeTimingEqualHex(a = '', b = '') {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  if (!x.length || x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

export function verifyRazorpayCheckoutSignature({ razorpayOrderId, razorpayPaymentId, signature }) {
  const { keySecret } = cfg();
  if (!keySecret || !razorpayOrderId || !razorpayPaymentId || !signature) return false;
  const expected = crypto.createHmac('sha256', keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  return safeTimingEqualHex(expected, signature);
}

export function verifyRazorpayWebhookSignature(rawBody, signatureHeader) {
  const { webhookSecret } = cfg();
  if (!webhookSecret || !rawBody || !signatureHeader) return false;
  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  return safeTimingEqualHex(expected, String(signatureHeader));
}

const API_BASE = () => (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/$/, '');

async function rzpFetch(path, { method = 'GET', body, headers = {}, maxAttempts = 2 } = {}) {
  const { keyId, keySecret } = cfg();
  if (!keyId || !keySecret) {
    const e = new Error('Razorpay credentials are not configured.');
    e.status = 501;
    throw e;
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  return runWithResilience('razorpay', async ({ signal }) => {
    const res = await fetch(`${API_BASE()}${path}`, {
      method,
      signal,
      headers: {
        Authorization: `Basic ${auth}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.description || `Razorpay HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }, { maxAttempts, baseDelayMs: 600, failureThreshold: 10, resetMs: 120e3, timeoutMs: 9000 });
}

export async function createRazorpayOrder({ order, amountRs }) {
  const amount = toPaise(amountRs);
  if (amount < 100) {
    const err = new Error('Minimum online payable amount is ₹1.');
    err.status = 400;
    throw err;
  }
  return rzpFetch('/orders', {
    method: 'POST',
    body: {
      amount,
      currency: 'INR',
      receipt: String(order.number || order.id).slice(0, 40),
      notes: { orderId: order.id, orderNumber: order.number },
    },
  });
}

export async function fetchRazorpayOrderPayments(razorpayOrderId) {
  return rzpFetch(`/orders/${encodeURIComponent(razorpayOrderId)}/payments`);
}

export const fetchRazorpayPayment = (paymentId) => rzpFetch(`/payments/${encodeURIComponent(paymentId)}`);

export const fetchRazorpayOrder = (razorpayOrderId) => rzpFetch(`/orders/${encodeURIComponent(razorpayOrderId)}`);

export const fetchRazorpayRefunds = (paymentId) => rzpFetch(`/payments/${encodeURIComponent(paymentId)}/refunds`);

/** Razorpay returns an authorised payment to the customer after a few days unless it is captured. */
export const captureRazorpayPayment = (payment) => rzpFetch(`/payments/${encodeURIComponent(payment.id)}/capture`, {
  method: 'POST',
  body: { amount: payment.amount, currency: payment.currency || 'INR' },
});

// Never retried automatically: a refund whose answer was lost may already have gone through.
export async function refundRazorpayPayment({ paymentId, amountRs, notes = {}, idempotencyKey = '' }) {
  return rzpFetch(`/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    body: { amount: toPaise(amountRs), speed: 'normal', notes },
    maxAttempts: 1,
    headers: idempotencyKey ? { 'X-Refund-Idempotency': idempotencyKey } : {},
  });
}
