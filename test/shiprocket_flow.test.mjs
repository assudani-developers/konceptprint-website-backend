// Runs the real server against a mock Shiprocket. Resets the database, so local/throwaway databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5073;
const BASE = `http://127.0.0.1:${PORT}`;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const skip = LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('courier status texts map to the right order status', async () => {
  const { mapCourierStatus: m } = await import('../lib/shipments.js');
  assert.equal(m('Delivered').status, 'delivered');
  assert.deepEqual(m('UNDELIVERED'), { status: 'shipped', ndr: true });
  assert.deepEqual(m('UNDELIVERED-1st Attempt'), { status: 'shipped', ndr: true });
  assert.equal(m('RTO Initiated').status, 'rto_initiated');
  assert.equal(m('RTO_DELIVERED').status, 'returned');
  assert.equal(m('RTO UNDELIVERED').status, 'rto_initiated');
  assert.equal(m('Out For Delivery').status, 'shipped');
  assert.equal(m('OUT FOR PICKUP').status, null);
  assert.equal(m('Canceled').cancelled, true);
  assert.equal(m('').status, null);
});

test('admin ships an order through Shiprocket end to end', { skip }, async (t) => {
  const calls = [];
  let nextId = 1000;
  let goodPassword = true;
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const url = req.url.split('?')[0];
      const body = raw ? JSON.parse(raw) : {};
      calls.push({ url, body });
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (url === '/auth/login') return goodPassword ? send(200, { token: 'mock' }) : send(403, { message: 'Invalid email and password combination' });
      if (url === '/settings/company/pickup') return send(200, { data: { shipping_address: [{ pickup_location: 'Studio', city: 'Jodhpur', pin_code: '342001' }] } });
      if (url === '/account/details/wallet-balance') return send(200, { data: { balance_amount: '512.40' } });
      if (url === '/orders/create/adhoc') {
        if (body.pickup_location !== 'Studio') return send(200, { message: 'Wrong Pickup location entered.' });
        nextId += 1;
        return send(200, { order_id: nextId, shipment_id: nextId + 5000, status: 'NEW' });
      }
      if (url === '/courier/serviceability/') return send(200, { data: { recommended_courier_company_id: 2, available_courier_companies: [{ courier_company_id: 2, courier_name: 'Fast', rate: 90, cod: 1 }, { courier_company_id: 1, courier_name: 'Cheap', rate: 60, cod: 1 }] } });
      if (url === '/courier/assign/awb') return body.courier_id === 9 ? send(200, { awb_assign_status: 0, response: { data: { awb_assign_error: 'Wallet balance is low' } } }) : send(200, { awb_assign_status: 1, response: { data: { awb_code: `AWB${body.shipment_id}`, courier_name: 'Cheap', courier_company_id: 1 } } });
      if (url === '/courier/generate/pickup') return send(200, { pickup_status: 1, response: { pickup_scheduled_date: '2026-12-22 10:00:00' } });
      if (url === '/courier/generate/label') return send(200, { label_created: 1, label_url: 'https://example.com/label.pdf' });
      if (url.startsWith('/courier/track/awb/')) return send(200, { tracking_data: { shipment_track: [{ current_status: 'In Transit' }], shipment_track_activities: [{ date: '2026-12-22', activity: 'Picked', location: 'Jodhpur' }] } });
      if (url === '/ndr/all') return send(200, { data: [{ awb_code: 'AWB-X', channel_order_id: 'OTHER', customer_name: 'Z', reason: 'Door locked', attempts: 1 }] });
      if (/^\/ndr\/.+\/action$/.test(url)) return send(200, { message: 'ok' });
      if (url === '/orders/address/update' || url === '/orders/address/pickup') return send(200, { success: true });
      if (url === '/orders/create/return') { nextId += 1; return send(200, { order_id: nextId, shipment_id: nextId + 5000, status: 'RETURN PENDING' }); }
      if (url === '/courier/generate/label-invoice') return send(200, { completed: true, file_url: 'https://example.com/both.pdf' });
      if (url === '/account/details/statement') return send(200, { data: [{ created_at: '2026-12-01', description: 'Freight', debit_amount: '1,060.50', balance_amount: '452.40' }] });
      if (url === '/billing/discrepancy') return send(200, { data: [] });
      if (url === '/courier/track/awbs') return send(200, Object.fromEntries(body.awbs.map((a) => [a, { tracking_data: { shipment_track: [{ current_status: 'Out For Delivery' }], shipment_track_activities: [] } }])));
      if (url === '/orders/cancel') return send(200, { message: 'ok' });
      return send(404, { message: 'nope' });
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));

  const { loadDb, resetWithSeed, insert, close } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  await loadDb();
  await resetWithSeed(buildSeed());
  for (const role of ['owner', 'viewer', 'dispatch']) insert('admins', { name: role, email: `${role}@ship.test`, role, active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  await close();
  await closeRedis();

  const proc = spawn(process.execPath, ['server.js'], {
    cwd: DIR, stdio: 'ignore',
    env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'ship-test', REDIS_PREFIX: `kp:ship:${Date.now()}:`, SHIPROCKET_API_BASE: `http://127.0.0.1:${mock.address().port}` },
  });
  t.after(async () => { proc.kill('SIGKILL'); mock.closeAllConnections(); mock.close(); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }

  const login = async (role) => (await (await fetch(`${BASE}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `${role}@ship.test`, password: 'Passw0rd!' }) })).json()).token;
  const as = (token) => async (method, url, body) => {
    const r = await fetch(`${BASE}/api/admin${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const owner = as(await login('owner'));
  const hook = (body, key = 'hook-token') => fetch(`${BASE}/api/shipping/courier-updates`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) });
  const products = (await owner('GET', '/products')).body;
  const product = products.find((p) => p.active && !p.trackStock && p.tiers?.length && !(p.customFields || []).some((f) => f.required && !f.default));
  const newOrder = async (paymentMethod = 'cod') => {
    const r = await owner('POST', '/orders', {
      paymentMethod, items: [{ productId: product.id, qty: product.tiers[0].min, selections: {}, artwork: { type: 'later' } }],
      address: { name: 'Asha Rao', phone: `98${Math.floor(1e7 + Math.random() * 8e7)}`, email: 'asha@example.com', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const get = async (id) => (await owner('GET', `/orders/${id}`)).body;

  await t.test('secrets are saved but never returned, and read-only staff cannot write', async () => {
    const r = await owner('PUT', '/settings', { shiprocketEmail: 'api@x.in', shiprocketPassword: 'topsecret', shiprocketPickup: 'Wrong', shiprocketWebhookSecret: 'hook-token', shiprocketAutoCreate: false });
    assert.equal(r.status, 200);
    assert.equal(JSON.stringify(r.body).includes('topsecret'), false);
    assert.equal(r.body.secretsSaved.shiprocketPassword, true);
    await owner('PUT', '/settings', { shiprocketPassword: '' });
    const got = (await owner('GET', '/settings')).body;
    assert.equal(got.secretsSaved.shiprocketPassword, true);
    assert.equal('shiprocketPassword' in got, false);
    await wait(100);
    assert.equal(JSON.stringify((await owner('GET', '/audit')).body).includes('topsecret'), false);
    const viewer = as(await login('viewer'));
    assert.equal((await viewer('GET', '/orders')).status, 200);
    const o = await newOrder();
    assert.equal((await viewer('PATCH', `/orders/${o.id}`, { status: 'cancelled' })).status, 403);
    assert.equal((await viewer('DELETE', '/leads/x')).status, 403);
    const dispatch = as(await login('dispatch'));
    assert.equal((await dispatch('PATCH', `/orders/${o.id}`, { internalNote: 'ok' })).status, 200);
    assert.equal((await dispatch('PATCH', '/customers/x', { name: 'x' })).status, 403);
  });

  await t.test('a wrong pickup name is reported, not saved as a shipment', async () => {
    assert.equal((await owner('POST', '/shipping/test')).body.pickupFound, false);
    const o = await newOrder();
    await owner('PATCH', `/orders/${o.id}`, { status: 'confirmed' });
    const r = await owner('POST', `/orders/${o.id}/shiprocket`, {});
    assert.equal(r.status, 422);
    assert.match(r.body.error, /Wrong Pickup/);
    assert.ok(!(await get(o.id)).shiprocketOrderId);
  });

  await t.test('create, courier, pickup, label, tracking, failed attempt, delivered', async () => {
    await owner('PUT', '/settings', { shiprocketPickup: 'Studio' });
    const o = await newOrder();
    assert.equal((await owner('POST', `/orders/${o.id}/shiprocket`, {})).status, 400, 'unconfirmed orders cannot ship');
    await owner('PATCH', `/orders/${o.id}`, { status: 'confirmed' });
    // An advance paid online must not be collected again at the door.
    await owner('POST', `/orders/${o.id}/payments`, { amount: 10, method: 'upi' });
    const both = await Promise.all([owner('POST', `/orders/${o.id}/shiprocket`, { weight: 1.2 }), owner('POST', `/orders/${o.id}/shiprocket`, { weight: 1.2 })]);
    assert.ok(both.some((r) => r.status === 200));
    const created = calls.filter((c) => c.url === '/orders/create/adhoc' && c.body.order_id === o.number);
    assert.equal(created.length, 1, 'double click creates one shipment');
    assert.equal(created[0].body.payment_method, 'COD');
    assert.equal(created[0].body.sub_total, Math.round((o.total - 10) * 100) / 100);
    assert.equal(created[0].body.weight, 1.2);

    const list = (await owner('POST', `/orders/${o.id}/shiprocket/couriers`, {})).body.couriers;
    assert.deepEqual(list.map((c) => c.id), [1, 2]);
    const low = await owner('POST', `/orders/${o.id}/shiprocket/awb`, { courierId: 9 });
    assert.equal(low.status, 422);
    assert.match(low.body.error, /Wallet/);
    const awb = (await owner('POST', `/orders/${o.id}/shiprocket/awb`, { courierId: 1 })).body.order.trackingId;
    assert.ok(awb);
    assert.equal((await owner('POST', `/orders/${o.id}/shiprocket/pickup`, {})).body.order.pickup.date, '2026-12-22 10:00:00');
    assert.equal((await owner('POST', `/orders/${o.id}/shiprocket/document`, { kind: 'label' })).body.url, 'https://example.com/label.pdf');
    assert.equal((await owner('POST', `/orders/${o.id}/shiprocket/track`, {})).body.order.status, 'shipped');

    assert.equal((await hook({ awb, order_id: o.number, current_status: 'Delivered' }, 'wrong')).status, 401);
    await hook({ awb, order_id: o.number, current_status: 'UNDELIVERED' });
    let now = await get(o.id);
    assert.equal(now.status, 'shipped', 'a failed attempt is not a delivery');
    assert.equal(now.ndr, true);
    assert.ok(!now.rtoFlagged);
    await hook({ awb: 'OLD-AWB', order_id: o.number, current_status: 'Delivered' });
    assert.equal((await get(o.id)).status, 'shipped', 'scans of another AWB are ignored');
    await hook({ awb, order_id: o.number, current_status: 'Delivered' });
    now = await get(o.id);
    assert.equal(now.status, 'delivered');
    assert.equal(now.ndr, false);
  });

  await t.test('bulk: create, price, book once, papers, failed delivery, return pickup', async () => {
    const list = [];
    for (let i = 0; i < 3; i += 1) { const o = await newOrder(); list.push(o); if (i < 2) await owner('PATCH', `/orders/${o.id}`, { status: 'confirmed' }); }
    const ids = list.map((o) => o.id);
    const made = (await owner('POST', '/shipping/bulk/create', { ids })).body;
    assert.deepEqual([made.done, made.failed], [2, 1]);
    assert.match(made.results[2].error, /Confirm/);

    const [a, b] = list;
    assert.equal((await owner('PUT', `/orders/${a.id}/address`, { ...a.address, pincode: '12' })).status, 400);
    const moved = await owner('PUT', `/orders/${a.id}/address`, { ...a.address, line1: 'Plot 11, Lane 2', state: 'Goa' });
    assert.equal(moved.body.order.address.line1, 'Plot 11, Lane 2');
    assert.equal(moved.body.order.address.state, 'Maharashtra', 'the state decides GST and must not change');
    assert.equal(calls.filter((c) => c.url === '/orders/address/update').at(-1).body.shipping_address, 'Plot 11, Lane 2');

    const before = calls.filter((c) => c.url === '/courier/assign/awb').length;
    const quote = (await owner('POST', '/shipping/bulk/quote', { ids: [a.id, b.id] })).body;
    assert.equal(calls.filter((c) => c.url === '/courier/assign/awb').length, before, 'a quote books nothing');
    const items = quote.results.map((x) => ({ id: x.id, courierId: x.courierId }));
    const twice = await Promise.all([owner('POST', '/shipping/bulk/book', { items }), owner('POST', '/shipping/bulk/book', { items })]);
    assert.equal(twice[0].body.done + twice[1].body.done, 2);
    assert.equal(calls.filter((c) => c.url === '/courier/assign/awb').length, before + 2, 'a double click charges once');
    assert.equal((await owner('POST', '/shipping/bulk/document', { ids, kind: 'labelInvoice' })).body.skipped, 1);
    assert.equal((await owner('POST', '/shipping/bulk/pickup', { ids: [a.id, b.id] })).body.done, 2);
    assert.equal((await owner('POST', '/shipping/sync')).status, 200);
    assert.equal((await get(a.id)).courierStatus, 'Out For Delivery', 'tracked in one call');

    const awb = (await get(a.id)).trackingId;
    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/ndr`, { action: 're-attempt' })).status, 409);
    await hook({ awb, order_id: a.number, current_status: 'UNDELIVERED' });
    assert.ok((await owner('GET', '/shipping/ndr')).body.rows.some((x) => x.orderId === a.id));
    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/ndr`, { action: 'fake-attempt' })).status, 400);
    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/ndr`, { action: 're-attempt', phone: '98111 22233' })).body.order.ndrAnswer.action, 're-attempt');
    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/ndr`, { action: 'return' })).status, 409, 'one answer per attempt');
    const pub = await (await fetch(`${BASE}/api/orders/${a.id}?k=${a.viewToken}`)).json();
    assert.equal('ndrAnswer' in (pub.order || pub), false);

    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/return`, { items: [{ index: 0, qty: 1 }] })).status, 400, 'not delivered yet');
    await hook({ awb, order_id: a.number, current_status: 'Delivered' });
    assert.equal((await owner('POST', `/orders/${a.id}/shiprocket/return`, { items: [{ index: 0, qty: 1e6 }] })).status, 400);
    let ret = (await owner('POST', `/orders/${a.id}/shiprocket/return`, { items: [{ index: 0, qty: 1 }], reason: 'Item defective' })).body.order;
    assert.equal(ret.status, 'return_requested');
    const sent = calls.find((c) => c.url === '/orders/create/return').body;
    assert.equal(sent.pickup_pincode, '411001');
    assert.equal(sent.shipping_pincode, '342001');
    ret = (await owner('POST', `/orders/${a.id}/shiprocket/return/awb`, { courierId: 1 })).body.order;
    await hook({ awb: ret.returnShipment.awb, order_id: ret.returnShipment.number, current_status: 'Delivered' });
    ret = await get(a.id);
    assert.ok(ret.returnShipment.arrivedAt);
    assert.equal(ret.status, 'return_requested', 'the team checks the goods first');
    assert.equal((await owner('GET', '/shipping/statement')).body.rows[0].debit, 1060.5);
    const dispatch = as(await login('dispatch'));
    assert.equal((await dispatch('GET', '/shipping/statement')).status, 403);
    assert.equal((await owner('POST', '/shipping/rates', { to: '999', weight: 1 })).status, 400);
  });

  await t.test('repeated RTO scans count one strike; bulk cannot cancel a finished order', async () => {
    const o = await newOrder();
    await owner('PATCH', `/orders/${o.id}`, { status: 'confirmed' });
    await owner('POST', `/orders/${o.id}/shiprocket`, {});
    const awb = (await owner('POST', `/orders/${o.id}/shiprocket/awb`, {})).body.order.trackingId;
    for (const s of ['In Transit', 'RTO Initiated', 'RTO In Transit', 'RTO Delivered']) await hook({ awb, order_id: o.number, current_status: s });
    const now = await get(o.id);
    assert.equal(now.status, 'returned');
    assert.equal(now.timeline.filter((x) => x.status === 'rto_initiated').length, 1);
    const bulk = (await owner('POST', '/orders/bulk', { ids: [o.id], status: 'cancelled' })).body;
    assert.deepEqual(bulk, { updated: 0, skipped: [o.number] });
  });

  await t.test('cancelling frees the order for a new shipment, and cancelling the order cancels the courier', async () => {
    const o = await newOrder('upi');
    await owner('PATCH', `/orders/${o.id}`, { status: 'confirmed' });
    await owner('POST', `/orders/${o.id}/shiprocket`, {});
    const c = (await owner('POST', `/orders/${o.id}/shiprocket/cancel`, {})).body.order;
    assert.equal(c.shiprocketOrderId, null);
    await owner('POST', `/orders/${o.id}/shiprocket`, {});
    assert.ok(calls.some((x) => x.body.order_id === `${o.number}-R1`));
    const before = calls.filter((x) => x.url === '/orders/cancel').length;
    await owner('POST', `/orders/${o.id}/payments`, { amount: o.total, method: 'upi' });
    await owner('PATCH', `/orders/${o.id}`, { status: 'cancelled' });
    for (let i = 0; i < 40 && calls.filter((x) => x.url === '/orders/cancel').length === before; i += 1) await wait(100);
    assert.equal(calls.filter((x) => x.url === '/orders/cancel').length, before + 1);
    assert.equal((await get(o.id)).refundDue, true);
    const pay = (await owner('GET', '/payments')).body;
    assert.ok(pay.refundsDue.some((x) => x.id === o.id));
  });

  await t.test('a rejected Shiprocket login does not log the admin out or hammer the API', async () => {
    goodPassword = false;
    const before = calls.filter((c) => c.url === '/auth/login').length;
    const r = await owner('POST', '/shipping/test');
    assert.equal(r.status, 502);
    assert.match(r.body.error, /Invalid email/);
    assert.equal(calls.filter((c) => c.url === '/auth/login').length, before + 1);
  });
});
