import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import { col, cursorPaginate, findById, insert, update, remove, getSettings, setSettings, slugify, getPool, uid } from '../lib/db.js';
import { requireAdmin, signToken, publicUser, revokeRequestToken } from '../lib/auth.js';
import { getPermissionsForRole, normalizeRole, requirePermission } from '../lib/infra/rbac.js';
import { adjustStock, variantName } from '../lib/stock.js';
import { cleanVariants, ownStock, PRODUCT_STATUSES, STOCK_STATUSES, statusOf, TAX_STATUSES, VISIBILITIES } from '../lib/variants.js';
import { autoSeo } from '../lib/productSeo.js';
import { unitPrice } from '../lib/pricing.js';
import { rateLimit } from '../lib/rateLimit.js';
import { notifyCustomer } from '../lib/notify.js';
import plus from './adminPlus.js';
import content from './adminContent.js';
import shipping from './adminShipping.js';
import { cancelShipmentLater } from '../lib/shipments.js';
import { returnWalletMoney, walletView } from '../lib/wallet.js';
import { readFirebaseConfig } from '../lib/firebasePhone.js';
import { resetShiprocketSession } from '../lib/shiprocket.js';
import { upload, UPLOAD_DIR } from './uploads.js';
import { convertFileToWebp, isRasterImageExt, saveBufferAsWebp } from '../lib/imageWebp.js';
import { cloudinaryConfigured, listCloudinaryResources, uploadBufferToCloudinary, uploadFileToCloudinary } from '../lib/cloudinary.js';
import { ORDER_STATUSES, restoreStock } from './orders.js';
import { QUOTE_STATUSES } from './quotes.js';
import { ratingFor } from './catalog.js';
import { cacheDelPrefix, enqueueJob } from '../lib/infra/redisClient.js';
import { getSeoContent } from '../lib/seoContentSeed.js';
import { assertOrderTransition } from '../lib/orderStateMachine.js';

const r = Router();
const str = (v, n = 500) => String(v ?? '').trim().slice(0, n);

// Passwords that ship with the project or top every guessing list. The panel shows a warning until it is changed.
const WEAK = new Set(['admin@123', 'admin123', 'password', 'password1', 'passw0rd', '12345678', '123456789', '1234567890', 'qwerty123', 'admin@1234', 'koncept123', 'koncept@123', 'welcome1']);
export const isWeakPassword = (pw) => String(pw || '').length < 8 || WEAK.has(String(pw).toLowerCase());

r.post('/login', rateLimit({ tier: 'auth-admin', windowMs: 15 * 60e3, max: 20, banAfterHits: 45, banSeconds: 900 }), async (req, res, next) => {
  try {
    const email = str(req.body.email).toLowerCase();
    const a = col('admins').find((x) => x.email === email);
    if (!a || !bcrypt.compareSync(req.body.password || '', a.passwordHash)) return res.status(401).json({ error: 'Incorrect email or password.' });
    if (a.active === false) return res.status(403).json({ error: 'This staff account is disabled.' });
    update('admins', a.id, { lastLoginAt: new Date().toISOString(), weakPassword: isWeakPassword(req.body.password) });
    const permissions = await getPermissionsForRole(getPool(), a.role || 'owner');
    res.json({ token: signToken({ sub: a.id, role: 'admin', staffRole: a.role || 'owner' }, '7d'), admin: { ...publicUser(a), permissions } });
  } catch (err) {
    next(err);
  }
});

r.post('/logout', requireAdmin, async (req, res) => {
  await revokeRequestToken(req);
  res.json({ ok: true });
});

r.use(requireAdmin);

// The menu already hides pages by role; this enforces the same split on the server for every change.
const ALL_STAFF = ['sales', 'production', 'dispatch'];
const WRITE_ROLES = [
  [/^\/me\/password$/, [...ALL_STAFF, 'viewer']],
  [/^\/(orders|shipping)(\/|$)/, ALL_STAFF],
  [/^\/quotes(\/|$)/, ['sales', 'production']],
  [/^\/(carts|campaigns|leads|activities|customers|resellers)(\/|$)/, ['sales']],
  [/^\/products(\/|$)/, ['sales', 'production']],
  [/^\/categories(\/|$)/, ['production']],
  [/^\/inventory(\/|$)/, ['production', 'dispatch']],
  [/^\/(upload|import-image)$/, ALL_STAFF],
];
r.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const role = normalizeRole(req.admin.role);
  if (['owner', 'manager'].includes(role)) return next();
  if (WRITE_ROLES.find(([path]) => path.test(req.path))?.[1].includes(role)) return next();
  return res.status(403).json({ error: 'Your staff role cannot do this. Ask the store owner.' });
});

// Audit log: every successful change made from the admin panel.
r.use((req, res, next) => {
  if (req.method === 'GET' || req.path === '/upload') return next();
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    insert('audit', { adminId: req.admin.id, admin: req.admin.name, role: req.admin.role || 'owner', method: req.method, path: req.path, summary: auditSummary(req) });
  });
  next();
});
const auditSummary = (req) => {
  const b = req.body || {};
  const keys = Object.keys(b).filter((k) => !/password|hash|secret|token|smtpPass|apiKey/i.test(k)).slice(0, 6);
  return keys.map((k) => `${k}: ${typeof b[k] === 'object' ? JSON.stringify(b[k]).slice(0, 40) : String(b[k]).slice(0, 40)}`).join(', ');
};
// Owners and managers only (settings, staff, refunds, exports, deletes).
export const managerOnly = (req, res, next) => (['owner', 'manager'].includes(req.admin.role || 'owner') ? next() : res.status(403).json({ error: 'Your staff role cannot do this. Ask the store owner.' }));
export const ownerOnly = (req, res, next) => ((req.admin.role || 'owner') === 'owner' ? next() : res.status(403).json({ error: 'Only the store owner can do this.' }));

export const can = (perm) => requirePermission(getPool, perm);

