// Runs the real server against a mock Razorpay. Resets the database, so local/throwaway databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5078;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = 'rzp-test-secret';
const HOOK = 'rzp-hook-secret';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const skip = LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

test('online payments cannot be faked, moved between orders, or taken twice', { skip }, async (t) => {
  const orders = new Map();
  const payments = new Map();
  const refunds = [];
  let refundMode = 'ok';
  let down = false;
  let seq = 0;
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const body = raw ? JSON.parse(raw) : {};
      const p = req.url.split('/').slice(1);
      if (down) return send(503, {});
      if (req.url === '/orders') { const o = { id: `order_${++seq}`, amount: body.amount, notes: body.notes }; orders.set(o.id, o); return send(200, o); }
      if (p[0] === 'orders' && p[2] === 'payments') return send(200, { items: [...payments.values()].filter((x) => x.order_id === p[1]) });
      if (p[0] === 'orders') return orders.has(p[1]) ? send(200, orders.get(p[1])) : send(400, { error: { description: 'no such order' } });
      const pay = payments.get(p[1]);
      if (!pay) return send(400, { error: { description: 'no such payment' } });
      if (p[2] === 'capture') { pay.status = 'captured'; return send(200, pay); }
      if (p[2] === 'refunds') return send(200, { items: refunds.filter((x) => x.payment_id === pay.id) });
      if (p[2] === 'refund') {
        if (refundMode === 'refuse') return send(400, { error: { description: 'Not enough balance' } });
        const r = { id: `rfnd_${++seq}`, payment_id: pay.id, amount: body.amount, status: 'processed', notes: body.notes, key: req.headers['x-refund-idempotency'] };
        refunds.push(r);
        return refundMode === 'lost' ? send(502, {}) : send(200, r);
      }
      return send(200, pay);
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const paid = (rzpOrder, { amount = orders.get(rzpOrder).amount, status = 'captured', notes = {} } = {}) => {
    const x = { id: `pay_${++seq}`, order_id: rzpOrder, amount, currency: 'INR', status, method: 'upi', notes };
    payments.set(x.id, x);
    return x;
  };

  const { loadDb, resetWithSeed, insert, setSettings, close } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  await loadDb();
  await resetWithSeed(buildSeed());
  await setSettings({ razorpayEnabled: true });
  insert('admins', { name: 'owner', email: 'owner@pay.test', role: 'owner', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  insert('coupons', { code: 'ONCE10', type: 'percent', value: 10, active: true, minOrder: 0, usageLimit: 1, perCustomerLimit: 0 });
  await close();
  await closeRedis();

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: DIR, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'pay-test', REDIS_PREFIX: `kp:pay:${Date.now()}:`, RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET: HOOK, RAZORPAY_API_BASE: `http://127.0.0.1:${mock.address().port}` },
  });
  t.after(async () => { proc.kill('SIGKILL'); mock.closeAllConnections(); mock.close(); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }

  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const { token } = (await call('POST', '/api/admin/login', { email: 'owner@pay.test', password: 'Passw0rd!' })).body;
  const admin = (method, url, body) => call(method, `/api/admin${url}`, body, { Authorization: `Bearer ${token}` });
  const listed = await admin('GET', '/products');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const products = listed.body;
  const product = products.find((p) => p.active && !p.trackStock && p.tiers?.length && !(p.customFields || []).some((f) => f.required && !f.default));
  const orderBody = (extra = {}) => ({
    paymentMethod: 'razorpay', items: [{ productId: product.id, qty: product.tiers[0].min, selections: {}, artwork: { type: 'later' } }],
    address: { name: 'Asha Rao', phone: `98${Math.floor(1e7 + Math.random() * 8e7)}`, email: 'asha@example.com', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' }, ...extra,
  });
  const newOrder = async (extra) => {
    const r = await call('POST', '/api/orders', orderBody(extra));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.order;
  };
  const key = (o) => ({ 'x-order-key': o.viewToken });
  const start = (o) => call('POST', '/api/payments/razorpay/create-order', { orderId: o.id }, key(o));
  const verify = (o, p, h = key(o)) => call('POST', '/api/payments/razorpay/verify', { orderId: o.id, razorpay_order_id: p.order_id, razorpay_payment_id: p.id, razorpay_signature: hmac(SECRET, `${p.order_id}|${p.id}`) }, h);
  const hook = (event, payment, extra = {}) => {
    const raw = JSON.stringify({ event, payload: { ...(payment ? { payment: { entity: payment } } : {}), ...extra } });
    return fetch(`${BASE}/api/payments/razorpay/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': hmac(HOOK, raw) }, body: raw }).then(async (r) => ({ status: r.status, body: await r.json() }));
  };
  const get = async (o) => (await admin('GET', `/orders/${o.id}`)).body;
  const ledger = async (o) => (await admin('GET', `/payments?orderId=${o.id}`)).body.list;

  await t.test('a real payment for one order cannot mark another order paid', async () => {
    const cheap = await newOrder();
    const target = await newOrder();
    const pay = paid((await start(cheap)).body.razorpayOrderId);
    const r = await verify(target, pay);
    assert.equal(r.status, 400);
    assert.equal((await get(target)).paymentStatus, 'pending');
    // The browser can put any order id in the payment's notes; the webhook must not believe it.
    const pay2 = paid(pay.order_id, { notes: { orderId: target.id } });
    await hook('payment.captured', pay2);
    assert.equal((await get(target)).amountPaid, 0);
    assert.equal((await get(cheap)).paymentStatus, 'paid');
  });

  await t.test('forged signatures are refused', async () => {
    const o = await newOrder();
    const { razorpayOrderId } = (await start(o)).body;
    const r = await call('POST', '/api/payments/razorpay/verify', { orderId: o.id, razorpay_order_id: razorpayOrderId, razorpay_payment_id: 'pay_fake', razorpay_signature: 'a'.repeat(64) }, key(o));
    assert.equal(r.status, 400);
    const bad = await fetch(`${BASE}/api/payments/razorpay/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'b'.repeat(64) }, body: '{}' });
    assert.equal(bad.status, 400);
    assert.equal((await get(o)).paymentStatus, 'pending');
  });

  await t.test('strangers cannot start a payment or read the order through payment endpoints', async () => {
    const o = await newOrder();
    assert.equal((await start({ id: o.id, viewToken: 'wrong' })).status, 403);
    const seen = await call('POST', '/api/payments/phonepe/verify', { orderId: o.id });
    assert.equal(seen.status, 200);
    assert.equal(JSON.stringify(seen.body).includes('asha@example.com'), false);
    assert.equal(JSON.stringify(seen.body).includes(o.viewToken), false);
    const pay = paid((await start(o)).body.razorpayOrderId);
    const v = await verify(o, pay, {});
    assert.equal(v.status, 200);
    assert.equal('address' in v.body.order, false);
    assert.equal((await get(o)).paymentStatus, 'paid');
  });

  await t.test('many clicks reuse one gateway order; browser, webhook and sweep together book it once', async () => {
    const o = await newOrder();
    const ids = new Set((await Promise.all([start(o), start(o), start(o), start(o)])).map((r) => r.body.razorpayOrderId));
    assert.equal(ids.size, 1);
    const pay = paid([...ids][0], { status: 'authorized' });
    await verify(o, pay);
    assert.equal(payments.get(pay.id).status, 'captured', 'authorised money was captured');
    await Promise.all([verify(o, pay), verify(o, pay), hook('payment.captured', { ...pay, status: 'captured' }), hook('order.paid', { ...pay, status: 'captured' }), admin('POST', `/orders/${o.id}/reconcile`)]);
    const now = await get(o);
    assert.equal(now.amountPaid, now.total);
    assert.equal(now.status, 'confirmed');
    assert.equal((await ledger(o)).filter((p) => p.status === 'success').length, 1);
    assert.match((await start(o)).body.error, /already paid/);
  });

  await t.test('a payment we never heard about is found before charging again', async () => {
    const o = await newOrder();
    paid((await start(o)).body.razorpayOrderId);
    assert.match((await start(o)).body.error, /already paid/);
    assert.equal((await get(o)).paymentStatus, 'paid');
  });

  await t.test('if Razorpay is down, verify waits instead of failing or trusting blindly', async () => {
    const o = await newOrder();
    const pay = paid((await start(o)).body.razorpayOrderId);
    down = true;
    const r = await verify(o, pay);
    down = false;
    assert.equal(r.body.pending, true);
    assert.equal((await get(o)).amountPaid, 0);
    await admin('POST', `/orders/${o.id}/reconcile`);
    assert.equal((await get(o)).paymentStatus, 'paid');
  });

  await t.test('refunds: double click, lost answer, refusal and late failure', async () => {
    const o = await newOrder();
    await verify(o, paid((await start(o)).body.razorpayOrderId));
    const amount = 10;
    const twice = await Promise.all([1, 2].map(() => admin('POST', `/orders/${o.id}/refund`, { amount, via: 'razorpay', requestId: 'same-form' })));
    assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409]);
    assert.equal(refunds.length, 1);
    assert.match(refunds[0].key, /^koncept-.{10,}/);
    await hook('refund.processed', null, { refund: { entity: refunds[0] } });
    assert.equal((await get(o)).amountRefunded, amount);

    refundMode = 'lost';
    const lost = await admin('POST', `/orders/${o.id}/refund`, { amount, via: 'razorpay' });
    refundMode = 'ok';
    assert.equal(lost.body.refundStatus, 'pending');
    assert.equal(refunds.length, 2, 'not sent a second time');
    assert.equal(lost.body.refundPending, amount);
    const max = await admin('POST', `/orders/${o.id}/refund`, { amount: lost.body.total - amount, method: 'upi' });
    assert.equal(max.status, 400, 'money already on its way cannot be refunded again');
    await admin('POST', `/orders/${o.id}/reconcile`);
    assert.equal((await get(o)).amountRefunded, amount * 2);

    refundMode = 'refuse';
    assert.equal((await admin('POST', `/orders/${o.id}/refund`, { amount, via: 'razorpay' })).status, 400);
    refundMode = 'ok';
    assert.equal((await get(o)).amountRefunded, amount * 2);
    await hook('refund.failed', null, { refund: { entity: { ...refunds[1], status: 'failed' } } });
    assert.equal((await get(o)).amountRefunded, amount);
  });

  await t.test('staff cannot record the same money twice', async () => {
    const o = await newOrder();
    const r = await Promise.all([1, 2].map(() => admin('POST', `/orders/${o.id}/payments`, { amount: o.total, method: 'upi', ref: 'UTR123' })));
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 400]);
    const o2 = await newOrder();
    assert.match((await admin('POST', `/orders/${o2.id}/payments`, { amount: 5, ref: 'utr123' })).body.error, /already recorded/);
  });

  await t.test('paying twice through different gateway orders is flagged for refund', async () => {
    const o = await newOrder();
    const first = (await start(o)).body.razorpayOrderId;
    await admin('POST', `/orders/${o.id}/payments`, { amount: o.total, method: 'cash' });
    await hook('payment.captured', paid(first));
    const now = await get(o);
    assert.equal(now.overpaid, now.total);
    assert.ok((await admin('GET', '/payments')).body.refundsDue.some((x) => x.id === o.id));
    await admin('POST', `/orders/${o.id}/refund`, { amount: now.total, via: 'razorpay' });
    const after = await get(o);
    assert.equal(after.paymentStatus, 'paid');
    assert.equal(after.overpaid, 0);
  });

  await t.test('coupon orders succeed, and a one-use coupon works once', async () => {
    const r = await Promise.all([1, 2].map(() => call('POST', '/api/orders', orderBody({ couponCode: 'ONCE10' }))));
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 400], JSON.stringify(r.map((x) => x.body.error)));
  });

  await t.test('typing someone else’s email does not open their orders', async () => {
    const victim = await newOrder({ address: { ...orderBody().address, email: 'victim@example.com' } });
    const r = await call('POST', '/api/orders', orderBody({ verifyLater: true, address: { ...orderBody().address, email: 'victim@example.com' } }));
    assert.equal(r.status, 200);
    const mine = await call('GET', '/api/orders/mine', undefined, { Authorization: `Bearer ${r.body.token}` });
    assert.deepEqual(mine.body.map((o) => o.id), [r.body.order.id]);
    assert.equal((await call('GET', `/api/orders/${victim.id}`, undefined, { Authorization: `Bearer ${r.body.token}` })).status, 403);
  });
});
