// Runs the real server against a mock PhonePe v2. Resets the database, so local/throwaway databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5077;
const BASE = `http://127.0.0.1:${PORT}`;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const skip = LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('PhonePe v2: pay once, trust only PhonePe, refund once', { skip }, async (t) => {
  const orders = new Map();
  const refunds = new Map();
  let logins = 0;
  let expired = '';
  let refundMode = 'ok';
  let down = false;
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const url = req.url.split('?')[0];
      if (url === '/v1/oauth/token') {
        const f = new URLSearchParams(raw);
        if (f.get('client_secret') !== 'good-secret' || f.get('grant_type') !== 'client_credentials') return send(401, { code: 'UNAUTHORIZED' });
        logins += 1;
        return send(200, { access_token: `tok${logins}`, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'O-Bearer' });
      }
      if (down) return send(503, {});
      const auth = req.headers.authorization || '';
      if (!/^O-Bearer tok\d+$/.test(auth) || auth === `O-Bearer ${expired}`) return send(401, { code: 'AUTHORIZATION_FAILED' });
      const body = raw ? JSON.parse(raw) : {};
      if (url === '/checkout/v2/pay') {
        const old = orders.get(body.merchantOrderId);
        if (old?.paymentDetails.length) return send(400, { code: 'BAD_REQUEST', message: 'Please check the inputs you have provided.' });
        orders.set(body.merchantOrderId, { orderId: `OMO${orders.size}`, state: 'PENDING', amount: body.amount, paymentDetails: [], sent: body });
        return send(200, { orderId: 'x', state: 'PENDING', redirectUrl: `https://pay.example/${body.merchantOrderId}` });
      }
      let m = url.match(/^\/checkout\/v2\/order\/(.+)\/status$/);
      if (m) return orders.has(m[1]) ? send(200, orders.get(m[1])) : send(400, { code: 'INVALID_MERCHANT_ORDER_ID' });
      if (url === '/payments/v2/refund') {
        if (refundMode === 'refuse') return send(400, { code: 'BAD_REQUEST', message: 'Refund not allowed' });
        if (refundMode !== 'never') refunds.set(body.merchantRefundId, { state: 'PENDING', ...body });
        return refundMode === 'ok' ? send(200, { refundId: 'OMR1', state: 'PENDING', amount: body.amount }) : send(502, {});
      }
      m = url.match(/^\/payments\/v2\/refund\/(.+)\/status$/);
      if (m) return refunds.has(m[1]) ? send(200, refunds.get(m[1])) : send(400, { code: 'REFUND_NOT_FOUND' });
      return send(404, {});
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));

  const { loadDb, resetWithSeed, insert, close } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  const sql = new pg.Client({ connectionString: DB_URL });
  await sql.connect();
  await loadDb();
  await resetWithSeed(buildSeed());
  insert('admins', { name: 'owner', email: 'owner@pp.test', role: 'owner', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  await close();
  await closeRedis();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: DIR, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'pp-test', STORE_URL: 'https://shop.example', REDIS_PREFIX: `kp:pp:${Date.now()}:`, PHONEPE_API_BASE: `http://127.0.0.1:${mock.address().port}`, RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'y' },
  });
  t.after(async () => { await sql.end(); proc.kill('SIGKILL'); mock.closeAllConnections(); mock.close(); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }

  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const { token } = (await call('POST', '/api/admin/login', { email: 'owner@pp.test', password: 'Passw0rd!' })).body;
  const admin = (method, url, body) => call(method, `/api/admin${url}`, body, { Authorization: `Bearer ${token}` });
  const product = (await admin('GET', '/products')).body.find((p) => p.active && !p.trackStock && p.tiers?.length && !(p.customFields || []).some((f) => f.required && !f.default));
  const newOrder = async () => {
    const r = await call('POST', '/api/orders', {
      paymentMethod: 'phonepe', items: [{ productId: product.id, qty: product.tiers[0].min, selections: {}, artwork: { type: 'later' } }],
      address: { name: 'Asha Rao', phone: `98${Math.floor(1e7 + Math.random() * 8e7)}`, email: 'asha@example.com', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.order;
  };
  const key = (o) => ({ 'x-order-key': o.viewToken });
  const start = (o, h = key(o)) => call('POST', '/api/payments/phonepe/initiate', { orderId: o.id }, h);
  const check = (o) => call('POST', '/api/payments/phonepe/verify', { orderId: o.id }, key(o));
  const txnOf = (r) => r.body.url.split('/').pop();
  const finish = (txn, state, extra = {}) => Object.assign(orders.get(txn), { state, paymentDetails: [{ state, transactionId: `OM-${txn}`, paymentMode: 'UPI_QR' }] }, extra);
  const hash = (u, p) => crypto.createHash('sha256').update(`${u}:${p}`).digest('hex');
  const hook = (payload, auth = hash('hookuser', 'hookpass1')) => call('POST', '/api/payments/phonepe/callback', { event: 'checkout.order.completed', payload }, { Authorization: auth });
  const get = async (o) => (await admin('GET', `/orders/${o.id}`)).body;
  const ledger = async (o) => (await admin('GET', `/payments?orderId=${o.id}`)).body.list;

  await t.test('keys are tested, stay secret, and PhonePe is the only gateway offered', async () => {
    assert.equal((await call('GET', '/api/payments/config')).body.phonepe, false);
    assert.equal((await admin('POST', '/phonepe/test')).status, 400);
    const saved = await admin('PUT', '/settings', { phonepeClientId: 'SU1', phonepeClientSecret: 'bad-secret', phonepeClientVersion: '1', phonepeWebhookUser: 'hookuser', phonepeWebhookPassword: 'hookpass1' });
    assert.equal(/bad-secret|hookpass1/.test(JSON.stringify(saved.body)), false);
    const wrong = await admin('POST', '/phonepe/test');
    assert.equal(wrong.status, 502);
    assert.match(wrong.body.error, /did not accept/);
    await admin('PUT', '/settings', { phonepeClientSecret: 'good-secret' });
    assert.equal((await admin('POST', '/phonepe/test')).body.ok, true);
    const cfg = (await call('GET', '/api/payments/config')).body;
    assert.deepEqual([cfg.phonepe, cfg.razorpay], [true, false]);
    for (const url of ['/api/settings', '/api/payments/config']) assert.equal(/good-secret|hookpass1|SU1/.test(JSON.stringify((await call('GET', url)).body)), false);
    const o = await newOrder();
    assert.equal((await call('POST', '/api/payments/razorpay/create-order', { orderId: o.id }, key(o))).status, 501);
  });

  await t.test('the server decides the amount; strangers cannot start a payment', async () => {
    const o = await newOrder();
    assert.equal((await start(o, {})).status, 403);
    const r = await call('POST', '/api/payments/phonepe/initiate', { orderId: o.id, amount: 1 }, key(o));
    const { sent } = orders.get(txnOf(r));
    assert.equal(sent.amount, Math.round(o.total * 100));
    assert.equal(sent.paymentFlow.merchantUrls.redirectUrl.startsWith(`https://shop.example/order/${o.id}?txn=`), true);
  });

  await t.test('many clicks share one pay page, and a started payment blocks a second one', async () => {
    const o = await newOrder();
    const all = await Promise.all([start(o), start(o), start(o)]);
    const txns = new Set(all.map(txnOf));
    assert.equal(txns.size, 1);
    const [txn] = txns;
    orders.get(txn).paymentDetails = [{ state: 'PENDING' }];
    const again = await start(o);
    assert.equal(again.status, 409);
    assert.match(again.body.error, /still being confirmed/);
    finish(txn, 'FAILED');
    const retry = await start(o);
    assert.equal(retry.status, 200);
    assert.notEqual(txnOf(retry), txn, 'a failed payment can be tried again');
    finish(txnOf(retry), 'COMPLETED');
    assert.equal((await start(o)).status, 400, 'already paid');
    assert.equal((await get(o)).paymentStatus, 'paid');
  });

  await t.test('a webhook is only believed after PhonePe confirms it', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    const payload = { merchantOrderId: txn, state: 'COMPLETED', amount: Math.round(o.total * 100) };
    assert.equal((await hook(payload, 'wrong')).status, 401);
    assert.equal((await hook(payload, hash('hookuser', 'nope'))).status, 401);
    assert.equal((await hook(payload)).status, 200);
    assert.equal((await get(o)).paymentStatus, 'pending', 'PhonePe still says pending');
    finish(txn, 'COMPLETED');
    await Promise.all([hook(payload), hook(payload), check(o)]);
    const now = await get(o);
    assert.equal(now.paymentStatus, 'paid');
    assert.equal(now.amountPaid, o.total);
    assert.equal((await ledger(o)).filter((p) => p.status === 'success').length, 1);
  });

  await t.test('a different amount is held for review, not marked paid', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    finish(txn, 'COMPLETED', { amount: 100 });
    await check(o);
    assert.equal((await get(o)).paymentStatus === 'paid', false);
    assert.equal((await ledger(o))[0].status, 'review');
  });

  await t.test('an expired login token is renewed; an outage changes nothing', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    expired = `tok${logins}`;
    finish(txn, 'COMPLETED');
    down = true;
    await check(o);
    assert.equal((await get(o)).paymentStatus, 'pending');
    down = false;
    await check(o);
    assert.equal((await get(o)).paymentStatus, 'paid');
  });

  await t.test('refunds go back once, even when the answer is lost', async () => {
    const paidOrder = async () => { const o = await newOrder(); finish(txnOf(await start(o)), 'COMPLETED'); await check(o); return o; };
    const o = await paidOrder();
    const before = refunds.size;
    const body = { amount: 10, via: 'phonepe', reason: 'x', requestId: 'r1' };
    const [a, b] = await Promise.all([admin('POST', `/orders/${o.id}/refund`, body), admin('POST', `/orders/${o.id}/refund`, body)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(refunds.size, before + 1);
    const [id, sent] = [...refunds.entries()].at(-1);
    assert.equal(sent.amount, 1000);
    assert.equal((await get(o)).refundPending, 10);
    refunds.get(id).state = 'COMPLETED';
    await hook({ merchantRefundId: id, state: 'COMPLETED' });
    assert.equal((await get(o)).amountRefunded, 10);

    refundMode = 'lost';
    const lost = await admin('POST', `/orders/${o.id}/refund`, { amount: 20, via: 'phonepe', reason: 'y', requestId: 'r2' });
    assert.equal(lost.body.refundStatus, 'pending');
    assert.equal(refunds.size, before + 2, 'sent once, not retried');
    refundMode = 'refuse';
    assert.equal((await admin('POST', `/orders/${o.id}/refund`, { amount: 5, via: 'phonepe', reason: 'z', requestId: 'r3' })).status, 400);
    assert.equal((await get(o)).refundPending, 20);
  });

  await t.test('leaving the pay page without paying is told apart from a payment on its way', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    assert.equal((await check(o)).body.trying, false, 'nobody tried to pay');
    orders.get(txn).paymentDetails = [{ state: 'PENDING' }];
    assert.equal((await check(o)).body.trying, true, 'the bank is still deciding');
    down = true;
    assert.equal((await check(o)).body.trying, true, 'no answer from PhonePe must never read as "not paid"');
    down = false;
    finish(txn, 'COMPLETED');
    const paid = (await check(o)).body;
    assert.equal(paid.order.paymentStatus, 'paid');
    for (const secret of ['paidStepsDue', 'idempotencyKey', 'idempotencyRequest']) assert.equal(secret in paid.order, false);
  });

  const events = async (o) => (await sql.query('SELECT event_type, payload FROM outbox_events WHERE aggregate_id = $1', [o.id])).rows;
  const count = (list, type) => list.filter((e) => e.event_type === type).length;

  await t.test('the shipment and emails after a payment are queued exactly once', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    finish(txn, 'COMPLETED');
    const payload = { merchantOrderId: txn, state: 'COMPLETED' };
    await Promise.all([hook(payload), check(o), hook(payload), check(o)]);
    const list = await events(o);
    assert.equal(count(list, 'shiprocket_create'), 1);
    assert.equal(list.filter((e) => e.event_type === 'mail' && e.payload.to === 'asha@example.com').length, 1);
  });

  await t.test('if they cannot be stored at that moment, the next check stores them', async () => {
    const o = await newOrder();
    finish(txnOf(await start(o)), 'COMPLETED');
    await sql.query('ALTER TABLE outbox_events RENAME TO outbox_away');
    try {
      assert.equal((await check(o)).body.order.paymentStatus, 'paid', 'the payment itself is still booked');
    } finally { await sql.query('ALTER TABLE outbox_away RENAME TO outbox_events'); }
    assert.equal(count(await events(o), 'shiprocket_create'), 0);
    await check(o);
    await check(o);
    assert.equal(count(await events(o), 'shiprocket_create'), 1);
  });

  await t.test('money for a cancelled order is flagged for refund and nothing is shipped', async () => {
    const o = await newOrder();
    const txn = txnOf(await start(o));
    assert.equal((await admin('PATCH', `/orders/${o.id}`, { status: 'cancelled' })).status, 200);
    finish(txn, 'COMPLETED');
    await check(o);
    const now = await get(o);
    assert.deepEqual([now.status, now.refundDue], ['cancelled', true]);
    const list = await events(o);
    assert.equal(count(list, 'shiprocket_create') + count(list, 'wa_order_confirm'), 0);
    const mail = list.filter((e) => e.event_type === 'mail' && e.payload.to === 'asha@example.com');
    assert.equal(mail.length, 1);
    assert.match(mail[0].payload.text, /already cancelled/);
  });

  await t.test('no pay page opens when the attempt could not be written down', async () => {
    const o = await newOrder();
    const before = orders.size;
    await sql.query('ALTER TABLE payments RENAME TO payments_away');
    let r;
    try { r = await start(o); } finally { await sql.query('ALTER TABLE payments_away RENAME TO payments'); }
    assert.equal(r.status, 503);
    assert.match(r.body.error, /Nothing was charged/);
    assert.equal(orders.size, before, 'PhonePe was not asked');
    assert.equal((await start(o)).status, 200, 'works again afterwards');
  });

  await t.test('the same order sent again gives the first order back', async () => {
    const body = (extra = {}) => ({
      paymentMethod: 'phonepe', idempotencyKey: `same-${Date.now()}`, items: [{ productId: product.id, qty: product.tiers[0].min, selections: {}, artwork: { type: 'later' } }],
      address: { name: 'Asha Rao', phone: '9812345678', email: 'asha@example.com', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' }, ...extra,
    });
    const place = (b) => call('POST', '/api/orders', b);
    const b = body();
    const made = await Promise.all([place(b), place(b), place(b)]);
    assert.equal(new Set(made.map((x) => x.body.order?.id)).size, 1);
    const [{ body: { order: o } }] = made;
    finish(txnOf(await start(o)), 'COMPLETED');
    await check(o);
    assert.equal((await place(b)).body.order.paymentStatus, 'paid', 'the answer shows the order as it is now');
    assert.equal((await place({ ...b, address: { ...b.address, city: 'Mumbai' } })).status, 409, 'one key cannot be used for another order');

    // A refused order is not remembered: the customer fixes it and tries again.
    const c = body({ idempotencyKey: `fix-${Date.now()}`, couponCode: 'NOSUCHCODE' });
    assert.equal((await place(c)).status, 400);
    assert.equal((await place({ ...c, couponCode: undefined })).status, 200);
  });
});