r.get('/me', async (req, res, next) => {
  try {
    const permissions = await getPermissionsForRole(getPool(), req.admin.role || 'owner');
    res.json({ admin: { ...publicUser(req.admin), permissions } });
  } catch (err) {
    next(err);
  }
});
r.put('/me/password', (req, res) => {
  const { current, next } = req.body;
  if (!bcrypt.compareSync(current || '', req.admin.passwordHash)) return res.status(400).json({ error: 'Current password is wrong.' });
  if (!next || next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const a = update('admins', req.admin.id, { passwordHash: bcrypt.hashSync(next, 10), weakPassword: isWeakPassword(next) });
  // Other devices are logged out by the new password; this one gets a fresh login.
  res.json({ ok: true, token: signToken({ sub: a.id, role: 'admin', staffRole: a.role || 'owner' }, '7d') });
});

const logActivity = (entityType, entityId, type, text, by = 'system', extra = {}) =>
  insert('activities', { entityType, entityId, type, text, by, done: type !== 'task', ...extra });

// ---------- Dashboard ----------
r.get('/stats', (_req, res) => {
  const orders = col('orders');
  const live = orders.filter((o) => o.status !== 'cancelled');
  const revenue = live.reduce((a, o) => a + o.total, 0);
  const today = new Date().toISOString().slice(0, 10);
  const days = [...Array(14)].map((_, i) => {
    const d = new Date(Date.now() - (13 - i) * 864e5).toISOString().slice(0, 10);
    const dayOrders = live.filter((o) => o.createdAt.slice(0, 10) === d);
    return { date: d, revenue: dayOrders.reduce((a, o) => a + o.total, 0), orders: dayOrders.length };
  });
  const byStatus = Object.fromEntries(ORDER_STATUSES.map((s) => [s, orders.filter((o) => o.status === s).length]));
  const productRevenue = {};
  for (const o of live) for (const i of o.items) productRevenue[i.name] = (productRevenue[i.name] || 0) + i.total;
  const topProducts = Object.entries(productRevenue).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, revenue]) => ({ name, revenue }));
  const lowStock = col('products').filter((p) => p.trackStock && p.stock <= (p.lowStock || 0)).map((p) => ({ id: p.id, name: p.name, stock: p.stock, lowStock: p.lowStock }))
    .concat(col('products').flatMap((p) => (p.variants || []).filter((v) => v.active !== false && ownStock(v) && Number(v.stock) <= (p.lowStock || 0)).map((v) => ({ id: p.id, name: variantName(p, v), stock: Number(v.stock), lowStock: p.lowStock || 0 }))));
  const now = Date.now();
  const dueTasks = col('activities').filter((a) => a.type === 'task' && !a.done && a.dueAt && new Date(a.dueAt).getTime() <= now + 864e5).length;
  const users = col('users');
  res.json({
    revenue,
    orders: orders.length,
    todayOrders: orders.filter((o) => o.createdAt.slice(0, 10) === today).length,
    avgOrder: live.length ? Math.round(revenue / live.length) : 0,
    businessRevenue: live.filter((o) => ['business', 'reseller'].includes(o.customerType)).reduce((a, o) => a + o.total, 0),
    customers: users.length,
    businessCustomers: users.filter((u) => u.accountType === 'business').length,
    resellers: users.filter((u) => u.accountType === 'reseller').length,
    openQuotes: col('quotes').filter((q) => ['new', 'in-review'].includes(q.status)).length,
    newLeads: col('leads').filter((l) => l.stage === 'new').length,
    newEnquiries: col('leads').filter((l) => isEnquiry(l) && l.stage === 'new').length,
    pendingReviews: col('reviews').filter((x) => x.status === 'pending').length,
    abandonedCarts: col('carts').filter((c) => !c.orderId && c.items?.length && Date.now() - new Date(c.updatedAt || c.createdAt).getTime() > (Number(getSettings().abandonedAfterMinutes) || 60) * 60e3).length,
    unpaidDue: Math.round(live.reduce((a, o) => a + (o.amountDue || 0), 0)),
    refundsDue: orders.filter((o) => o.refundDue).length,
    toShip: orders.filter((o) => ['confirmed', 'designing', 'printing'].includes(o.status)).length,
    returnsOpen: orders.filter((o) => ['return_requested', 'rto_initiated'].includes(o.status)).length,
    ndr: orders.filter((o) => o.ndr && o.status === 'shipped').length,
    products: col('products').length,
    byStatus, days, topProducts, lowStock, dueTasks,
    recentOrders: orders.slice(0, 6),
    recentQuotes: col('quotes').slice(0, 5),
  });
});

// ---------- Products ----------
const tierList = (list) => list.map((t) => ({ min: Math.max(1, Number(t.min) || 1), price: Math.max(0, Number(t.price) || 0) })).sort((a, c) => a.min - c.min);
const productFields = (b) => {
  const out = {};
  for (const k of ['name', 'slug', 'categoryId', 'art', 'tint', 'short', 'description', 'turnaround', 'badge', 'unitLabel', 'sku', 'metaTitle', 'metaDescription', 'hsn', 'vendor', 'barcode', 'brand', 'sizeGuideId', 'videoUrl', 'personalisationNote', 'purchaseNote', 'focusKeyword', 'seoKeywords', 'ogImage', 'shippingClass']) if (k in b) out[k] = str(b[k], 3000);
  for (const k of ['relatedIds', 'fbtIds', 'crossSellIds']) if (Array.isArray(b[k])) out[k] = b[k].map((x) => str(x, 60)).filter(Boolean).slice(0, 12);
  if (Array.isArray(b.specs)) out.specs = b.specs.filter((x) => x && str(x.label) && str(x.value)).slice(0, 30).map((x) => ({ label: str(x.label, 60), value: str(x.value, 200) }));
  if (Array.isArray(b.customFields)) {
    // Dropdown choices may carry their own price: "Yes | 50, No".
    const choiceList = (f) => (Array.isArray(f.options) ? f.options : String(f.options || '').split(','))
      .map((o) => { const [lbl, pr] = String(o).split('|'); return { label: str(lbl, 60), add: Math.max(0, Number(pr) || 0) }; })
      .filter((o) => o.label).slice(0, 80);
    out.customFields = b.customFields.filter((f) => f && str(f.label)).slice(0, 20).map((f, i) => ({
      prices: Object.fromEntries(choiceList(f).filter((o) => o.add > 0).map((o) => [o.label, o.add])),
      key: slugify(f.key || f.label) || `field-${i + 1}`,
      label: str(f.label, 80),
      type: ['text', 'textarea', 'select', 'date', 'number', 'file'].includes(f.type) ? f.type : 'text',
      required: !!f.required,
      placeholder: str(f.placeholder, 120),
      maxLength: Math.min(1000, Math.max(0, Math.floor(Number(f.maxLength) || 0))),
      options: choiceList(f).map((o) => o.label),
      add: Math.max(0, Number(f.add) || 0),
      ...(f.type === 'file' ? { count: Math.min(100, Math.max(1, Math.floor(Number(f.count) || 1))) } : {}),
      ...(f.type === 'select' && choiceList(f).some((o) => o.label === str(f.default, 60)) ? { default: str(f.default, 60) } : {}),
    }));
  }
  for (const k of ['active', 'featured', 'corporate', 'trackStock', 'blankEnabled', 'taxInclusive', 'soldIndividually', 'reviewsEnabled', 'noindex']) if (k in b) out[k] = !!b[k];
  for (const k of ['lowStock', 'costPrice', 'weight', 'mrp', 'length', 'width', 'height']) if (k in b) out[k] = Math.max(0, Number(b[k]) || 0);
  // "Published" and "live" are the same thing, so the two can never disagree.
  if (PRODUCT_STATUSES.includes(b.status)) { out.status = b.status; out.active = b.status === 'published'; }
  for (const [k, allowed] of [['visibility', VISIBILITIES], ['stockStatus', STOCK_STATUSES], ['taxStatus', TAX_STATUSES]]) if (allowed.includes(b[k])) out[k] = b[k];
  if ('menuOrder' in b) out.menuOrder = Math.trunc(Number(b.menuOrder) || 0);
  if (Array.isArray(b.categoryIds)) out.categoryIds = [...new Set(b.categoryIds.map((x) => str(x, 60)))].filter((id) => id && id !== (b.categoryId || '')).slice(0, 15);
  if (Array.isArray(b.faqs)) out.faqs = b.faqs.filter((x) => x && str(x.q) && str(x.a)).slice(0, 12).map((x) => ({ q: str(x.q, 200), a: str(x.a, 1000) }));
  if (b.imageAltText && typeof b.imageAltText === 'object') out.imageAltText = Object.fromEntries(Object.entries(b.imageAltText).slice(0, 60).map(([k, v]) => [str(k, 500), str(v, 160)]).filter(([k, v]) => k && v));
  if ('gstRate' in b) out.gstRate = b.gstRate === '' || b.gstRate == null ? null : Math.max(0, Number(b.gstRate) || 0);
  if (Array.isArray(b.blankTiers)) out.blankTiers = tierList(b.blankTiers.filter((t) => t.price !== '' && t.price != null));
  if ('reelUrl' in b) out.reelUrl = /^https:\/\/(www\.)?instagram\.com\//i.test(str(b.reelUrl)) ? str(b.reelUrl, 300) : '';
  if (Array.isArray(b.tags)) out.tags = b.tags.map((x) => str(x, 30)).filter(Boolean);
  if (Array.isArray(b.images)) out.images = b.images.filter(Boolean);
  if (Array.isArray(b.highlights)) out.highlights = b.highlights.map((x) => str(x)).filter(Boolean);
  if (Array.isArray(b.sizes)) out.sizes = b.sizes.map((x) => str(x, 10)).filter(Boolean);
  if (Array.isArray(b.tiers)) out.tiers = tierList(b.tiers);
  if (Array.isArray(b.resellerTiers)) out.resellerTiers = tierList(b.resellerTiers.filter((t) => t.price !== '' && t.price != null));
  if (Array.isArray(b.options)) {
    out.options = b.options.filter((o) => o.name && o.values?.length).map((o) => ({
      name: str(o.name, 60),
      printOnly: !!o.printOnly,
      ...(o.variation ? { variation: true } : {}),
      ...(o.showInInfo ? { showInInfo: true } : {}),
      values: o.values.filter((v) => v.label).map((v) => ({ label: str(v.label, 80), add: Number(v.add) || 0, ...(v.hex ? { hex: str(v.hex, 9) } : {}) })),
    }));
  }
  if (out.tiers) out.quantities = Array.isArray(b.quantities) && b.quantities.length ? b.quantities.map(Number).filter((n) => n > 0) : out.tiers.map((t) => t.min);
  return out;
};

