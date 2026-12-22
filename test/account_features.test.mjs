// Wallet, wishlists, mobile OTP and photo fields against the real server. Resets the database: local databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5079;
const BASE = `http://127.0.0.1:${PORT}`;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const skip = LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('Account features', { skip }, async (t) => {
  // Stands in for Google's key list and for PhonePe.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const pays = new Map();
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, d) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
      if (req.url === '/certs') return send(200, { k1: publicKey });
      if (req.url === '/v1/oauth/token') return send(200, { access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600 });
      if (req.url === '/checkout/v2/pay') { const b = JSON.parse(raw); pays.set(b.merchantOrderId, { state: 'PENDING', amount: b.amount, paymentDetails: [] }); return send(200, { redirectUrl: `https://pay.example/${b.merchantOrderId}` }); }
      const m = req.url.match(/^\/checkout\/v2\/order\/(.+)\/status/);
      return m && pays.has(m[1]) ? send(200, pays.get(m[1])) : send(404, {});
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;

  const { loadDb, resetWithSeed, insert, close, uid, col } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  await loadDb();
  await resetWithSeed(buildSeed());
  insert('admins', { name: 'owner', email: 'owner@af.test', role: 'owner', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  insert('admins', { name: 'sales', email: 'sales@af.test', role: 'sales', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  const base = { categoryId: col('categories')[0].id, active: true, images: [], options: [], sizes: [], tiers: [{ min: 1, price: 200 }], blankTiers: [], resellerTiers: [], gstRate: 0, short: '', description: '' };
  const plain = insert('products', { ...base, id: uid(), name: 'Plain mug', slug: 'af-mug', customFields: [{ key: 'gift', label: 'Gift wrap', type: 'select', required: true, options: ['No', 'Yes'], prices: { Yes: 50 }, default: 'No' }] });
  const photo = insert('products', { ...base, id: uid(), name: 'Photo frame', slug: 'af-frame', customFields: [{ key: 'pics', label: 'Upload 2 Photos', type: 'file', required: true, count: 2 }] });
  await close();
  await closeRedis();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: DIR, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'af-test', STORE_URL: 'https://shop.example', REDIS_PREFIX: `kp:af:${Date.now()}:`, PHONEPE_API_BASE: mockUrl, PHONEPE_CLIENT_ID: 'x', PHONEPE_CLIENT_SECRET: 'y', FIREBASE_CERTS_URL: `${mockUrl}/certs` },
  });
  t.after(async () => { proc.kill('SIGKILL'); mock.closeAllConnections(); mock.close(); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }

  const call = async (method, url, body, token, headers = {}) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const login = async (email) => (await call('POST', '/api/admin/login', { email, password: 'Passw0rd!' })).body.token;
  const owner = await login('owner@af.test');
  const sales = await login('sales@af.test');
  const admin = (method, url, body, who = owner) => call(method, `/api/admin${url}`, body, who);
  const join = async (email) => (await call('POST', '/api/auth/register', { name: 'Asha Rao', email, password: 'secret12' })).body;
  const me = await join('asha@af.test');
  const other = await join('ravi@af.test');
  const address = { name: 'Asha Rao', phone: '9811111111', email: 'asha@af.test', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' };

  await t.test('an order opens an account with email and password, without any email check', async () => {
    const at = { ...address, email: 'fresh@af.test' };
    const items = [{ productId: plain.id, qty: 1, custom: { gift: 'Yes' } }];
    const place = (extra, key) => call('POST', '/api/orders', { items, address: at, paymentMethod: 'cod', createAccount: true, checkoutPassword: 'first-pass', ...extra }, null, key ? { 'Idempotency-Key': key } : {});
    assert.equal((await place({ checkoutPassword: '123' })).status, 400);
    // A refused order leaves no account behind.
    assert.equal((await place({ address: { ...at, pincode: '12' } })).status, 400);
    assert.equal((await call('POST', '/api/auth/login', { email: at.email, password: 'first-pass' })).status, 401);

    const [one, two] = await Promise.all([place({}, 'acct-key-1'), place({}, 'acct-key-1')]);
    const ok = [one, two].filter((r) => r.status === 200);
    assert.ok(ok.length >= 1, JSON.stringify([one.body, two.body]));
    const again = await place({}, 'acct-key-1');
    assert.equal(again.status, 200);
    assert.equal(new Set([...ok, again].map((r) => r.body.order.id)).size, 1);
    assert.ok(again.body.token);
    assert.equal(again.body.order.items[0].unit, 250);
    assert.equal((await call('GET', '/api/orders/mine', null, again.body.token)).body.length, 1);
    assert.equal((await call('POST', '/api/auth/login', { email: at.email, password: 'first-pass' })).status, 200);

    // A stranger who types this email gets neither a login nor the old orders, with any password.
    for (const checkoutPassword of ['first-pass', 'guess-123']) {
      const r = await place({ checkoutPassword }, `stranger-${checkoutPassword}`);
      assert.equal(r.status, 409); assert.equal(r.body.accountExists, true); assert.equal(r.body.token, undefined);
    }
    const guest = await place({ createAccount: undefined, asGuest: true, checkoutPassword: undefined });
    assert.equal(guest.status, 200); assert.equal(guest.body.token, undefined); assert.equal(guest.body.order.userId, null);
  });

  await t.test('forgotten password: the emailed code works once and logs old devices out', async () => {
    const old = (await call('POST', '/api/auth/login', { email: 'fresh@af.test', password: 'first-pass' })).body.token;
    const code = (await call('POST', '/api/auth/forgot', { email: 'fresh@af.test' })).body.testOtp;
    assert.equal((await call('POST', '/api/auth/reset', { email: 'fresh@af.test', otp: code === '111111' ? '222222' : '111111', password: 'second-pass' })).status, 400);
    assert.equal((await call('POST', '/api/auth/reset', { email: 'fresh@af.test', otp: code, password: 'second-pass' })).status, 200);
    assert.equal((await call('POST', '/api/auth/reset', { email: 'fresh@af.test', otp: code, password: 'third-pass' })).status, 400);
    assert.equal((await call('GET', '/api/auth/me', null, old)).status, 401);
    assert.equal((await call('POST', '/api/auth/login', { email: 'fresh@af.test', password: 'second-pass' })).status, 200);
  });

  await t.test('a cart with a name still missing is priced for checkout but can never be ordered', async () => {
    const made = (await admin('POST', '/products', { name: 'Named wallet', categoryId: plain.categoryId, active: true, tiers: [{ min: 1, price: 300 }], customFields: [{ key: 'nm', label: 'Name', type: 'text', required: true }, { key: 'charm', label: 'Charm', type: 'select', required: true, options: 'A, B | 20' }] })).body;
    const id = (made.product || made).id;
    const items = [{ productId: plain.id, qty: 1, custom: { gift: 'No' } }, { productId: id, qty: 1 }];
    const quote = (extra, list = items) => call('POST', '/api/orders/quote', { items: list, paymentMethod: 'phonepe', ...extra });
    assert.equal((await quote({})).status, 400);
    const q = (await quote({ listMissing: true })).body;
    assert.deepEqual(q.missing.map((m) => [m.line, m.field.key]), [[1, 'nm'], [1, 'charm']]);
    assert.ok(q.payment.phonepe); assert.ok(q.totals.total > 0);
    const full = [items[0], { ...items[1], custom: { nm: 'Asha', charm: 'B' } }];
    const done = (await quote({ listMissing: true }, full)).body;
    assert.equal(done.missing, undefined); assert.equal(done.lines[1].unit, 320);
    const order = (list) => call('POST', '/api/orders', { items: list, address, paymentMethod: 'cod', listMissing: true }, me.token);
    assert.equal((await order(items)).status, 400);
    assert.equal((await order(full)).status, 200);
  });

  await t.test('website forms reach the admin as enquiries', async () => {
    assert.equal((await call('POST', '/api/contact', { kind: 'order', name: 'Neha', phone: '9811111122', email: 'neha@af.test', orderNumber: 'kp-123456', message: 'Where is it?' })).status, 200);
    assert.equal((await call('POST', '/api/contact', { kind: 'contact', name: 'Bot', email: 'bot@af.test', message: 'x', website: 'spam' })).status, 200);
    const list = (await admin('GET', '/leads')).body.filter((l) => l.enquiry);
    assert.equal(list.length, 1); assert.equal(list[0].source, 'Order help'); assert.match(list[0].message, /KP-123456/);
    assert.equal((await admin('GET', '/stats')).body.newEnquiries, 1);
  });

  await t.test('payment history keeps every step', async () => {
    const o = (await call('POST', '/api/orders', { items: [{ productId: plain.id, qty: 1, custom: { gift: 'No' } }], address, paymentMethod: 'phonepe' }, me.token)).body.order;
    assert.ok((await call('POST', '/api/payments/phonepe/initiate', { orderId: o.id }, me.token)).body.url);
    const [txn, pay] = [...pays].at(-1);
    Object.assign(pay, { state: 'COMPLETED', orderId: 'OMO1', paymentDetails: [{ transactionId: 'T1', paymentMode: 'UPI_INTENT', state: 'COMPLETED', amount: pay.amount, rail: { utr: '998877' } }] });
    await Promise.all([1, 2, 3].map(() => call('POST', '/api/payments/phonepe/verify', { orderId: o.id }, me.token)));
    const logs = (await admin('GET', `/payments/logs?orderId=${o.id}`)).body;
    assert.deepEqual(logs.map((x) => `${x.event}:${x.from}>${x.status}`), ['created:>initiated', 'status:initiated>success']);
    assert.equal(logs[1].gatewayOrderId, txn); assert.equal(logs[1].gatewayPaymentId, 'T1'); assert.equal(logs[1].raw.tries[0].utr, '998877');
    assert.equal((await call('GET', `/api/admin/payments/logs?orderId=${o.id}`, null, me.token)).status, 401);
  });
  const item = (qty = 1, p = plain, custom) => ({ productId: p.id, qty, selections: {}, artwork: { type: 'later' }, ...(custom ? { custom } : {}) });
  const order = (extra = {}, token = me.token) => call('POST', '/api/orders', { items: [item()], address, paymentMethod: 'phonepe', useWallet: true, ...extra }, token);
  const balance = async (token = me.token) => (await call('GET', '/api/account/wallet', null, token)).body.balance;
  const credit = (amount, who = owner, reason = 'Goodwill') => admin('POST', `/customers/${me.user.id}/wallet`, { amount, reason }, who);
  const full = async (o) => (await admin('GET', `/orders/${o.id}`)).body;

  await t.test('only a manager moves wallet money, with a reason, never below zero', async () => {
    assert.equal((await call('GET', '/api/account/wallet')).status, 401);
    assert.equal((await credit(100, sales)).status, 403);
    assert.equal((await credit(100, owner, '')).status, 400);
    assert.equal((await credit(-5)).status, 400);
    assert.equal((await credit(100)).status, 200);
    assert.equal(await balance(), 100);
    assert.equal(await balance(other.token), 0);
  });

  await t.test('the wallet pays a part, PhonePe the rest, and a cancelled order gives it back once', async () => {
    const quote = (await call('POST', '/api/orders/quote', { items: [item()], paymentMethod: 'phonepe', state: 'Maharashtra', useWallet: true }, me.token)).body;
    const r = await order();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const o = r.body.order;
    assert.equal(quote.wallet.used, 100);
    assert.equal(o.paymentStatus, 'pending');
    assert.equal(o.amountDue, Math.round((o.total - 100) * 100) / 100);
    assert.equal(await balance(), 0);
    const pay = await call('POST', '/api/payments/phonepe/initiate', { orderId: o.id }, me.token);
    assert.equal(pays.get(pay.body.url.split('/').pop()).amount, Math.round(o.amountDue * 100));
    const cancels = await Promise.all([1, 2].map(() => call('POST', `/api/orders/${o.id}/cancel`, {}, me.token)));
    assert.ok(cancels.some((c) => c.status === 200));
    assert.equal(await balance(), 100);
    const after = await full(o);
    assert.equal(after.refundDue || false, false);
    assert.equal(after.status, 'cancelled');
  });

  await t.test('two orders at the same moment cannot spend the same money', async () => {
    const both = await Promise.all([order({ idempotencyKey: 'race-aaaa-1' }), order({ idempotencyKey: 'race-bbbb-2', items: [item(2)] })]);
    assert.ok(both.every((x) => x.status === 200), JSON.stringify(both.map((x) => x.body.error)));
    assert.equal(both.reduce((a, x) => a + (x.body.order.walletUsed || 0), 0), 100);
    assert.equal(await balance(), 0);
    for (const x of both) await call('POST', `/api/orders/${x.body.order.id}/cancel`, {}, me.token);
    assert.equal(await balance(), 100);
  });

  await t.test('a full wallet pays the whole order; a repeat of the request does not pay again', async () => {
    await credit(5000);
    const before = await balance();
    const a = await order({ idempotencyKey: 'full-order-1' });
    const b = await order({ idempotencyKey: 'full-order-1' });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.order.id, b.body.order.id);
    assert.equal(a.body.order.paymentMethod, 'wallet');
    assert.equal(a.body.order.paymentStatus, 'paid');
    assert.equal(a.body.order.status, 'confirmed');
    assert.equal(a.body.order.paidStepsDue, undefined);
    assert.equal(await balance(), Math.round((before - a.body.order.total) * 100) / 100);
    const refund = await admin('POST', `/orders/${a.body.order.id}/refund`, { amount: 50, via: 'wallet', reason: 'Late' });
    assert.equal(refund.status, 200, JSON.stringify(refund.body));
    assert.equal((await full(a.body.order)).amountRefunded, 50);
    assert.equal((await admin('PATCH', `/orders/${a.body.order.id}`, { status: 'cancelled' })).status, 200);
    assert.equal(await balance(), before);
    assert.equal((await order({ paymentMethod: 'wallet', useWallet: false })).body.order?.paymentMethod === 'wallet', false);
  });

  await t.test('a guest cannot use a wallet', async () => {
    const r = await order({ verifyLater: true, address: { ...address, email: 'guest@af.test' } }, null);
    assert.equal(r.body.order.walletUsed, undefined);
  });

  await t.test('photo fields need files from our upload service; pre-selected choices are filled in', async () => {
    const buy = (custom) => order({ useWallet: false, items: [item(1, photo, custom)] });
    assert.match((await buy()).body.error, /upload/i);
    assert.match((await buy({ pics: 'https://evil.example/x.png javascript:alert(1) /uploads/../.env' })).body.error, /upload/i);
    const ok = await buy({ pics: '/uploads/a.jpg https://res.cloudinary.com/demo/image/upload/v1/b.png /uploads/c.jpg' });
    assert.deepEqual(ok.body.order.items[0].custom.pics.files, ['/uploads/a.jpg', 'https://res.cloudinary.com/demo/image/upload/v1/b.png']);
    const mug = await order({ useWallet: false });
    assert.equal(mug.body.order.items[0].custom.gift.value, 'No');
    const wrapped = await order({ useWallet: false, items: [item(1, plain, { gift: 'Yes' })] });
    assert.equal(wrapped.body.order.items[0].unit, 250);
    const cards = (await call('GET', '/api/products?view=card')).body;
    assert.equal(cards.find((p) => p.id === photo.id).needsOptions, true);
    assert.equal(cards.find((p) => p.id === plain.id).needsOptions, undefined);
  });

  await t.test('billing address is optional but must be complete', async () => {
    const billing = { name: 'Rao Traders', line1: 'Shop 2', city: 'Jaipur', state: 'Rajasthan', pincode: '302001' };
    assert.equal((await order({ useWallet: false, billing: { ...billing, city: '' } })).status, 400);
    const o = (await order({ useWallet: false, billing })).body.order;
    assert.equal(o.billingAddress.city, 'Jaipur');
    assert.equal(o.address.city, 'Pune');
    const pdf = await fetch(`${BASE}/api/orders/${o.id}/invoice.pdf?k=${o.viewToken}`);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  });

  await t.test('wishlists: create, move, share, stop sharing; strangers see nothing', async () => {
    const w = (method, url, body, token = me.token) => call(method, `/api/account/wishlists${url}`, body, token);
    await call('POST', `/api/auth/wishlist/${plain.id}`, {}, me.token);
    const made = (await w('POST', '', { name: 'Birthday' })).body.lists;
    const list = made.find((l) => l.name === 'Birthday');
    const moved = (await w('POST', `/${list.id}/items`, { items: [plain.id], from: 'main' })).body.lists;
    assert.deepEqual(moved.map((l) => l.items), [[], [plain.id]]);
    assert.equal((await w('PATCH', `/${list.id}`, { name: 'x' }, other.token)).status, 404);
    const token = (await w('POST', `/${list.id}/share`, { on: true })).body.lists[1].shareToken;
    const seen = await call('GET', `/api/account/shared-wishlist/${token}`);
    assert.deepEqual(seen.body, { name: 'Birthday', by: 'Asha', items: [plain.id] });
    await w('POST', `/${list.id}/share`, { on: false });
    assert.equal((await call('GET', `/api/account/shared-wishlist/${token}`)).status, 404);
    assert.equal((await w('DELETE', '/main')).status, 400);
    assert.equal((await w('DELETE', `/${list.id}`)).body.lists.length, 1);
  });

  await t.test('mobile OTP: off until set up, then only Google-signed proof of the number works', async () => {
    const now = Math.floor(Date.now() / 1000);
    const proof = (phone, claims = {}, key = privateKey) => jwt.sign({ sub: `u${phone}`, auth_time: now, phone_number: phone, firebase: { sign_in_provider: 'phone' }, aud: 'shop-1', iss: 'https://securetoken.google.com/shop-1', iat: now, exp: now + 3600, ...claims }, key, { algorithm: 'RS256', keyid: 'k1' });
    const go = (idToken, extra = {}) => call('POST', '/api/account/phone-otp/login', { idToken, ...extra });
    assert.equal((await go(proof('+919800000001'))).status, 501);
    assert.equal((await admin('PUT', '/settings', { firebaseWebConfig: 'hello' })).status, 400);
    await admin('PUT', '/settings', { firebaseWebConfig: 'const firebaseConfig = {\n  apiKey: "AIza-x_1",\n  projectId: "shop-1",\n  appId: "1:2:web:3"\n};' });
    const cfg = (await call('GET', '/api/account/phone-otp/config')).body;
    assert.deepEqual(cfg, { enabled: true, config: { apiKey: 'AIza-x_1', authDomain: 'shop-1.firebaseapp.com', projectId: 'shop-1', appId: '1:2:web:3' } });

    const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    for (const bad of [
      proof('+919800000001', {}, stranger.privateKey), proof('+919800000001', { aud: 'other' }), proof('+919800000001', { iss: 'https://evil' }),
      proof('+919800000001', { exp: now - 10 }), proof('+919800000001', { auth_time: now - 7200 }), proof('+919800000001', { firebase: { sign_in_provider: 'password' } }),
      jwt.sign({ phone_number: '+919800000001' }, publicKey.slice(30, 90), { algorithm: 'HS256', keyid: 'k1' }), 'junk', '',
    ]) assert.equal((await go(bad)).status, 400);

    // A number somebody typed in a profile does not open that account.
    await call('PUT', '/api/auth/me', { phone: '9800000001' }, other.token);
    const first = await go(proof('+919800000001'));
    assert.equal(first.body.needsProfile, true);
    assert.equal(first.body.token, undefined);
    assert.equal((await go(proof('+919800000001'), { name: 'X', email: 'ravi@af.test' })).status, 409);
    assert.equal((await call('POST', '/api/account/phone-otp/confirm', { idToken: proof('+919800000001') }, other.token)).body.user.phoneVerified, '+919800000001');
    assert.equal((await go(proof('+919800000001'))).body.user.id, other.user.id);
    assert.equal((await call('POST', '/api/account/phone-otp/confirm', { idToken: proof('+919800000001') }, me.token)).status, 409);
    // Changing the number in the profile takes the OTP login away again.
    assert.equal((await call('PUT', '/api/auth/me', { phone: '9800000009' }, other.token)).body.user.phoneVerified, '');

    // Someone makes an account with a mobile number and another person's email.
    const taken = (await go(proof('+919800000005'), { name: 'Mallory', email: 'victim@af.test' })).body;
    assert.ok(taken.token);
    const { emailProven } = await import('../lib/auth.js');
    const patch = emailProven({ id: 'a', emailVerified: false, phoneVerified: '+919800000005' }, { headers: {} });
    assert.equal(patch.phoneVerified, '');
    assert.ok(patch.loginEpoch);
    assert.deepEqual(emailProven({ id: 'a', emailVerified: true, phoneVerified: '+91' }, { headers: {} }), { emailVerified: true });
  });

  await t.test('dropshipping requests reach the leads', async () => {
    assert.equal((await call('POST', '/api/contact', { kind: 'dropshipping', name: 'Neha', email: 'n@af.test', phone: '9800000002', city: 'Delhi', instagram: 'instagram.com/neha' })).status, 200);
    const lead = (await admin('GET', '/leads')).body.find((l) => l.name === 'Neha');
    assert.match(lead.message, /instagram\.com\/neha/);
    assert.equal(lead.source, 'Dropshipping request');
  });
});

test('konceptkart options are added without touching what the admin set', async () => {
  const { migrateState } = await import('../lib/db.js');
  const fs = await import('node:fs');
  const src = JSON.parse(fs.readFileSync(path.join(DIR, 'data/konceptkartFields.json'), 'utf8'));
  const slug = Object.keys(src).find((s) => src[s].fields?.some((f) => f.type === 'file') && src[s].fields.some((f) => /gift wrap/i.test(f.label)));
  const state = { settings: {}, products: [{ id: 'kk-t', slug, source: 'konceptkart', customFields: [{ key: 'g', label: 'add a gift wrap to see them smile?', type: 'select', options: ['No', 'Yes'], prices: { Yes: 99 }, required: true, default: 'No' }] }, { id: 'mine', slug: 'own', customFields: [] }] };
  migrateState(state);
  const p = state.products.find((x) => x.id === 'kk-t');
  assert.equal(p.customFields.at(-1).prices.Yes, 99);
  assert.ok(p.customFields.some((f) => f.type === 'file' && f.count >= 1));
  assert.equal(new Set(p.customFields.map((f) => f.key)).size, p.customFields.length);
  assert.equal(state.settings.catalogues.length, 9);
  assert.deepEqual(state.products.find((x) => x.id === 'mine').customFields, []);
  const kk = state.products.filter((x) => x.source === 'konceptkart');
  assert.ok(kk.every((x) => (x.customFields || []).length <= 20), 'the admin form keeps 20 fields');
});
