// Variations, stock rules, tax, shipping class, visibility and product SEO against the real server.
// Resets the database: local databases only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 5083;
const BASE = `http://127.0.0.1:${PORT}`;
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const DB_URL = process.env.DATABASE_URL || 'postgresql://localhost:5432/';
const LOCAL = /@?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(DB_URL.replace(/^[a-z]+:\/\/[^@]*@/, '//'));
const skip = LOCAL || process.env.TEST_DATABASE_URL ? false : 'DATABASE_URL is not a local database; refusing to wipe it';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('variation prices: same percentage at bulk and reseller tiers, other options still add up', async () => {
  const { unitPrice, priceView } = await import('../lib/pricing.js');
  const p = {
    tiers: [{ min: 1, price: 100 }, { min: 50, price: 80 }], resellerTiers: [{ min: 1, price: 70 }],
    options: [{ name: 'Colour', variation: true, values: [{ label: 'Black', add: 5 }, { label: 'Red', add: 0 }] }, { name: 'Print', printOnly: true, values: [{ label: 'One side', add: 0 }, { label: 'Both', add: 20 }] }],
    variants: [{ id: 'v1', match: { Colour: 'Black' }, price: 150 }, { id: 'v2', match: { Colour: 'Red' }, price: null }],
    blankEnabled: true, blankTiers: [{ min: 1, price: 40 }],
  };
  assert.equal(unitPrice(p, 1, { Colour: 'Black' }), 150);
  assert.equal(unitPrice(p, 50, { Colour: 'Black' }), 120);
  assert.equal(unitPrice(p, 1, { Colour: 'Black', Print: 'Both' }), 170);
  assert.equal(unitPrice(p, 1, { Colour: 'Red' }), 100);
  assert.equal(unitPrice(p, 1, {}), 150, 'the first choice is the default');
  assert.equal(unitPrice(p, 1, { Colour: 'Black' }, 'blank'), 45);
  assert.equal(unitPrice({ ...p, ...priceView(p, { accountType: 'reseller' }, {}) }, 1, { Colour: 'Black' }), 105);
  // The website shows prices with its own copy of this file; the two must agree.
  const site = path.resolve(DIR, '../website/lib/pricing.js');
  if (fs.existsSync(site)) {
    const web = await import(`data:text/javascript,${encodeURIComponent(fs.readFileSync(site, 'utf8'))}`);
    for (const q of [1, 49, 50]) for (const c of ['Black', 'Red']) for (const m of ['print', 'blank']) assert.equal(web.unitPrice(p, q, { Colour: c, Print: 'Both' }, m), unitPrice(p, q, { Colour: c, Print: 'Both' }, m));
  }
});

test('automatic SEO text uses the product\'s own facts and fits Google', async () => {
  const { autoSeo, productSeo } = await import('../lib/productSeo.js');
  const tee = { name: 'Retro Tee', short: '', description: 'Soft cotton tee with a 90s print. Second line.', images: ['/a.webp', '/b.webp'], options: [{ name: 'Colour', values: [{ label: 'Black' }, { label: 'Maroon' }, { label: 'Teal' }] }], variants: [{ match: { Colour: 'Maroon' }, image: '/b.webp' }], tiers: [{ min: 1, price: 499 }] };
  const a = autoSeo(tee, { category: 'T-Shirts', from: 499, minQty: 1 });
  assert.equal(a.title, 'Retro Tee in 3 Colours from ₹499');
  assert.match(a.description, /Black, Maroon and Teal/);
  assert.equal(a.alts['/b.webp'], 'Retro Tee in Maroon');
  for (const name of ['X', 'A very long product name that goes on and on, far beyond what fits in a Google result line today']) {
    const s = autoSeo({ ...tee, name, description: 'word '.repeat(300) }, { category: 'T', from: 10, minQty: 5 });
    assert.ok(s.description.length <= 160 && s.description.length > 40, s.description);
    assert.ok(!/undefined|null|NaN/.test(JSON.stringify(s)));
  }
  assert.ok(autoSeo({}, {}).description);
  const own = productSeo({ ...tee, metaTitle: 'My title', imageAltText: { '/a.webp': 'Front' } }, { from: 499 });
  assert.equal(own.title, 'My title');
  assert.deepEqual(own.alts, ['Front', 'Retro Tee in Maroon']);
});

test('parcel size from product sizes', async () => {
  const { stackSize } = await import('../lib/shiprocket.js');
  assert.deepEqual(stackSize([{ qty: 2, p: { length: 20, width: 30, height: 4 } }, { qty: 1, p: { length: 10, width: 10, height: 5 } }]), { length: 30, breadth: 20, height: 13, all: true });
  assert.equal(stackSize([{ qty: 1, p: {} }]).all, false);
});