// Rules that need the whole product: variations against its options, one-per-order against the smallest quantity.
function finishProduct(f, body, old = {}) {
  const options = f.options || old.options || [];
  if (Array.isArray(body.variants)) f.variants = cleanVariants(body.variants, options, old.variants || [], uid);
  else if (f.options && old.variants?.length) f.variants = cleanVariants(old.variants, options, old.variants, uid);
  const one = f.soldIndividually ?? old.soldIndividually;
  const tiers = f.tiers || old.tiers || [];
  if (one && tiers.length && Math.min(...tiers.map((t) => t.min)) > 1) return '“Limit purchases to 1” needs a price for quantity 1. Change the first “From qty” to 1.';
  return '';
}

r.get('/products', (_req, res) => res.json(col('products').map((p) => ({ ...p, status: statusOf(p), ...ratingFor(p.id) }))));
// The automatic search text for a product as it stands in the form, saved or not.
r.post('/products/seo-preview', (req, res) => {
  const f = productFields(req.body);
  if (Array.isArray(req.body.variants)) f.variants = cleanVariants(req.body.variants, f.options || [], [], uid);
  const tiers = f.tiers || [];
  res.json(autoSeo(f, {
    category: findById('categories', f.categoryId)?.name || '',
    from: tiers.length ? unitPrice(f, tiers.at(-1).min) : 0,
    minQty: tiers[0]?.min || 1,
  }));
});
r.get('/products/:id', (req, res) => {
  const p = findById('products', req.params.id);
  p ? res.json({ ...p, status: statusOf(p) }) : res.status(404).json({ error: 'Not found' });
});
r.post('/products', (req, res) => {
  const f = productFields(req.body);
  if (!f.name || !f.categoryId || !f.tiers?.length) return res.status(400).json({ error: 'Name, category and at least one price tier are required.' });
  const problem = finishProduct(f, req.body);
  if (problem) return res.status(400).json({ error: problem });
  f.slug = slugify(f.slug || f.name);
  if (col('products').some((p) => p.slug === f.slug)) f.slug += '-' + Date.now().toString(36).slice(-4);
  const p = insert('products', { art: 'card', tint: '#EDE7DD', images: [], highlights: [], options: [], sizes: [], active: true, trackStock: false, stock: 0, lowStock: 0, ...f, sku: f.sku || `KP-${String(col('products').length + 1).padStart(3, '0')}` });
  const opening = Number(req.body.stock) || 0;
  if (opening) adjustStock(p.id, opening, 'Opening stock', { by: req.admin.name });
  res.json(p);
});
r.put('/products/:id', (req, res) => {
  const f = productFields(req.body);
  if (f.slug !== undefined) f.slug = slugify(f.slug || f.name);
  if (f.slug && col('products').some((p) => p.slug === f.slug && p.id !== req.params.id)) return res.status(400).json({ error: 'Another product already uses this URL slug.' });
  const problem = finishProduct(f, req.body, findById('products', req.params.id) || {});
  if (problem) return res.status(400).json({ error: problem });
  const p = update('products', req.params.id, f);
  p ? res.json(p) : res.status(404).json({ error: 'Not found' });
});
r.delete('/products/:id', managerOnly, (req, res) => res.json({ ok: remove('products', req.params.id) }));

