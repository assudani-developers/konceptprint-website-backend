// PhonePe Payment Gateway, Standard Checkout v2 (Client ID + Client Secret).
// The keys are saved from the admin panel (Integrations → PhonePe), or on the server as
// PHONEPE_CLIENT_ID, PHONEPE_CLIENT_SECRET, PHONEPE_CLIENT_VERSION, PHONEPE_ENV (PROD or UAT),
// PHONEPE_WEBHOOK_USER and PHONEPE_WEBHOOK_PASSWORD.
//
// Safety rules followed here:
// - amounts are always taken from our own order, never from the browser;
// - a webhook is only a nudge: the real state always comes from a fresh status check with PhonePe;
// - the paid amount must equal the amount we asked for, otherwise the payment is flagged for review.
import crypto from 'crypto';
import { getSettings } from './db.js';
import { storeUrl } from './storeUrl.js';
import { cacheDelPrefix, cacheGet, cacheSet, runWithResilience } from './infra/redisClient.js';

function cfg() {
  let st = {};
  try { st = getSettings() || {}; } catch {}
  return {
    id: st.phonepeClientId || process.env.PHONEPE_CLIENT_ID || '',
    secret: st.phonepeClientSecret || process.env.PHONEPE_CLIENT_SECRET || '',
    version: String(st.phonepeClientVersion || process.env.PHONEPE_CLIENT_VERSION || '1'),
    test: (st.phonepeEnv || process.env.PHONEPE_ENV || 'PROD') !== 'PROD',
    hookUser: st.phonepeWebhookUser || process.env.PHONEPE_WEBHOOK_USER || '',
    hookPassword: st.phonepeWebhookPassword || process.env.PHONEPE_WEBHOOK_PASSWORD || '',
  };
}
export const phonepeConfigured = () => { const c = cfg(); return Boolean(c.id && c.secret); };
export const phonepeTestMode = () => cfg().test;

// PHONEPE_API_BASE lets tests point at a mock server.
function hosts(c) {
  const mock = process.env.PHONEPE_API_BASE;
  if (mock) return { auth: mock, pg: mock };
  const sandbox = 'https://api-preprod.phonepe.com/apis/pg-sandbox';
  return c.test ? { auth: sandbox, pg: sandbox } : { auth: 'https://api.phonepe.com/apis/identity-manager', pg: 'https://api.phonepe.com/apis/pg' };
}

const fail = (message, status, code) => Object.assign(new Error(message), { status, code });
const notConfigured = () => fail('Online payment is not set up yet.', 501);

const TOKEN_PREFIX = 'phonepe:token:';
export const resetPhonepeSession = () => cacheDelPrefix(TOKEN_PREFIX).catch(() => {});

async function getToken(c, signal, fresh = false) {
  // A changed key or mode gets its own token, so an old one is never reused.
  const key = TOKEN_PREFIX + crypto.createHash('sha256').update([c.id, c.secret, c.version, c.test].join('|')).digest('hex').slice(0, 24);
  const saved = fresh ? null : await cacheGet(key);
  if (saved) return saved;
  const res = await fetch(`${hosts(c).auth}/v1/oauth/token`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.id, client_version: c.version, client_secret: c.secret, grant_type: 'client_credentials' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    if (res.status >= 500 || res.status === 429) throw fail('PhonePe is not answering right now.', res.status);
    throw fail('PhonePe did not accept the Client ID and Client Secret.', 401);
  }
  const left = Number(data.expires_at) - Math.floor(Date.now() / 1000);
  await cacheSet(key, data.access_token, Math.max(30, Math.min(86400, (left > 0 ? left : 600) - 120)));
  return data.access_token;
}

