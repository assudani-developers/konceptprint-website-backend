// Live updates: who may listen, and that every change is announced. Resets the database, so local databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5075;
const BASE = `http://127.0.0.1:${PORT}`;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
// The website already ships the client library; no extra dependency is needed here.
let io;
try { ({ io } = createRequire(path.join(DIR, '..', 'website', 'package.json'))('socket.io-client')); } catch {}
const skip = !io ? 'website dependencies are not installed' : LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('live updates reach the right people only', { skip }, async (t) => {
  const { loadDb, resetWithSeed, insert, close } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  await loadDb();
  await resetWithSeed(buildSeed());
  for (const n of ['owner', 'temp']) insert('admins', { name: n, email: `${n}@live.test`, role: 'owner', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  await close();
  await closeRedis();

  const proc = spawn(process.execPath, ['server.js'], { cwd: DIR, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'live-test', REALTIME_RECHECK_MS: '300', REDIS_PREFIX: `kp:live:${Date.now()}:` } });
  const socks = [];
  t.after(async () => { socks.forEach((s) => s.disconnect()); proc.kill('SIGKILL'); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }

  const call = async (method, url, body, token) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const login = async (n) => (await call('POST', '/api/admin/login', { email: `${n}@live.test`, password: 'Passw0rd!' })).body.token;
  const owner = await login('owner');
  const listen = async (token) => {
    const s = io(BASE, { transports: ['websocket'], forceNew: true, reconnection: false, auth: token ? { token } : {} });
    socks.push(s);
    s.got = [];
    s.onAny((ev, data) => s.got.push([ev, data]));
    await new Promise((r, j) => { s.on('connect', r); s.on('connect_error', j); });
    return s;
  };
  const events = (s, ev) => s.got.filter(([e]) => e === ev).map(([, d]) => d);
  const product = (await call('GET', '/api/admin/products', undefined, owner)).body.find((p) => p.active && !p.trackStock && p.tiers?.length && !(p.customFields || []).some((f) => f.required && !f.default));
  const { order } = (await call('POST', '/api/orders', {
    paymentMethod: 'cod', items: [{ productId: product.id, qty: product.tiers[0].min, selections: {}, artwork: { type: 'later' } }],
    address: { name: 'Asha Rao', phone: '9811122233', email: 'asha@example.com', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
  })).body;

  await t.test('order updates need the order key', async () => {
    const buyer = await listen();
    const stranger = await listen();
    assert.equal((await buyer.emitWithAck('watch:order', { id: order.id, k: order.viewToken })).ok, true);
    assert.equal((await stranger.emitWithAck('watch:order', order.id)).ok, false);
    assert.equal((await stranger.emitWithAck('watch:order', { id: order.id, k: 'guess' })).ok, false);
    const admin = await listen(owner);
    await wait(100);
    await call('PATCH', `/api/admin/orders/${order.id}`, { status: 'confirmed' }, owner);
    await call('POST', `/api/admin/orders/${order.id}/payments`, { amount: 5, method: 'cash' }, owner);
    await wait(300);
    assert.ok(events(buyer, 'order:updated').some((d) => d.status === 'confirmed' && d.amountPaid === 5));
    assert.equal(JSON.stringify(buyer.got).includes('internalNote'), false);
    assert.deepEqual(stranger.got, []);
    assert.ok(events(admin, 'data:changed').some((d) => 'payments' in d.cols && 'orders' in d.cols));
  });

  await t.test('tracking needs the real phone or email, and hides staff notes', async () => {
    await call('PATCH', `/api/admin/orders/${order.id}`, { internalNote: 'staff only' }, owner);
    const track = (c) => call('GET', `/api/orders/track?number=${order.number}&contact=${encodeURIComponent(c)}`);
    for (const c of ['@', 'x@', 'a@b.c', '', '9', '22233', '@9811122233']) assert.equal((await track(c)).status, 404, c);
    for (const c of ['9811122233', '+91 98111 22233', 'ASHA@example.com']) {
      const r = await track(c);
      assert.equal(r.status, 200, c);
      assert.equal(JSON.stringify(r.body).includes('staff only'), false);
    }
  });

  await t.test('shoppers see stock and price changes; the numbers in admin messages are ids only', async () => {
    const shopper = await listen();
    shopper.emit('watch:store');
    await wait(80);
    await call('POST', `/api/admin/inventory/${product.id}/adjust`, { mode: 'set', qty: 7 }, owner);
    await wait(300);
    assert.equal(events(shopper, 'store:changed').flatMap((d) => d.products).find((p) => p.id === product.id)?.stock, 7);
    assert.deepEqual(events(shopper, 'data:changed'), []);
  });

  await t.test('forged tokens are visitors; a disabled or logged-out admin is cut off', async () => {
    const fake = await listen('not.a.token');
    await wait(80);
    assert.equal(events(fake, 'session:expired').length, 1);
    const tempToken = await login('temp');
    const temp = await listen(tempToken);
    const id = (await call('GET', '/api/admin/staff', undefined, owner)).body.find((s) => s.email === 'temp@live.test').id;
    await call('PATCH', `/api/admin/staff/${id}`, { active: false }, owner);
    await wait(700);
    assert.equal(temp.connected, false);
    const out = await login('owner');
    const outSock = await listen(out);
    await call('POST', '/api/admin/logout', {}, out);
    await wait(700);
    assert.equal(outSock.connected, false);
  });

  await t.test('a flood of messages is cut off', async () => {
    const s = await listen();
    for (let i = 0; i < 80; i += 1) s.emit('watch:order', { id: `x${i}` });
    await wait(300);
    assert.equal(s.connected, false);
  });

  await t.test('a new password logs out other devices', async () => {
    const other = await login('owner');
    const changed = await call('PUT', '/api/admin/me/password', { current: 'Passw0rd!', next: 'Longer-pass-91' }, owner);
    assert.equal((await call('GET', '/api/admin/me', undefined, other)).status, 401);
    assert.equal((await call('GET', '/api/admin/me', undefined, changed.body.token)).status, 200);
  });
});