// ---------- Inventory ----------
r.get('/inventory', (_req, res) => {
  const sold = {};
  const since = Date.now() - 30 * 864e5;
  for (const m of col('stockMoves')) if (m.reason === 'Order' && new Date(m.createdAt).getTime() > since) sold[m.productId] = (sold[m.productId] || 0) - m.change;
  res.json(col('products').map((p) => ({
    id: p.id, name: p.name, sku: p.sku, art: p.art, tint: p.tint, image: p.images?.[0] || '', unitLabel: p.unitLabel || 'pcs',
    trackStock: !!p.trackStock, stock: Number(p.stock) || 0, lowStock: Number(p.lowStock) || 0, active: p.active, sold30: sold[p.id] || 0,
  })));
});
r.post('/inventory/:id/adjust', (req, res) => {
  const p = findById('products', req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const mode = req.body.mode;
  let change = Number(req.body.qty) || 0;
  if (mode === 'set') change = change - (Number(p.stock) || 0);
  else if (mode === 'remove') change = -Math.abs(change);
  else change = Math.abs(change);
  if (!change) return res.status(400).json({ error: 'Enter a quantity.' });
  const move = adjustStock(p.id, change, str(req.body.reason, 60) || (change > 0 ? 'Stock received' : 'Stock removed'), { note: str(req.body.note), by: req.admin.name });
  if (!p.trackStock) update('products', p.id, { trackStock: true });
  res.json({ product: findById('products', p.id), move });
});
r.patch('/inventory/:id', (req, res) => {
  const patch = {};
  if ('trackStock' in req.body) patch.trackStock = !!req.body.trackStock;
  if ('lowStock' in req.body) patch.lowStock = Math.max(0, Number(req.body.lowStock) || 0);
  if ('sku' in req.body) patch.sku = str(req.body.sku, 40);
  const p = update('products', req.params.id, patch);
  p ? res.json(p) : res.status(404).json({ error: 'Not found' });
});
r.get('/inventory/moves', (req, res) => {
  let list = col('stockMoves');
  if (req.query.productId) list = list.filter((m) => m.productId === req.query.productId);
  res.json(list.slice(0, 300));
});

// ---------- Categories ----------
r.get('/categories', (_req, res) => res.json([...col('categories')].sort((a, b) => a.order - b.order)));
r.post('/categories', (req, res) => {
  const { name, blurb = '', art = 'card', tint = '#EDE7DD' } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const parentId = col('categories').some((c) => c.id === req.body.parentId) ? req.body.parentId : '';
  res.json(insert('categories', { name, slug: slugify(req.body.slug || name), blurb, art, tint, image: req.body.image || '', parentId, active: true, order: col('categories').length }));
});
r.put('/categories/:id', (req, res) => {
  const patch = {};
  for (const k of ['name', 'blurb', 'art', 'tint', 'image']) if (k in req.body) patch[k] = req.body[k];
  if ('slug' in req.body) patch.slug = slugify(req.body.slug);
  if ('active' in req.body) patch.active = !!req.body.active;
  if ('order' in req.body) patch.order = Number(req.body.order) || 0;
  if ('parentId' in req.body) {
    // A category cannot sit under itself or under one of its own sub-categories.
    const pid = String(req.body.parentId || '');
    let cur = pid; let loop = false;
    for (let n = 0; cur && n < 20; n += 1) { if (cur === req.params.id) { loop = true; break; } cur = col('categories').find((c) => c.id === cur)?.parentId || ''; }
    if (loop) return res.status(400).json({ error: 'A category cannot be placed inside itself.' });
    patch.parentId = col('categories').some((c) => c.id === pid) ? pid : '';
  }
  for (const k of ['metaTitle', 'metaDescription', 'description']) if (k in req.body) patch[k] = str(req.body[k], k === 'description' ? 4000 : 320);
  const c = update('categories', req.params.id, patch);
  c ? res.json(c) : res.status(404).json({ error: 'Not found' });
});
r.delete('/categories/:id', (req, res) => {
  if (col('products').some((p) => p.categoryId === req.params.id)) return res.status(400).json({ error: 'Move or delete the products in this category first.' });
  if (col('categories').some((c) => c.parentId === req.params.id)) return res.status(400).json({ error: 'Move its sub-categories first.' });
  res.json({ ok: remove('categories', req.params.id) });
});

// ---------- Orders ----------
const refundOwed = (o) => (Number(o.amountPaid) || 0) - (Number(o.amountRefunded) || 0) > 0.5;
r.get('/orders', (req, res) => {
  const { status, type, q, pay, method, from, to, mode } = req.query;
  let list = col('orders');
  if (status) list = list.filter((o) => o.status === status);
  if (type) list = list.filter((o) => o.customerType === type);
  if (pay) list = list.filter((o) => o.paymentStatus === pay);
  if (method) list = list.filter((o) => o.paymentMethod === method);
  if (mode) list = list.filter((o) => o.items.some((i) => (i.mode || 'print') === mode));
  const day = (iso) => new Date(new Date(iso).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  if (from) list = list.filter((o) => day(o.createdAt) >= from);
  if (to) list = list.filter((o) => day(o.createdAt) <= to);
  if (q) {
    const s = String(q).toLowerCase();
    list = list.filter((o) => [o.number, o.address.name, o.address.phone, o.address.email, o.company].join(' ').toLowerCase().includes(s));
  }
  if (req.query.cursor || req.query.paginated === '1') {
    return res.json(cursorPaginate(list, { cursor: req.query.cursor || '', limit: Number(req.query.limit) || 40 }));
  }
  res.json(list);
});
r.get('/orders/:id', (req, res) => {
  const o = findById('orders', req.params.id);
  o ? res.json(o) : res.status(404).json({ error: 'Not found' });
});
r.patch('/orders/:id', async (req, res) => {
  const o = findById('orders', req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  const patch = {};
  if (req.body.status && req.body.status !== o.status) {
    try {
      assertOrderTransition(o.status, req.body.status);
    } catch (err) {
      return res.status(err.status || 409).json({ error: err.message });
    }
    patch.status = req.body.status;
    patch.timeline = [...(o.timeline || []), { status: req.body.status, at: new Date().toISOString(), note: str(req.body.note) }];
    if (req.body.status === 'cancelled') { restoreStock(o); if (refundOwed(o)) patch.refundDue = true; }
  }
  for (const k of ['trackingId', 'courier', 'internalNote', 'proofUrl', 'trackingUrl']) if (k in req.body) patch[k] = str(req.body[k], 2000);
  if (Array.isArray(req.body.tags)) patch.tags = req.body.tags.map((t) => str(t, 30)).filter(Boolean);
  const out = update('orders', o.id, patch);
  if (patch.status === 'cancelled') cancelShipmentLater(out);
  if (patch.status === 'confirmed' && !out.shiprocketOrderId) enqueueJob('shiprocket_create', { orderId: out.id });
  if (patch.status || (patch.proofUrl && patch.proofUrl !== o.proofUrl)) notifyCustomer(out, patch.proofUrl && !patch.status ? 'proof' : patch.status);
  if (patch.status === 'cancelled') await returnWalletMoney(out.id).catch((e) => console.error('Wallet part will be returned by the sweep:', e.message));
  res.json(findById('orders', out.id));
});

// ---------- Quotes ----------
r.get('/quotes', (req, res) => {
  let list = col('quotes');
  if (req.query.status) list = list.filter((q) => q.status === req.query.status);
  res.json(list);
});
r.get('/quotes/:id', (req, res) => {
  const q = findById('quotes', req.params.id);
  q ? res.json(q) : res.status(404).json({ error: 'Not found' });
});
r.patch('/quotes/:id', (req, res) => {
  const patch = {};
  if (req.body.status) {
    if (!QUOTE_STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Invalid status' });
    patch.status = req.body.status;
  }
  if ('quotedAmount' in req.body) patch.quotedAmount = req.body.quotedAmount === '' || req.body.quotedAmount == null ? null : Number(req.body.quotedAmount);
  if ('adminNote' in req.body) patch.adminNote = str(req.body.adminNote, 3000);
  if ('validTill' in req.body) patch.validTill = str(req.body.validTill, 20);
  const q = update('quotes', req.params.id, patch);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const lead = col('leads').find((l) => l.quoteId === q.id);
  if (lead) {
    const stage = { quoted: 'proposal', accepted: 'won', closed: lead.stage === 'won' ? 'won' : 'lost' }[q.status];
    update('leads', lead.id, { ...(stage ? { stage } : {}), ...(q.quotedAmount ? { value: q.quotedAmount } : {}) });
  }
  res.json(q);
});

// ---------- Customers & resellers ----------
const customerRow = (u) => {
  const mine = col('orders').filter((o) => o.userId === u.id);
  const live = mine.filter((o) => o.status !== 'cancelled');
  return { ...publicUser(u), orders: mine.length, spent: live.reduce((a, o) => a + o.total, 0), lastOrderAt: mine[0]?.createdAt || null };
};
r.get('/customers', (req, res) => {
  let list = col('users');
  if (req.query.type) list = list.filter((u) => u.accountType === req.query.type);
  res.json(list.map(customerRow));
});
r.get('/customers/:id', (req, res) => {
  const u = findById('users', req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  res.json({
    customer: customerRow(u),
    orders: col('orders').filter((o) => o.userId === u.id || o.address.email === u.email),
    quotes: col('quotes').filter((q) => q.userId === u.id || q.email === u.email),
    activities: col('activities').filter((a) => a.entityType === 'customer' && a.entityId === u.id),
    wallet: walletView(u.id),
  });
});
r.patch('/customers/:id', (req, res) => {
  const u = findById('users', req.params.id);
  if (!u) return res.status(404).json({ error: 'Not found' });
  const patch = {};
  if (['personal', 'business', 'reseller'].includes(req.body.accountType)) patch.accountType = req.body.accountType;
  for (const k of ['name', 'phone', 'company', 'gstin', 'notes', 'city']) if (k in req.body) patch[k] = str(req.body[k], 2000);
  if ('email' in req.body) {
    const email = str(req.body.email).toLowerCase();
    if (email && col('users').some((x) => x.email === email && x.id !== u.id)) return res.status(409).json({ error: 'Another account uses this email.' });
    patch.email = email;
  }
  if ('loginId' in req.body) {
    const id = str(req.body.loginId, 40).toLowerCase();
    if (id && col('users').some((x) => (x.loginId || '').toLowerCase() === id && x.id !== u.id)) return res.status(409).json({ error: 'This login ID is taken.' });
    patch.loginId = id;
  }
  if ('active' in req.body) patch.active = !!req.body.active;
  if ('creditAllowed' in req.body) patch.creditAllowed = !!req.body.creditAllowed;
  if ('creditDays' in req.body) patch.creditDays = Math.min(120, Math.max(0, Number(req.body.creditDays) || 0));
  if ('resellerDiscount' in req.body) patch.resellerDiscount = Math.min(90, Math.max(0, Number(req.body.resellerDiscount) || 0));
  if (Array.isArray(req.body.tags)) patch.tags = req.body.tags.map((t) => str(t, 30)).filter(Boolean);
  if (req.body.password) {
    if (req.body.password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    patch.passwordHash = bcrypt.hashSync(req.body.password, 10);
  }
  res.json(customerRow(update('users', u.id, patch)));
});
r.post('/resellers', (req, res) => {
  const name = str(req.body.name);
  const loginId = str(req.body.loginId, 40).toLowerCase();
  const email = str(req.body.email).toLowerCase();
  const password = req.body.password || '';
  if (!name || !loginId || password.length < 6) return res.status(400).json({ error: 'Name, login ID and a 6+ character password are required.' });
  if (!/^[a-z0-9._-]{3,40}$/.test(loginId)) return res.status(400).json({ error: 'Login ID can use letters, numbers, dot, dash or underscore (3–40).' });
  if (col('users').some((u) => (u.loginId || '').toLowerCase() === loginId || u.email === loginId)) return res.status(409).json({ error: 'This login ID is taken.' });
  if (email && col('users').some((u) => u.email === email)) return res.status(409).json({ error: 'An account with this email exists. Change its type to reseller instead.' });
  const u = insert('users', {
    name, loginId, email: email || `${loginId}@reseller.local`, phone: str(req.body.phone), company: str(req.body.company), gstin: str(req.body.gstin).toUpperCase(),
    city: str(req.body.city), accountType: 'reseller', resellerDiscount: Math.min(90, Math.max(0, Number(req.body.resellerDiscount) || 0)),
    addresses: [], wishlist: [], tags: ['reseller'], active: true, passwordHash: bcrypt.hashSync(password, 10), createdBy: req.admin.name,
  });
  logActivity('customer', u.id, 'note', 'Reseller account created', req.admin.name);
  res.json(customerRow(u));
});

// ---------- CRM: leads & activities ----------
// Sent from a form on the website. Older ones carry no mark, only the form's name.
const FORMS = ['Contact form', 'Reseller application', 'Product inquiry', 'Dropshipping request', 'Callback request'];
const isEnquiry = (l) => l.enquiry === true || FORMS.includes(l.source);
export const LEAD_STAGES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'];
r.get('/leads', (_req, res) => res.json(col('leads').map((l) => (isEnquiry(l) ? { ...l, enquiry: true } : l))));
r.get('/leads/:id', (req, res) => {
  const l = findById('leads', req.params.id);
  if (!l) return res.status(404).json({ error: 'Not found' });
  res.json({ lead: l, activities: col('activities').filter((a) => a.entityType === 'lead' && a.entityId === l.id), quote: l.quoteId ? findById('quotes', l.quoteId) : null });
});
r.post('/leads', (req, res) => {
  const name = str(req.body.name);
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const l = insert('leads', {
    name, company: str(req.body.company), email: str(req.body.email).toLowerCase(), phone: str(req.body.phone), city: str(req.body.city),
    source: str(req.body.source) || 'Manual', stage: LEAD_STAGES.includes(req.body.stage) ? req.body.stage : 'new',
    value: Number(req.body.value) || 0, message: str(req.body.message, 3000), tags: [], owner: req.admin.name,
  });
  res.json(l);
});
r.patch('/leads/:id', (req, res) => {
  const l = findById('leads', req.params.id);
  if (!l) return res.status(404).json({ error: 'Not found' });
  const patch = {};
  for (const k of ['name', 'company', 'email', 'phone', 'city', 'source', 'message', 'owner']) if (k in req.body) patch[k] = str(req.body[k], 3000);
  if ('value' in req.body) patch.value = Number(req.body.value) || 0;
  if (Array.isArray(req.body.tags)) patch.tags = req.body.tags.map((t) => str(t, 30)).filter(Boolean);
  if (req.body.stage && req.body.stage !== l.stage) {
    if (!LEAD_STAGES.includes(req.body.stage)) return res.status(400).json({ error: 'Invalid stage' });
    patch.stage = req.body.stage;
    logActivity('lead', l.id, 'stage', `Moved from ${l.stage} to ${req.body.stage}`, req.admin.name);
  }
  res.json(update('leads', l.id, patch));
});
r.delete('/leads/:id', (req, res) => res.json({ ok: remove('leads', req.params.id) }));

r.get('/activities', (req, res) => {
  let list = col('activities');
  if (req.query.type) list = list.filter((a) => a.type === req.query.type);
  if (req.query.open === '1') list = list.filter((a) => !a.done);
  const label = (a) => (a.entityType === 'lead' ? findById('leads', a.entityId) : findById('users', a.entityId));
  res.json(list.slice(0, 300).map((a) => {
    const e = label(a);
    return { ...a, entityName: e ? `${e.name}${e.company ? ` · ${e.company}` : ''}` : '(deleted)' };
  }));
});
r.post('/activities', (req, res) => {
  const { entityType, entityId } = req.body;
  if (!['lead', 'customer'].includes(entityType) || !entityId) return res.status(400).json({ error: 'Missing record.' });
  const type = ['note', 'call', 'email', 'meeting', 'whatsapp', 'task'].includes(req.body.type) ? req.body.type : 'note';
  const text = str(req.body.text, 3000);
  if (!text) return res.status(400).json({ error: 'Write something first.' });
  res.json(logActivity(entityType, entityId, type, text, req.admin.name, { dueAt: type === 'task' ? str(req.body.dueAt, 30) : '' }));
});
r.patch('/activities/:id', (req, res) => {
  const a = update('activities', req.params.id, { ...('done' in req.body ? { done: !!req.body.done } : {}) });
  a ? res.json(a) : res.status(404).json({ error: 'Not found' });
});
r.delete('/activities/:id', (req, res) => res.json({ ok: remove('activities', req.params.id) }));

// ---------- Reviews ----------
r.get('/reviews', (_req, res) => res.json(col('reviews')));
r.patch('/reviews/:id', (req, res) => {
  const patch = {};
  if (['approved', 'pending', 'hidden'].includes(req.body.status)) patch.status = req.body.status;
  if ('reply' in req.body) patch.reply = str(req.body.reply, 1000);
  const x = update('reviews', req.params.id, patch);
  x ? res.json(x) : res.status(404).json({ error: 'Not found' });
});
r.delete('/reviews/:id', (req, res) => res.json({ ok: remove('reviews', req.params.id) }));

// ---------- Coupons ----------
const couponFields = (b) => {
  const out = {};
  if ('type' in b) out.type = ['flat', 'freeship'].includes(b.type) ? b.type : 'percent';
  if ('value' in b) out.value = Number(b.value) || 0;
  for (const k of ['minOrder', 'usageLimit', 'perCustomerLimit']) if (k in b) out[k] = Math.max(0, Number(b[k]) || 0);
  if ('maxDiscount' in b) out.maxDiscount = Number(b.maxDiscount) || null;
  for (const k of ['startsAt', 'expiresAt']) if (k in b) out[k] = str(b[k], 25);
  if ('description' in b) out.description = str(b.description, 200);
  if ('firstOrderOnly' in b) out.firstOrderOnly = !!b.firstOrderOnly;
  if ('appliesTo' in b) out.appliesTo = ['products', 'categories'].includes(b.appliesTo) ? b.appliesTo : 'all';
  for (const k of ['productIds', 'categoryIds', 'accountTypes']) if (Array.isArray(b[k])) out[k] = b[k].map((x) => str(x, 40)).filter(Boolean);
  return out;
};
r.get('/coupons', (_req, res) => res.json(col('coupons').map((c) => {
  const used = col('orders').filter((o) => o.couponCode === c.code && o.status !== 'cancelled');
  return { ...c, used: used.length, discountGiven: used.reduce((a, o) => a + (o.couponDiscount || 0), 0), salesWith: used.reduce((a, o) => a + o.total, 0) };
})));
r.post('/coupons', (req, res) => {
  const codeStr = str(req.body.code, 30).toUpperCase();
  if (!codeStr || (!req.body.value && req.body.type !== 'freeship')) return res.status(400).json({ error: 'Code and value are required.' });
  if (col('coupons').some((c) => c.code === codeStr)) return res.status(409).json({ error: 'Coupon code already exists.' });
  res.json(insert('coupons', { code: codeStr, used: 0, active: req.body.active !== false, ...couponFields(req.body) }));
});
r.put('/coupons/:id', (req, res) => {
  const patch = couponFields(req.body);
  if ('active' in req.body) patch.active = !!req.body.active;
  const c = update('coupons', req.params.id, patch);
  c ? res.json(c) : res.status(404).json({ error: 'Not found' });
});
r.delete('/coupons/:id', managerOnly, (req, res) => res.json({ ok: remove('coupons', req.params.id) }));

// ---------- Settings ----------
// Keys and passwords never leave the server: the panel only learns whether each one is saved.
export const SECRET_SETTINGS = ['metaCapiToken', 'phonepeClientSecret', 'phonepeWebhookPassword', 'razorpayKeySecret', 'razorpayWebhookSecret', 'shiprocketPassword', 'shiprocketWebhookSecret', 'cloudinaryApiSecret', 'smtpPass'];
const safeSettings = (s) => {
  const out = { ...s, secretsSaved: Object.fromEntries(SECRET_SETTINGS.map((k) => [k, Boolean(s[k])])) };
  for (const k of SECRET_SETTINGS) delete out[k];
  return out;
};
r.get('/settings', (_req, res) => {
  const s = getSettings();
  const seoContent = getSeoContent(s);
  res.json({ ...safeSettings(s), seoGuides: seoContent.guides, seoSolutions: seoContent.solutions });
});
r.put('/settings', managerOnly, async (req, res) => {
  const text = ['logo', 'logoAlt', 'favicon', 'storeName', 'tagline', 'phone', 'whatsapp', 'email', 'address', 'announcement', 'announcementCode', 'announcementHref', 'announcementBg', 'announcementColor', 'announcementMarquee', 'offerPopupBadge', 'offerPopupTitle', 'offerPopupSubtitle', 'offerPopupCode', 'offerPopupCtaLabel', 'offerPopupCtaHref', 'offerPopupImage', 'offerPopupImageAlt', 'offerPopupExpiresAt', 'instagram', 'facebook', 'linkedin', 'gstin', 'invoicePrefix', 'defaultHsn', 'bankDetails', 'upiId', 'returnPolicy', 'storeState', 'legalName', 'grievanceName', 'grievanceEmail', 'grievancePhone', 'policyUpdated', 'maintenanceMessage', 'youtube', 'twitter', 'pinterest', 'gaId', 'gtmId', 'metaPixelId', 'metaCapiToken', 'phonepeClientId', 'phonepeClientSecret', 'phonepeClientVersion', 'phonepeWebhookUser', 'phonepeWebhookPassword', 'razorpayKeyId', 'razorpayKeySecret', 'razorpayWebhookSecret', 'shiprocketEmail', 'shiprocketPassword', 'shiprocketPickup', 'shiprocketPickupPincode', 'shiprocketWebhookSecret', 'cloudinaryCloudName', 'cloudinaryApiKey', 'cloudinaryApiSecret', 'smtpHost', 'smtpUser', 'smtpPass', 'smtpFrom', 'googleVerification', 'bingVerification', 'brandColor', 'accentColor', 'headerCtaLabel', 'headerCtaHref', 'footerAbout', 'copyrightText', 'whatsappButtonText', 'deliveryMetro', 'deliveryOther'];
  const numeric = ['gstRate', 'freeShippingAbove', 'shippingFee', 'businessDiscount', 'resellerDiscount', 'bulkQuoteMin', 'codFee', 'codMaxOrder', 'codAdvancePct', 'prepaidDiscountPct', 'unpaidCancelMinutes', 'abandonedAfterMinutes', 'offerPopupDelayMs', 'announcementSpeedSec', 'smtpPort', 'shiprocketDefaultWeight', 'shiprocketDefaultLength', 'shiprocketDefaultBreadth', 'shiprocketDefaultHeight'];
  const patch = {};
  for (const k of text) if (k in req.body) patch[k] = str(req.body[k], 500);
  // An empty secret field means "keep the saved one"; clearSecrets removes one on purpose.
  for (const k of SECRET_SETTINGS) {
    if (patch[k] === '') delete patch[k];
    if (Array.isArray(req.body.clearSecrets) && req.body.clearSecrets.includes(k)) patch[k] = '';
  }
  if ('phonepeEnv' in req.body) patch.phonepeEnv = req.body.phonepeEnv === 'UAT' ? 'UAT' : 'PROD';
  for (const k of numeric) if (k in req.body) patch[k] = Number(req.body[k]) || 0;
  for (const k of ['autoApproveReviews', 'codEnabled', 'payAfterProof', 'notifyCustomers', 'retailEnabled', 'businessEnabled', 'resellerEnabled', 'wholesaleEnabled', 'bulkQuotesEnabled', 'reviewsEnabled', 'couponsEnabled', 'maintenanceMode', 'announcementEnabled', 'offerPopupEnabled', 'whatsappButton', 'blogEnabled', 'wishlistEnabled', 'sizeGuidesEnabled', 'shiprocketAutoCreate', 'razorpayEnabled', 'dropshippingEnabled']) if (k in req.body) patch[k] = !!req.body[k];
  if ('customCss' in req.body) patch.customCss = String(req.body.customCss || '').replace(/<\/?style[^>]*>/gi, '').slice(0, 20000);
  if (Array.isArray(req.body.catalogues)) patch.catalogues = req.body.catalogues.filter((x) => x && str(x.title) && /^(https?:\/\/|\/)/i.test(str(x.url))).slice(0, 40).map((x) => ({ title: str(x.title, 100), url: str(x.url, 500) }));
  if ('firebaseWebConfig' in req.body) {
    const raw = String(req.body.firebaseWebConfig || '').slice(0, 3000).trim();
    const cfg = readFirebaseConfig(raw);
    if (raw && !cfg) return res.status(400).json({ error: 'That is not a Firebase web config. Copy the whole block that has apiKey and projectId.' });
    patch.firebaseWebConfig = cfg ? JSON.stringify(cfg) : '';
  }
  // Menus: header links and footer link columns.
  const link = (x) => ({ label: str(x.label, 60), href: str(x.href, 240), ...(x.newTab ? { newTab: true } : {}) });
  if (Array.isArray(req.body.headerLinks)) patch.headerLinks = req.body.headerLinks.filter((x) => x && str(x.label) && str(x.href)).slice(0, 12).map(link);
  if (Array.isArray(req.body.footerColumns)) {
    patch.footerColumns = req.body.footerColumns.filter((c) => c && str(c.title)).slice(0, 5).map((c) => ({
      title: str(c.title, 60),
      links: (Array.isArray(c.links) ? c.links : []).filter((x) => x && str(x.label) && str(x.href)).slice(0, 12).map(link),
    }));
  }
  if (Array.isArray(req.body.shippingZones)) {
    patch.shippingZones = req.body.shippingZones.filter((z) => z.name).slice(0, 20).map((z) => ({
      name: str(z.name, 60), states: (Array.isArray(z.states) ? z.states : String(z.states || '').split(',')).map((x) => str(x, 40)).filter(Boolean),
      fee: Math.max(0, Number(z.fee) || 0), freeAbove: Math.max(0, Number(z.freeAbove) || 0), days: str(z.days, 30),
    }));
  }
  if (Array.isArray(req.body.shippingClasses)) {
    const ids = new Set();
    patch.shippingClasses = req.body.shippingClasses.filter((c) => c && str(c.name)).slice(0, 20).map((c) => {
      let id = str(c.id, 60) || slugify(str(c.name, 60)) || uid();
      while (ids.has(id)) id += '-2';
      ids.add(id);
      return { id, name: str(c.name, 60), free: !!c.free, fee: c.free ? 0 : Math.max(0, Number(c.fee) || 0) };
    });
  }
  if (Array.isArray(req.body.heroWords)) patch.heroWords = req.body.heroWords.map((w) => str(w, 40)).filter(Boolean).slice(0, 10);
  if (Array.isArray(req.body.stats)) patch.stats = req.body.stats.filter((s) => s.value && s.label).slice(0, 4).map((s) => ({ value: str(s.value, 20), label: str(s.label, 60) }));
  if (Array.isArray(req.body.testimonials)) patch.testimonials = req.body.testimonials.filter((t) => t.text && t.name).slice(0, 12).map((t) => ({ text: str(t.text, 400), name: str(t.name, 60), role: str(t.role, 80) }));
  if (req.body.home && typeof req.body.home === 'object') {
    const h = req.body.home;
    const home = { ...(getSettings().home || {}) };
    for (const [k, v] of Object.entries(h)) {
      if (typeof v === 'string') home[k] = str(v, k.endsWith('Text') ? 2400 : 500);
    }
    if (Array.isArray(h.steps)) home.steps = h.steps.filter((x) => x.title).slice(0, 6).map((x) => ({ title: str(x.title, 80), text: str(x.text, 300) }));
    if (Array.isArray(h.studioPoints)) home.studioPoints = h.studioPoints.map((x) => str(x, 120)).filter(Boolean).slice(0, 6);
    // Repeatable home sections: each is a list of objects with fixed text fields.
    const LISTS = {
      giftRanges: [12, { icon: 30, title: 80, text: 300, href: 240, cta: 60 }, 'title'],
      occasions: [16, { icon: 30, label: 60, href: 240 }, 'label'],
      whyItems: [9, { icon: 30, title: 80, text: 300 }, 'title'],
      faqs: [20, { q: 200, a: 1200 }, 'q'],
      trustItems: [6, { icon: 30, text: 80 }, 'text'],
      capabilities: [8, { icon: 30, title: 80, text: 300 }, 'title'],
      showkaseStats: [6, { title: 40, text: 80 }, 'title'],
      heroSlides: [8, { eyebrow: 60, title: 120, text: 300, image: 500, imageAlt: 200, ctaLabel: 40, ctaHref: 240, code: 30, bg: 20, theme: 20, expiresAt: 30 }, 'title'],
      heroSideBanners: [2, { eyebrow: 60, title: 80, image: 500, imageAlt: 200, href: 240, bg: 20, expiresAt: 30 }, 'title'],
      varietyCards: [10, { title: 60, sub: 120, href: 240, image: 500, tint: 40, badge: 30, expiresAt: 30 }, 'title'],
      budgets: [6, { label: 40, max: 10 }, 'label'],
    };
    for (const [key, [max, fields, required]] of Object.entries(LISTS)) {
      if (!Array.isArray(h[key])) continue;
      home[key] = h[key].filter((x) => x && String(x[required] || '').trim()).slice(0, max)
        .map((x) => Object.fromEntries(Object.entries(fields).map(([f, len]) => [f, str(x[f], len)])));
    }
    patch.home = home;
  }
  if (Array.isArray(req.body.offers)) {
    patch.offers = req.body.offers.filter((o) => o && (o.title || o.image)).slice(0, 8).map((o, idx) => ({
      id: str(o.id || `off-${idx + 1}`, 40),
      active: o.active !== false,
      badge: str(o.badge, 50),
      title: str(o.title, 120),
      subtitle: str(o.subtitle, 220),
      code: str(o.code, 30).toUpperCase(),
      ctaLabel: str(o.ctaLabel, 40) || 'Explore offer',
      ctaHref: str(o.ctaHref, 240) || '/products',
      image: str(o.image, 500),
      imageAlt: str(o.imageAlt, 200),
      expiresAt: str(o.expiresAt, 30),
    }));
  }
  if (req.body.seo && typeof req.body.seo === 'object') {
    const prevSeo = getSettings().seo || {};
    const nextSeo = { ...prevSeo };
    for (const k of ['title', 'description', 'keywords', 'ogImage', 'geoRegion', 'geoPlacename', 'geoPosition', 'llmsSummary']) {
      if (k in req.body.seo) nextSeo[k] = str(req.body.seo[k], k === 'llmsSummary' || k === 'keywords' ? 1200 : 320);
    }
    patch.seo = nextSeo;
  }
  if (Array.isArray(req.body.seoGuides)) {
    patch.seoGuides = req.body.seoGuides.filter((g) => g && str(g.slug) && str(g.title)).slice(0, 30).map((g) => ({
      slug: slugify(str(g.slug, 100)),
      pillar: !!g.pillar,
      category: str(g.category, 80),
      title: str(g.title, 200),
      description: str(g.description, 400),
      readTime: str(g.readTime, 30) || '4 min read',
      updatedAt: str(g.updatedAt, 30) || new Date().toISOString().slice(0, 10),
      author: g.author && typeof g.author === 'object' ? { name: str(g.author.name, 80), role: str(g.author.role, 80) } : { name: 'Koncept Production & Pre-Press Team', role: 'Studio Editorial' },
      highlights: Array.isArray(g.highlights) ? g.highlights.map((x) => str(x, 300)).filter(Boolean).slice(0, 8) : [],
      sections: Array.isArray(g.sections) ? g.sections.slice(0, 10) : [],
      relatedLinks: Array.isArray(g.relatedLinks) ? g.relatedLinks.slice(0, 10) : [],
      faqs: Array.isArray(g.faqs) ? g.faqs.filter((f) => f && f.q && f.a).slice(0, 12).map((f) => ({ q: str(f.q, 200), a: str(f.a, 800) })) : [],
    }));
  }
  if (Array.isArray(req.body.seoSolutions)) {
    patch.seoSolutions = req.body.seoSolutions.filter((x) => x && str(x.slug) && str(x.city)).slice(0, 40).map((x) => ({
      slug: slugify(str(x.slug, 100)),
      city: str(x.city, 80),
      region: str(x.region, 80),
      transit: str(x.transit, 240),
      headline: str(x.headline, 200),
      subheadline: str(x.subheadline, 400),
      useCases: Array.isArray(x.useCases) ? x.useCases.map((u) => str(u, 200)).filter(Boolean).slice(0, 8) : [],
      keywords: str(x.keywords, 300),
    }));
  }
  const saved = setSettings(patch);
  if (Object.keys(patch).some((k) => k.startsWith('shiprocket'))) await resetShiprocketSession();
  await cacheDelPrefix('api:').catch(() => {});
  const seoContent = getSeoContent(saved);
  res.json({ ...safeSettings(saved), seoGuides: seoContent.guides, seoSolutions: seoContent.solutions });
});

// ---------- Content pages (policies, about) ----------
const pageData = (b) => {
  const out = {};
  for (const k of ['title', 'summary']) if (k in b) out[k] = str(b[k], 200);
  if ('body' in b) out.body = String(b.body || '').slice(0, 60000);
  if ('group' in b) out.group = ['legal', 'company', 'help'].includes(b.group) ? b.group : 'company';
  for (const k of ['published', 'showInFooter']) if (k in b) out[k] = !!b[k];
  if ('order' in b) out.order = Number(b.order) || 0;
  return out;
};
r.get('/pages', (_req, res) => res.json([...col('pages')].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))));
r.post('/pages', managerOnly, (req, res) => {
  const data = pageData(req.body);
  if (!data.title) return res.status(400).json({ error: 'Title is required.' });
  const slug = slugify(req.body.slug || data.title);
  if (col('pages').some((p) => p.slug === slug)) return res.status(400).json({ error: 'A page with this address already exists.' });
  res.json(insert('pages', { group: 'company', body: '', summary: '', published: true, showInFooter: true, order: col('pages').length, ...data, slug, updatedAt: new Date().toISOString() }));
});
r.put('/pages/:id', managerOnly, (req, res) => {
  const data = pageData(req.body);
  if ('slug' in req.body) {
    const slug = slugify(req.body.slug);
    if (!slug || col('pages').some((p) => p.slug === slug && p.id !== req.params.id)) return res.status(400).json({ error: 'That page address is empty or already used.' });
    data.slug = slug;
  }
  const pg = update('pages', req.params.id, { ...data, updatedAt: new Date().toISOString() });
  pg ? res.json(pg) : res.status(404).json({ error: 'Not found' });
});
r.delete('/pages/:id', managerOnly, (req, res) => res.json({ ok: remove('pages', req.params.id) }));

// ---------- Image upload & media library (Cloudinary CDN primary + local /uploads fallback) ----------
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.avif', '.gif']);
r.post('/upload', (req, res) => {
  upload(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.avif', '.gif'], 8).single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    try {
      let localPath = req.file.path;
      let finalSize = req.file.size;
      let format = ext.replace('.', '');
      if (isRasterImageExt(ext)) {
        const out = await convertFileToWebp(req.file.path);
        localPath = out.filePath;
        finalSize = out.size;
        format = 'webp';
      }

      if (cloudinaryConfigured()) {
        const cloudRes = await uploadFileToCloudinary(localPath, {
          filename: path.basename(localPath),
          folder: 'koncept-website/media',
          mimeType: req.file.mimetype || 'image/webp',
        });
        fs.unlink(localPath, () => {});
        if (cloudRes?.url) {
          insert('mediaAssets', {
            name: req.file.originalname,
            url: cloudRes.url,
            publicId: cloudRes.publicId,
            resourceType: cloudRes.resourceType,
            folder: 'cloudinary',
            size: cloudRes.bytes || finalSize,
            format: cloudRes.format || format,
          });
          return res.json({ url: cloudRes.url, publicId: cloudRes.publicId, format: cloudRes.format || format, size: cloudRes.bytes || finalSize, storage: 'cloudinary' });
        }
      }

      if (isRasterImageExt(ext)) {
        return res.json({ url: `/uploads/${path.basename(localPath)}`, format: 'webp', size: finalSize });
      }
      res.json({ url: `/uploads/${req.file.filename}` });
    } catch {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Invalid or corrupted image file.' });
    }
  });
});

r.get('/media', async (_req, res) => {
  const listFiles = (dir, prefix) => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => IMG_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => ({ name: f, url: `${prefix}/${f}` }))
      .reverse();
  };
  const localUploads = listFiles(UPLOAD_DIR, '/uploads');
  let cloudUploads = col('mediaAssets').filter((x) => x.resourceType !== 'raw').map((x) => ({ name: x.name, url: x.url, publicId: x.publicId }));
  if (cloudinaryConfigured()) {
    try {
      const remote = await listCloudinaryResources({ prefix: 'koncept-website', maxResults: 100 });
      const seen = new Set(cloudUploads.map((x) => x.url));
      for (const rItem of remote) {
        if (!seen.has(rItem.url)) cloudUploads.push({ name: rItem.name, url: rItem.url, publicId: rItem.publicId });
      }
    } catch {}
  }
  const stock = listFiles(path.join(UPLOAD_DIR, 'stock'), '/uploads/stock');
  res.json({ uploads: [...cloudUploads, ...localUploads], stock });
});