test('Product options', { skip }, async (t) => {
  const { loadDb, resetWithSeed, insert, close, col } = await import('../lib/db.js');
  const { buildSeed } = await import('../data/seed.js');
  const { closeRedis } = await import('../lib/infra/redisClient.js');
  const bcrypt = (await import('bcryptjs')).default;
  await loadDb();
  await resetWithSeed(buildSeed());
  insert('admins', { name: 'owner', email: 'owner@po.test', role: 'owner', active: true, passwordHash: bcrypt.hashSync('Passw0rd!', 4) });
  const [catA, catB] = col('categories').map((c) => c.id);
  const slugB = col('categories')[1].slug;
  await close();
  await closeRedis();
  const proc = spawn(process.execPath, ['server.js'], { cwd: DIR, stdio: 'ignore', env: { ...process.env, PORT: String(PORT), NODE_ENV: 'test', JWT_SECRET: 'po-test', REDIS_PREFIX: `kp:po:${Date.now()}:` } });
  t.after(async () => { proc.kill('SIGKILL'); await wait(100); });
  for (let i = 0; i < 60; i += 1) { if (await fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false)) break; await wait(150); }
  const call = async (method, url, body, token) => {
    const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const owner = (await call('POST', '/api/admin/login', { email: 'owner@po.test', password: 'Passw0rd!' })).body.token;
  const admin = (method, url, body) => call(method, `/api/admin${url}`, body, owner);
  const make = async (x) => { const r = await admin('POST', '/products', { categoryId: catA, status: 'published', tiers: [{ min: 1, price: 100 }], gstRate: 18, ...x }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const address = { name: 'Asha Rao', phone: '9811111111', email: 'asha@po.test', line1: 'Plot 9', city: 'Pune', state: 'Maharashtra', pincode: '411001' };
  const item = (p, qty = 1, selections = {}) => ({ productId: p.id, qty, selections, artwork: { type: 'later' } });
  const quote = (...items) => call('POST', '/api/orders/quote', { items, state: 'Maharashtra', paymentMethod: 'phonepe' });
  const order = (...items) => admin('POST', '/orders', { items, address, paymentMethod: 'cash' });
  const get = async (p) => (await admin('GET', `/products/${p.id}`)).body;
  const shop = async (qs = '') => { await wait(120); return (await call('GET', `/api/products?x=${Math.random()}${qs}`)).body.map((p) => p.id); };
  const colour = { name: 'Colour', variation: true, showInInfo: true, values: [{ label: 'Black', add: 0 }, { label: 'Red', add: 0 }, { label: 'Blue', add: 0 }] };

  await t.test('variation stock: own count, shared count, cancel puts it back', async () => {
    const p = await make({ name: 'Var tee', options: [colour], trackStock: true, stock: 10, variants: [{ match: { Colour: 'Black' }, stock: 2, price: 150, sku: 'BLK' }, { match: { Colour: 'Red' }, stock: '' }, { match: { Colour: 'Blue' }, active: false }, { match: { Colour: 'Pink' } }, { match: { Colour: 'Black' } }] });
    assert.equal(p.variants.length, 3, 'unknown values and doubles are dropped');
    assert.match((await quote(item(p, 3, { Colour: 'Black' }))).body.error, /Only 2/);
    assert.match((await quote(item(p, 1, { Colour: 'Blue' }))).body.error, /not available/);
    assert.match((await quote(item(p, 1, { Colour: 'Black' }), item(p, 2, { Colour: 'Black' }))).body.error, /Only 2/);
    const o = await order(item(p, 2, { Colour: 'Black' }), item(p, 3, { Colour: 'Red' }));
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const placed = o.body.order || o.body;
    assert.equal(placed.items[0].unit, 150);
    assert.equal(placed.items[0].sku, 'BLK');
    let now = await get(p);
    assert.deepEqual([now.stock, now.variants[0].stock], [7, 0]);
    assert.match((await quote(item(p, 1, { Colour: 'Black' }))).body.error, /out of stock/i);
    // A form opened before the order must not bring the sold pieces back.
    await admin('PUT', `/products/${p.id}`, { name: 'Var tee 2', options: [colour], variants: p.variants.map((v) => ({ ...v, stockWas: v.stock })) });
    now = await get(p);
    assert.equal(now.variants[0].stock, 0);
    assert.equal(now.variants[0].id, p.variants[0].id);
    const cancelled = await admin('PATCH', `/orders/${placed.id}`, { status: 'cancelled' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    now = await get(p);
    assert.deepEqual([now.stock, now.variants[0].stock], [10, 2]);
  });

  await t.test('two buyers cannot both get the last piece of a variation', async () => {
    const p = await make({ name: 'Last one', options: [colour], variants: [{ match: { Colour: 'Red' }, stock: 1 }] });
    const buy = (n) => call('POST', '/api/orders', { items: [item(p, 1, { Colour: 'Red' })], address: { ...address, email: `b${n}@po.test`, phone: `98111111${10 + n}` }, paymentMethod: 'cod' });
    const all = await Promise.all([1, 2, 3, 4].map(buy));
    assert.equal(all.filter((r) => r.status === 200).length, 1, JSON.stringify(all.map((r) => r.body.error || 'ok')));
    assert.equal((await get(p)).variants[0].stock, 0);
  });

  await t.test('stock status, one per order, no tax, delivery class', async () => {
    const out = await make({ name: 'Gone', stockStatus: 'outofstock' });
    assert.match((await quote(item(out))).body.error, /out of stock/);
    const back = await make({ name: 'Back', stockStatus: 'onbackorder', trackStock: true, stock: 0 });
    assert.equal((await quote(item(back, 5))).status, 200);
    const bo = await order(item(back, 5));
    assert.equal(bo.status, 200, JSON.stringify(bo.body));
    assert.equal((await get(back)).stock, -5);
    const one = await make({ name: 'One', soldIndividually: true });
    assert.match((await quote(item(one, 2))).body.error, /Only 1/);
    assert.match((await quote(item(one), item(one))).body.error, /Only 1/);
    assert.equal((await admin('PUT', `/products/${one.id}`, { tiers: [{ min: 10, price: 5 }] })).status, 400);
    const free = await make({ name: 'Untaxed', taxStatus: 'none' });
    assert.equal((await quote(item(free))).body.totals.gst, 0);
    const before = (await quote(item(back))).body.totals.shipping;
    const st = await admin('PUT', '/settings', { shippingClasses: [{ name: 'Heavy', fee: 250 }, { name: 'Free', free: true, fee: 99 }] });
    assert.deepEqual(st.body.shippingClasses.map((c) => [c.id, c.fee]), [['heavy', 250], ['free', 0]]);
    const heavy = await make({ name: 'Heavy', shippingClass: 'heavy' });
    const light = await make({ name: 'Light', shippingClass: 'free' });
    assert.equal((await quote(item(heavy), item(back))).body.totals.shipping, before + 250);
    assert.equal((await quote(item(light))).body.totals.shipping, 0);
    assert.equal((await quote(item(light), item(back))).body.totals.shipping, before);
  });

  await t.test('status, visibility, extra category, order in the shop', async () => {
    const draft = await make({ name: 'Zzdraft item', status: 'draft' });
    assert.equal(draft.active, false);
    const only = {};
    for (const v of ['visible', 'catalog', 'search', 'hidden']) only[v] = (await make({ name: `Zzvis ${v}`, visibility: v, categoryIds: [catB], menuOrder: v === 'catalog' ? -5 : 0 })).id;
    const list = await shop(); const found = await shop('&q=zzvis'); const cat = await shop(`&category=${slugB}`);
    assert.deepEqual(['visible', 'catalog', 'search', 'hidden', ].map((v) => [list.includes(only[v]), found.includes(only[v]), cat.includes(only[v])]), [[true, true, true], [true, false, true], [false, true, false], [false, false, false]]);
    assert.equal(list[0], only.catalog);
    assert.ok(!list.includes(draft.id));
    assert.equal((await call('GET', '/api/products/zzvis-hidden')).status, 200, 'the link still works');
    const listed = (await admin('GET', '/products')).body;
    assert.equal(listed.find((p) => p.id === draft.id).status, 'draft');
    await admin('POST', '/products/bulk', { ids: [draft.id], action: 'activate' });
    assert.equal((await get(draft)).status, 'published');
  });

  await t.test('public page: SEO, cross-sells, private fields stay private', async () => {
    const a = await make({ name: 'Cross A' });
    const p = await make({ name: 'Seo mug', options: [colour], variants: [{ match: { Colour: 'Red' }, stock: 3, price: 60 }], crossSellIds: [a.id], vendor: 'Secret supplier', costPrice: 11, focusKeyword: 'inner word', noindex: true, faqs: [{ q: 'Q?', a: 'A.' }], reviewsEnabled: false });
    const pub = (await call('GET', '/api/products/seo-mug')).body.product;
    assert.equal(pub.seo.noindex, true);
    assert.equal(pub.lowestUnit, 60);
    assert.ok(pub.seo.title.includes('Seo mug') && pub.seo.title.includes('₹60'), pub.seo.title);
    for (const k of ['vendor', 'costPrice', 'focusKeyword', 'status']) assert.equal(k in pub, false, k);
    assert.equal(pub.faqs.length, 1);
    assert.deepEqual((await call('GET', `/api/products?crossFor=${p.id}&view=card`)).body.map((x) => x.id), [a.id]);
    const card = (await call('GET', `/api/products?ids=${p.id}&view=card`)).body[0];
    assert.equal(card.needsOptions, true);
    assert.equal('seo' in card || 'variants' in card, false);
    const prev = await admin('POST', '/products/seo-preview', { name: 'New thing', categoryId: catA, tiers: [{ min: 1, price: 5 }], options: [] });
    assert.match(prev.body.title, /New thing from ₹5/);
    assert.equal((await call('POST', '/api/products/seo-preview', { name: 'x' })).status, 404);
    const copy = (await admin('POST', `/products/${p.id}/duplicate`)).body;
    assert.equal(copy.variants[0].stock, 0);
    assert.notEqual(copy.variants[0].id, p.variants[0].id);
  });
});
