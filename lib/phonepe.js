// PhonePe Payment Gateway (Standard Checkout, PG v1). API keys are intentionally left blank.
// Add to backend/.env when PhonePe gives you credentials:
//   PHONEPE_MERCHANT_ID=
//   PHONEPE_SALT_KEY=
//   PHONEPE_SALT_INDEX=1
//   PHONEPE_ENV=UAT            # or PROD
//   PUBLIC_API_URL=https://api.yourdomain.in     (server-to-server callback)
//   STORE_URL=https://yourdomain.in              (customer returns here)
//
// Safety rules followed here:
// - amounts are always taken from our own order, never from the browser;
// - a callback is trusted only after its checksum matches AND a fresh status check with PhonePe agrees;
// - the paid amount must equal the amount we asked for, otherwise the payment is flagged for review.
import crypto from 'crypto';
import { runWithResilience } from './infra/redisClient.js';

export const phonepeConfigured = () => Boolean(process.env.PHONEPE_MERCHANT_ID && process.env.PHONEPE_SALT_KEY);

const HOST = () =>
  process.env.PHONEPE_ENV === 'PROD' ? 'https://api.phonepe.com/apis/hermes' : 'https://api-preprod.phonepe.com/apis/pg-sandbox';
const MID = () => process.env.PHONEPE_MERCHANT_ID;
const sha = (str) => crypto.createHash('sha256').update(str + process.env.PHONEPE_SALT_KEY).digest('hex') + '###' + (process.env.PHONEPE_SALT_INDEX || '1');

const notConfigured = () => Object.assign(new Error('Online payment is not set up yet.'), { status: 501 });

async function call(path, { body, method = 'POST' } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-MERCHANT-ID': MID() };
  let payload;
  if (body) {
    payload = Buffer.from(JSON.stringify(body)).toString('base64');
    headers['X-VERIFY'] = sha(payload + path);
  } else headers['X-VERIFY'] = sha(path);
  return runWithResilience('phonepe', async ({ signal }) => {
    const res = await fetch(HOST() + path, { method, headers, signal, ...(body ? { body: JSON.stringify({ request: payload }) } : {}) });
    const data = await res.json().catch(() => ({}));
    if (res.status >= 500 || res.status === 429) {
      const e = new Error(data?.message || `PhonePe HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return data;
  }, { maxAttempts: 2, baseDelayMs: 600, failureThreshold: 10, resetMs: 120e3, timeoutMs: 10000 });
}

export const newTxnId = (prefix) => `${String(prefix).replace(/\W/g, '')}${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`.slice(0, 34).toUpperCase();

// Starts a PhonePe pay page for `amount` rupees and returns the redirect URL.
export async function createPayment({ order, amount, txnId }) {
  if (!phonepeConfigured()) throw notConfigured();
  const data = await call('/pg/v1/pay', {
    body: {
      merchantId: MID(),
      merchantTransactionId: txnId,
      merchantUserId: (order.userId || `G${order.id}`).replace(/\W/g, '').slice(0, 36),
      amount: Math.round(amount * 100),
      redirectUrl: `${process.env.STORE_URL}/order/${order.id}?txn=${txnId}`,
      redirectMode: 'REDIRECT',
      callbackUrl: `${process.env.PUBLIC_API_URL}/api/payments/phonepe/callback`,
      mobileNumber: order.address.phone.replace(/\D/g, '').slice(-10),
      paymentInstrument: { type: 'PAY_PAGE' },
    },
  });
  const url = data?.data?.instrumentResponse?.redirectInfo?.url;
  if (!url) throw Object.assign(new Error(data?.message || 'Could not start payment. Please try again.'), { status: 502 });
  return { url };
}

// Asks PhonePe for the real state of a transaction. Returns { state: 'success'|'failed'|'pending', amount, raw }.
export async function checkStatus(txnId) {
  if (!phonepeConfigured()) throw notConfigured();
  const data = await call(`/pg/v1/status/${MID()}/${txnId}`, { method: 'GET' });
  const code = data?.code;
  const state = code === 'PAYMENT_SUCCESS' ? 'success'
    : ['PAYMENT_ERROR', 'PAYMENT_DECLINED', 'TIMED_OUT', 'TRANSACTION_NOT_FOUND', 'AUTHORIZATION_FAILED'].includes(code) ? 'failed'
      : 'pending';
  return { state, amount: (Number(data?.data?.amount) || 0) / 100, method: data?.data?.paymentInstrument?.type || '', providerRef: data?.data?.transactionId || '', raw: { code, message: data?.message } };
}

// Refunds part or all of a successful transaction.
export async function refund({ originalTxnId, refundTxnId, amount, userId }) {
  if (!phonepeConfigured()) throw notConfigured();
  const data = await call('/pg/v1/refund', {
    body: {
      merchantId: MID(),
      merchantUserId: String(userId || 'guest').replace(/\W/g, '').slice(0, 36),
      originalTransactionId: originalTxnId,
      merchantTransactionId: refundTxnId,
      amount: Math.round(amount * 100),
      callbackUrl: `${process.env.PUBLIC_API_URL}/api/payments/phonepe/callback`,
    },
  });
  const ok = data?.success === true || ['PAYMENT_SUCCESS', 'PAYMENT_PENDING'].includes(data?.code);
  if (!ok) throw Object.assign(new Error(data?.message || 'PhonePe did not accept the refund.'), { status: 502 });
  return { state: data?.code === 'PAYMENT_SUCCESS' ? 'success' : 'pending', raw: { code: data?.code, message: data?.message } };
}

// Verifies the X-VERIFY header PhonePe sends with the callback.
export function verifyCallback(base64Response, xVerify) {
  if (!phonepeConfigured() || !base64Response || !xVerify) return false;
  const expected = sha(base64Response);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(xVerify));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