async function call(path, { body, retry = true } = {}) {
  const c = cfg();
  if (!c.id || !c.secret) throw notConfigured();
  return runWithResilience('phonepe', async ({ signal }) => {
    for (let attempt = 0; ; attempt += 1) {
      const token = await getToken(c, signal, attempt > 0);
      const res = await fetch(hosts(c).pg + path, {
        method: body ? 'POST' : 'GET', signal, headers: { 'Content-Type': 'application/json', Authorization: `O-Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (res.status === 401 && attempt === 0) continue; // the token ran out: ask for a new one, once
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw fail(data?.message || `PhonePe HTTP ${res.status}`, res.status, data?.code);
      return data;
    }
  }, { maxAttempts: retry ? 2 : 1, baseDelayMs: 600, failureThreshold: 10, resetMs: 120e3, timeoutMs: 10000 });
}

/** Logs in with the saved keys. Moves no money. */
export async function testPhonepe() {
  const c = cfg();
  if (!c.id || !c.secret) throw notConfigured();
  await getToken(c, AbortSignal.timeout(15000), true);
  return { ok: true, test: c.test };
}

export const newTxnId = (prefix) => `${String(prefix).replace(/\W/g, '')}${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`.slice(0, 40).toUpperCase();

// Minutes a pay page stays open. After that PhonePe closes it and nobody can pay on it.
const PAY_MINUTES = 15;

/** Opens a pay page for `amount` rupees. The same txnId can be sent again until someone tries to pay on it. */
export async function createPayment({ order, amount, txnId }) {
  const phone = String(order.address?.phone || '').replace(/\D/g, '').slice(-10);
  const data = await call('/checkout/v2/pay', {
    body: {
      merchantOrderId: txnId,
      amount: Math.round(amount * 100),
      expireAfter: PAY_MINUTES * 60,
      metaInfo: { udf1: order.id, udf2: order.number },
      paymentFlow: {
        type: 'PG_CHECKOUT',
        merchantUrls: { redirectUrl: `${storeUrl()}/order/${order.id}?txn=${txnId}${order.viewToken ? `&k=${order.viewToken}` : ''}` },
      },
      ...(/^[6-9]\d{9}$/.test(phone) ? { prefillUserLoginDetails: { phoneNumber: phone } } : {}),
    },
  });
  if (!/^https?:\/\//.test(data?.redirectUrl || '')) throw fail(data?.message || 'Could not start payment. Please try again.', 502);
  return { url: data.redirectUrl };
}

const stateOf = (s) => (s === 'COMPLETED' ? 'success' : s === 'FAILED' ? 'failed' : 'pending');

/**
 * Asks PhonePe for the real state of a payment: { state: 'success'|'failed'|'pending', trying, amount, ... }.
 * `trying` means the customer already started paying and the bank has not answered yet.
 */
export async function checkStatus(txnId) {
  let d;
  try {
    d = await call(`/checkout/v2/order/${encodeURIComponent(txnId)}/status?details=true`);
  } catch (e) {
    // The pay page was never created, so nothing can have been paid on it.
    if (/ORDER_NOT_FOUND|INVALID_MERCHANT_ORDER_ID/.test(e.code || '')) return { state: 'failed', trying: false, amount: 0, method: '', providerRef: '', raw: { code: e.code } };
    throw e;
  }
  const tries = Array.isArray(d?.paymentDetails) ? d.paymentDetails : [];
  const won = tries.find((x) => x.state === 'COMPLETED') || tries[0] || {};
  return {
    state: stateOf(d?.state), trying: d?.state === 'PENDING' && tries.some((x) => x.state === 'PENDING'), amount: (Number(d?.amount) || 0) / 100,
    method: String(won.paymentMode || ''), providerRef: String(won.transactionId || d?.orderId || ''), raw: {
      state: d?.state, orderId: d?.orderId, code: d?.errorCode || '', detail: d?.detailedErrorCode || '', amount: d?.amount,
      // Each try with its bank reference, for disputes. Card and account numbers are not kept.
      tries: tries.slice(0, 10).map((x) => ({ id: x.transactionId, mode: x.paymentMode, state: x.state, amount: x.amount, at: x.timestamp, code: x.errorCode || '', detail: x.detailedErrorCode || '', utr: x.rail?.utr || x.splitInstruments?.[0]?.rail?.utr || '' })),
    },
  };
}

/** Refunds part or all of a successful payment. Never repeated on its own: a lost answer is looked up instead. */
export async function refund({ originalTxnId, refundTxnId, amount }) {
  if (amount < 1) throw fail('PhonePe can refund ₹1 or more.', 400);
  const d = await call('/payments/v2/refund', { body: { merchantRefundId: refundTxnId, originalMerchantOrderId: originalTxnId, amount: Math.round(amount * 100) }, retry: false });
  return { state: stateOf(d?.state), raw: { state: d?.state, refundId: d?.refundId } };
}

/** state 'missing' means PhonePe never received this refund. */
export async function checkRefund(refundTxnId) {
  try {
    const d = await call(`/payments/v2/refund/${encodeURIComponent(refundTxnId)}/status`);
    return { state: stateOf(d?.state), raw: { state: d?.state, refundId: d?.refundId, code: d?.errorCode || '' } };
  } catch (e) {
    if (/NOT_FOUND|INVALID_MERCHANT_REFUND_ID/.test(e.code || '')) return { state: 'missing', raw: { code: e.code } };
    throw e;
  }
}

/** PhonePe sends SHA256(username:password) in the Authorization header of each webhook. */
export function verifyCallback(header) {
  const c = cfg();
  if (!c.hookUser || !c.hookPassword || !header) return false;
  const expected = Buffer.from(crypto.createHash('sha256').update(`${c.hookUser}:${c.hookPassword}`).digest('hex'));
  const got = Buffer.from(String(header).replace(/^SHA256[\s(]*/i, '').replace(/\)$/, '').trim().toLowerCase());
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}