r.get('/stock-search', async (req, res) => {
  const q = str(req.query.q, 100);
  if (!q) return res.status(400).json({ error: 'Enter a search term.' });
  try {
    const resp = await fetch(`https://unsplash.com/napi/search/photos?query=${encodeURIComponent(q)}&per_page=18`);
    if (!resp.ok) throw new Error('Stock search unavailable');
    const data = await resp.json();
    const results = (data.results || [])
      .filter((x) => !x.premium && !x.plus && x.urls?.regular)
      .slice(0, 12)
      .map((x) => ({
        id: x.id,
        url: `${x.urls.regular}&w=1600&q=84&fm=webp`,
        thumb: `${x.urls.small || x.urls.thumb}&fm=webp`,
        alt: x.alt_description || x.description || q,
        author: x.user?.name || 'Unsplash',
      }));
    res.json({ results });
  } catch (e) {
    res.status(502).json({ error: 'Could not reach Unsplash right now. You can paste an image URL or upload a file instead.' });
  }
});

r.post('/import-image', async (req, res) => {
  const rawUrl = str(req.body.url, 1000);
  if (!/^https:\/\//i.test(rawUrl)) return res.status(400).json({ error: 'Enter a valid https:// image URL.' });
  try {
    const resp = await fetch(rawUrl);
    if (!resp.ok) return res.status(400).json({ error: 'Could not download that image URL.' });
    const ct = resp.headers.get('content-type') || '';
    if (!ct.startsWith('image/')) return res.status(400).json({ error: 'URL did not return an image.' });
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'Image is larger than 8 MB.' });
    const base = slugify(str(req.body.name, 40) || 'image') || 'image';
    const randBase = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${base}`;
    if (ct.includes('svg')) {
      const cleaned = buf.toString('utf8')
        .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
        .replace(/<foreignObject[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
        .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
        .replace(/javascript:/gi, '');
      if (cloudinaryConfigured()) {
        const cloudRes = await uploadBufferToCloudinary(Buffer.from(cleaned, 'utf8'), {
          filename: `${randBase}.svg`,
          folder: 'koncept-website/media',
          resourceType: 'image',
          mimeType: 'image/svg+xml',
        });
        if (cloudRes?.url) {
          insert('mediaAssets', { name: `${base}.svg`, url: cloudRes.url, publicId: cloudRes.publicId, resourceType: 'image', folder: 'cloudinary', size: cloudRes.bytes, format: 'svg' });
          return res.json({ url: cloudRes.url, publicId: cloudRes.publicId, storage: 'cloudinary' });
        }
      }
      const filename = `${randBase}.svg`;
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), cleaned, 'utf8');
      return res.json({ url: `/uploads/${filename}` });
    }
    const out = await saveBufferAsWebp(buf, UPLOAD_DIR, randBase);
    if (cloudinaryConfigured()) {
      const cloudRes = await uploadFileToCloudinary(out.filePath, {
        filename: out.filename,
        folder: 'koncept-website/media',
        mimeType: 'image/webp',
      });
      fs.unlink(out.filePath, () => {});
      if (cloudRes?.url) {
        insert('mediaAssets', { name: out.filename, url: cloudRes.url, publicId: cloudRes.publicId, resourceType: 'image', folder: 'cloudinary', size: cloudRes.bytes || out.size, format: 'webp' });
        return res.json({ url: cloudRes.url, publicId: cloudRes.publicId, format: 'webp', size: cloudRes.bytes || out.size, storage: 'cloudinary' });
      }
    }
    res.json({ url: `/uploads/${out.filename}`, format: 'webp', size: out.size });
  } catch {
    res.status(400).json({ error: 'Failed to download or convert image from that URL.' });
  }
});

r.use(shipping);
r.use(plus);
r.use(content);

export default r;
