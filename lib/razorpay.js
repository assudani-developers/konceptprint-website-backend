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

async function rzpFetch(path, { method = 'GET', body } = {}) {
  const { keyId, keySecret } = cfg();
  if (!keyId || !keySecret) {
    const e = new Error('Razorpay credentials are not configured.');
    e.status = 501;
    throw e;
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  return runWithResilience('razorpay', async ({ signal }) => {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      signal,
      headers: {
        Authorization: `Basic ${auth}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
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
  }, { maxAttempts: 2, baseDelayMs: 600, failureThreshold: 10, resetMs: 120e3, timeoutMs: 9000 });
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

export async function refundRazorpayPayment({ paymentId, amountRs, notes = {} }) {
  return rzpFetch(`/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    body: { amount: toPaise(amountRs), speed: 'normal', notes },
  });
}
